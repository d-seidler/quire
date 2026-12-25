//! [`ProjectHub`]: the rooms, persistence, watcher and history of ONE project
//! folder, without a socket or grants of its own. Embedded by `quire-server`,
//! which authenticates connections itself and hands over upgraded sockets.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message as WsMessage, WebSocket};
use parking_lot::Mutex;

use crate::policy::{Access, Writers};
use crate::room::{Kind, PROJECT_ROOM};
use crate::runtime::{Inner, maintenance, run_connection};
use crate::util::{check_rel, write_atomic};
use crate::watcher::{Watcher, start_watcher};
use crate::{CollabResult, HistorySource, TreeEntry, Version, file_room, is_text_doc};

/// Told after a text document's state was saved (debounced by the save delay).
/// Must return quickly.
pub trait DocObserver: Send + Sync + 'static {
    fn doc_saved(&self, path: &str, doc: &yrs::Doc);

    /// Like [`DocObserver::doc_saved`], with the connections that wrote the review items.
    fn doc_saved_by(&self, path: &str, doc: &yrs::Doc, writers: &Writers) {
        let _ = writers;
        self.doc_saved(path, doc);
    }
}

pub struct HubOptions {
    /// Project folder.
    pub root: PathBuf,
    /// Server data, normally `<root>/.quire`.
    pub data_dir: PathBuf,
    /// Delay between the last change of a room and writing the file.
    pub save_delay: Duration,
    /// Idle time after changes before an automatic snapshot.
    pub snapshot_idle: Duration,
    /// Rooms without connections are unloaded after this.
    pub room_idle: Duration,
    pub history: Option<Arc<dyn HistorySource>>,
    pub observer: Option<Arc<dyn DocObserver>>,
}

impl HubOptions {
    /// Defaults to data in `<root>/.quire`, with no history or observer.
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            data_dir: root.join(".quire"),
            save_delay: Duration::from_millis(500),
            snapshot_idle: Duration::from_secs(120),
            room_idle: Duration::from_secs(60),
            history: None,
            observer: None,
        }
    }
}

/// Who is behind a socket handed to [`ProjectHub::serve_socket`].
#[derive(Debug, Clone)]
pub struct ConnInfo {
    /// Shown in awareness (`user.id`) and used by [`ProjectHub::close_user`].
    pub user_id: String,
    /// Display name: awareness and history authorship.
    pub user_name: String,
    pub color: String,
    /// What the connection may change (see [`Access`]).
    pub access: Access,
}

pub struct ProjectHub {
    inner: Arc<Inner>,
    watcher: Mutex<Option<Watcher>>,
}

fn not_found(path: &str) -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, format!("not found: {path}"))
}

fn exists(path: &str) -> io::Error {
    io::Error::new(
        io::ErrorKind::AlreadyExists,
        format!("exists already: {path}"),
    )
}

fn checked(path: &str) -> io::Result<String> {
    check_rel(path).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))
}

impl ProjectHub {
    /// Starts the watcher and the maintenance loop (on the current tokio
    /// runtime). Rooms load on first use.
    pub fn open(options: HubOptions) -> CollabResult<Arc<ProjectHub>> {
        let inner = Inner::new(options)?;
        let watcher = start_watcher(&inner)?;
        tokio::spawn(maintenance(inner.clone()));
        Ok(Arc::new(ProjectHub {
            inner,
            watcher: Mutex::new(Some(watcher)),
        }))
    }

    /// Canonical project folder.
    pub fn root(&self) -> &Path {
        &self.inner.root
    }

    /// True for `project` and `file:<path>` of a text doc.
    pub fn is_room(name: &str) -> bool {
        Kind::parse(name).is_ok()
    }

    /// Runs one y-websocket connection in `room` until either side closes.
    pub async fn serve_socket(&self, mut socket: WebSocket, room: String, conn: ConnInfo) {
        if Kind::parse(&room).is_err() || self.is_closed() {
            let _ = socket.send(WsMessage::Close(None)).await;
            return;
        }
        run_connection(self.inner.clone(), room, conn, socket).await;
    }

    /// True after [`ProjectHub::close`].
    pub fn is_closed(&self) -> bool {
        self.inner.cancel.is_cancelled()
    }

    /// Open connections in all rooms.
    pub fn connection_count(&self) -> usize {
        self.inner.connection_count()
    }

    /// None while connections are open, else the time since the last
    /// connection ended or the last file operation.
    pub fn idle_for(&self) -> Option<Duration> {
        (self.connection_count() == 0).then(|| self.inner.active.lock().elapsed())
    }

    /// The current text of a text doc with a loaded room.
    pub fn live_text(&self, path: &str) -> Option<String> {
        let path = check_rel(path).ok()?;
        if !is_text_doc(&path) {
            return None;
        }
        self.inner
            .live_room(&file_room(&path))
            .map(|room| room.text())
    }

    /// Creates or overwrites a file. A text doc with a loaded room gets a
    /// minimal text change (editors keep their cursors); it reaches the disk
    /// with the next save.
    pub fn put_file(&self, path: &str, bytes: &[u8]) -> io::Result<()> {
        let path = checked(path)?;
        self.inner.touch();
        if is_text_doc(&path)
            && let Some(room) = self.inner.live_room(&file_room(&path))
        {
            room.apply_text(&self.inner, &String::from_utf8_lossy(bytes));
            return Ok(());
        }
        let abs = self.inner.root.join(&path);
        if abs.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::IsADirectory,
                format!("is a folder: {path}"),
            ));
        }
        write_atomic(&abs, bytes)?;
        self.inner.note_change(None);
        self.inner.refresh_tree();
        Ok(())
    }

    /// All files and folders (without the data dir, `.git` and temp files).
    pub fn tree(&self) -> Vec<TreeEntry> {
        self.inner.scan_tree()
    }

    /// Fails with `AlreadyExists` if present.
    pub fn mkdir(&self, path: &str) -> io::Result<()> {
        let path = checked(path)?;
        self.inner.touch();
        let abs = self.inner.root.join(&path);
        if abs.symlink_metadata().is_ok() {
            return Err(exists(&path));
        }
        std::fs::create_dir_all(abs)?;
        self.inner.note_change(None);
        self.inner.refresh_tree();
        Ok(())
    }

    /// Saves and closes the rooms below `from`, moves the files and their
    /// Yjs state. `NotFound`, `AlreadyExists` (`to` exists) or `InvalidInput`
    /// (into itself).
    pub fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        let (from, to) = (checked(from)?, checked(to)?);
        self.inner.touch();
        if from == to || to.starts_with(&format!("{from}/")) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("cannot move {from} to {to}"),
            ));
        }
        let (abs_from, abs_to) = (self.inner.root.join(&from), self.inner.root.join(&to));
        if abs_from.symlink_metadata().is_err() {
            return Err(not_found(&from));
        }
        if abs_to.symlink_metadata().is_ok() {
            return Err(exists(&to));
        }
        self.inner.release_rooms(&from)?;
        if let Some(parent) = abs_to.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::rename(&abs_from, &abs_to)?;
        move_state(&self.inner, &from, Some(&to));
        self.inner.note_change(None);
        self.inner.refresh_tree();
        Ok(())
    }

    /// Saves and closes the rooms below `path` and moves it to
    /// `<data_dir>/trash/<unix ms>/<path>`.
    pub fn trash(&self, path: &str) -> io::Result<()> {
        let path = checked(path)?;
        self.inner.touch();
        let abs = self.inner.root.join(&path);
        if abs.symlink_metadata().is_err() {
            return Err(not_found(&path));
        }
        self.inner.release_rooms(&path)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or_default();
        let dst = path.split('/').fold(
            self.inner.data_dir.join("trash").join(now.to_string()),
            |p, s| p.join(s),
        );
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::rename(&abs, &dst)?;
        move_state(&self.inner, &path, None);
        self.inner.note_change(None);
        self.inner.refresh_tree();
        Ok(())
    }

    /// Saves every loaded room now (files and Yjs state).
    pub fn flush(&self) -> io::Result<()> {
        self.inner.flush_all()
    }

    /// Saves and unloads all rooms, closes all connections and stops the
    /// watcher and the maintenance loop. The hub cannot be used afterwards.
    pub fn close(&self) -> io::Result<()> {
        self.inner.cancel.cancel();
        drop(self.watcher.lock().take());
        let result = self.inner.flush_all();
        let rooms: Vec<_> = self.inner.rooms.lock().drain().map(|(_, r)| r).collect();
        for room in rooms {
            room.close_all();
        }
        result
    }

    /// Sets (or clears) `meta.main` of the `project` room, loading it if needed.
    pub fn set_main(&self, path: Option<&str>) {
        if let Ok(room) = self.inner.room(PROJECT_ROOM) {
            room.set_meta_main(path);
        }
    }

    /// `meta.main` of the `project` room, loading it if needed.
    pub fn main(&self) -> Option<String> {
        self.inner.room(PROJECT_ROOM).ok()?.meta_main()
    }

    /// Closes all connections of `user_id` ([`ConnInfo::user_id`]).
    pub fn close_user(&self, user_id: &str) {
        for room in self.inner.all_rooms() {
            for conn in room.st.lock().conns.values() {
                if conn.user_id == user_id {
                    conn.cancel.cancel();
                }
            }
        }
    }

    pub fn history(&self) -> Option<Arc<dyn HistorySource>> {
        self.inner.history.clone()
    }

    /// Saves all rooms and takes a snapshot with the pending authors and
    /// notes. Err without history.
    pub fn snapshot(&self, message: &str) -> Result<Option<Version>, String> {
        self.inner.history.as_ref().ok_or("no history")?;
        self.inner.flush_all().map_err(|e| e.to_string())?;
        self.inner.snapshot(Some(message))
    }

    /// Remembers a note for the next snapshot (message line `text`, `author` added to the authors).
    pub fn add_note(&self, author: &str, text: &str) {
        self.inner
            .notes
            .lock()
            .push((author.trim().to_string(), text.trim().to_string()));
    }

    /// Saves, snapshots the current state, then puts `bytes` (the content at
    /// some revision) back into `path` (text docs through their room).
    /// Returns the snapshot taken.
    pub fn restore(&self, path: &str, bytes: &[u8]) -> Result<Option<Version>, String> {
        let path = check_rel(path)?;
        self.inner.touch();
        self.inner.flush_all().map_err(|e| e.to_string())?;
        let version = self
            .inner
            .snapshot(Some(&format!("Vor dem Wiederherstellen von {path}")))?;
        if is_text_doc(&path) {
            let room = self.inner.room(&file_room(&path))?;
            room.apply_text(&self.inner, &String::from_utf8_lossy(bytes));
            room.save(&self.inner).map_err(|e| e.to_string())?;
            // An empty document may not have been written yet.
            let abs = self.inner.root.join(&path);
            if !abs.exists() {
                write_atomic(&abs, bytes).map_err(|e| e.to_string())?;
            }
            self.inner.refresh_tree();
        } else {
            self.put_file(&path, bytes).map_err(|e| e.to_string())?;
        }
        Ok(version)
    }
}

impl Drop for ProjectHub {
    fn drop(&mut self) {
        if !self.is_closed() {
            let _ = self.close();
        }
    }
}

/// Moves (or removes) the state files of `from` and everything below it.
fn move_state(inner: &Inner, from: &str, to: Option<&str>) {
    let collab = inner.data_dir.join("collab");
    let pairs = [
        (format!("{from}.ydoc"), to.map(|t| format!("{t}.ydoc"))),
        (from.to_string(), to.map(str::to_string)),
    ];
    for (old, new) in pairs {
        let old = collab.join(old);
        if old.symlink_metadata().is_err() {
            continue;
        }
        match new {
            Some(new) => {
                let new = collab.join(new);
                if let Some(parent) = new.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::rename(&old, &new);
            }
            None if old.is_dir() => {
                let _ = std::fs::remove_dir_all(&old);
            }
            None => {
                let _ = std::fs::remove_file(&old);
            }
        }
    }
}
