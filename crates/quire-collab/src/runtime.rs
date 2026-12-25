//! Project room lifecycle, persistence and WebSocket transport.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use axum::extract::ws::{Message as WsMessage, WebSocket};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::room::{Conn, Kind, PROJECT_ROOM, Room};
use crate::util::{rel_of, scan_tree};
use crate::{
    CollabError, CollabResult, ConnInfo, DocObserver, HistorySource, HubOptions, TreeEntry, Version,
};

/// State shared by the hub, the watcher and the maintenance loop.
pub(crate) struct Inner {
    /// Canonical project folder.
    pub root: PathBuf,
    pub data_dir: PathBuf,
    /// Project-relative prefixes hidden from the tree (the data dir if inside).
    pub excluded: Vec<String>,
    pub history: Option<Arc<dyn HistorySource>>,
    pub save_delay: Duration,
    pub snapshot_idle: Duration,
    pub room_idle: Duration,
    pub rooms: Mutex<HashMap<String, Arc<Room>>>,
    /// Told after a text doc's state was saved ([`crate::ProjectHub`] only).
    pub observer: Option<Arc<dyn DocObserver>>,
    /// Last connect, disconnect or file operation (idle time of a hub).
    pub active: Mutex<Instant>,
    next_id: AtomicU64,
    /// Last text the server wrote per path (so the watcher ignores own writes).
    pub written: Mutex<HashMap<String, String>>,
    /// Users whose connections changed a doc since the last snapshot.
    pub authors: Mutex<BTreeSet<String>>,
    /// Pending notes `(author, text)` for the next snapshot.
    pub notes: Mutex<Vec<(String, String)>>,
    /// Last change not yet in a snapshot.
    last_change: Mutex<Option<Instant>>,
    pub cancel: CancellationToken,
}

impl Inner {
    pub(crate) fn new(config: HubOptions) -> CollabResult<Arc<Self>> {
        let root = config.root.canonicalize()?;
        if !root.is_dir() {
            return Err(CollabError::Other(format!(
                "Kein Ordner: {}",
                config.root.display()
            )));
        }
        let excluded = rel_of(&config.root, &config.data_dir)
            .or_else(|| rel_of(&root, &config.data_dir))
            .into_iter()
            .collect();
        Ok(Arc::new(Self {
            root,
            data_dir: config.data_dir,
            excluded,
            history: config.history,
            save_delay: config.save_delay,
            snapshot_idle: config.snapshot_idle,
            room_idle: config.room_idle,
            rooms: Mutex::new(HashMap::new()),
            observer: config.observer,
            active: Mutex::new(Instant::now()),
            next_id: AtomicU64::new(1),
            written: Mutex::new(HashMap::new()),
            authors: Mutex::new(BTreeSet::new()),
            notes: Mutex::new(Vec::new()),
            last_change: Mutex::new(None),
            cancel: CancellationToken::new(),
        }))
    }

    pub(crate) fn state_file(&self, kind: &Kind) -> PathBuf {
        let dir = self.data_dir.join("collab");
        match kind {
            Kind::Project => dir.join("project.ydoc"),
            Kind::File(path) => dir.join(format!("{path}.ydoc")),
        }
    }

    pub(crate) fn scan_tree(&self) -> Vec<TreeEntry> {
        scan_tree(&self.root, &self.excluded)
    }

    /// Remembers a change for the next automatic snapshot.
    pub(crate) fn note_change(&self, user: Option<&str>) {
        *self.last_change.lock() = Some(Instant::now());
        if let Some(user) = user.filter(|u| !u.is_empty()) {
            self.authors.lock().insert(user.to_string());
        }
    }

    pub(crate) fn touch(&self) {
        *self.active.lock() = Instant::now();
    }

    /// Brings the project room's `tree` up to date (if loaded).
    pub(crate) fn refresh_tree(&self) {
        if let Some(project) = self.live_room(PROJECT_ROOM) {
            project.apply_tree(&self.scan_tree());
        }
    }

    pub(crate) fn connection_count(&self) -> usize {
        self.all_rooms()
            .iter()
            .map(|r| r.st.lock().conns.len())
            .sum()
    }

    pub(crate) fn live_room(&self, name: &str) -> Option<Arc<Room>> {
        self.rooms.lock().get(name).cloned()
    }

    pub(crate) fn room(&self, name: &str) -> Result<Arc<Room>, String> {
        let kind = Kind::parse(name)?;
        let mut rooms = self.rooms.lock();
        Ok(rooms
            .entry(name.to_string())
            .or_insert_with(|| Arc::new(Room::load(self, kind)))
            .clone())
    }

    /// Loads the room if needed and registers the connection (under the rooms
    /// lock, so the idle sweep cannot unload the room in between).
    fn connect(
        &self,
        name: &str,
        id: u64,
        conn: Conn,
    ) -> Result<(Arc<Room>, Vec<Vec<u8>>), String> {
        let kind = Kind::parse(name)?;
        let mut rooms = self.rooms.lock();
        let room = rooms
            .entry(name.to_string())
            .or_insert_with(|| Arc::new(Room::load(self, kind)))
            .clone();
        let initial = room.add_conn(id, conn);
        Ok((room, initial))
    }

    pub(crate) fn all_rooms(&self) -> Vec<Arc<Room>> {
        self.rooms.lock().values().cloned().collect()
    }

    pub(crate) fn flush_all(&self) -> std::io::Result<()> {
        let mut result = Ok(());
        for room in self.all_rooms() {
            if let Err(e) = room.save(self) {
                result = Err(e);
            }
        }
        result
    }

    /// Saves and unloads the rooms of `path` and everything below it, closing
    /// their connections (before the file is renamed or trashed).
    pub(crate) fn release_rooms(&self, path: &str) -> std::io::Result<()> {
        let prefix = format!("{path}/");
        let mut rooms = self.rooms.lock();
        let names: Vec<String> = rooms
            .iter()
            .filter(|(_, r)| {
                r.file_path()
                    .is_some_and(|p| p == path || p.starts_with(&prefix))
            })
            .map(|(n, _)| n.clone())
            .collect();
        for name in names {
            if let Some(room) = rooms.remove(&name) {
                room.save(self)?;
                room.close_all();
            }
        }
        Ok(())
    }

    /// Takes a snapshot with the pending authors and notes.
    pub(crate) fn snapshot(&self, message: Option<&str>) -> Result<Option<Version>, String> {
        let Some(history) = &self.history else {
            return Err("Kein Verlauf".into());
        };
        let notes = self.notes.lock().clone();
        let mut authors = self.authors.lock().clone();
        authors.extend(
            notes
                .iter()
                .map(|(a, _)| a.clone())
                .filter(|a| !a.is_empty()),
        );
        let mut lines: Vec<String> = message
            .filter(|m| !m.trim().is_empty())
            .map(str::to_string)
            .into_iter()
            .collect();
        lines.extend(notes.iter().map(|(_, t)| t.clone()));
        if lines.is_empty() {
            lines.push("Automatische Sicherung".into());
        }
        let authors: Vec<String> = authors.into_iter().collect();
        let version = history.snapshot(&lines.join("\n"), &authors)?;
        {
            let mut pending = self.notes.lock();
            let n = notes.len().min(pending.len());
            pending.drain(..n);
        }
        let mut pending = self.authors.lock();
        for a in &authors {
            pending.remove(a);
        }
        Ok(version)
    }

    /// One round of the maintenance loop.
    pub(crate) fn maintain(&self) {
        for room in self.all_rooms() {
            room.expire_held();
            let due = room
                .st
                .lock()
                .dirty_since
                .is_some_and(|t| t.elapsed() >= self.save_delay);
            if due {
                let _ = room.save(self);
            }
        }
        {
            let mut rooms = self.rooms.lock();
            let idle: Vec<String> = rooms
                .iter()
                .filter(|(_, r)| {
                    let st = r.st.lock();
                    st.conns.is_empty() && st.idle_since.elapsed() >= self.room_idle
                })
                .map(|(n, _)| n.clone())
                .collect();
            for name in idle {
                if let Some(room) = rooms.get(&name)
                    && room.save(self).is_ok()
                {
                    rooms.remove(&name);
                }
            }
        }
        if self.history.is_some() {
            let due = {
                let mut last = self.last_change.lock();
                let due = last.is_some_and(|t| t.elapsed() >= self.snapshot_idle);
                if due {
                    *last = None;
                }
                due
            };
            if due {
                let _ = self.flush_all();
                let _ = self.snapshot(None);
            }
        }
    }
}

/// Runs one WebSocket connection in room `name` until either side closes.
pub(crate) async fn run_connection(
    inner: Arc<Inner>,
    name: String,
    client: ConnInfo,
    mut socket: WebSocket,
) {
    let id = inner.next_id.fetch_add(1, Ordering::Relaxed);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
    let cancel = inner.cancel.child_token();
    let mut ident = serde_json::Map::new();
    ident.insert("id".into(), client.user_id.clone().into());
    ident.insert("name".into(), client.user_name.clone().into());
    ident.insert("colorLight".into(), format!("{}33", client.color).into());
    ident.insert("color".into(), client.color.into());
    let conn = Conn {
        tx: tx.clone(),
        user: client.user_name,
        access: client.access,
        user_id: client.user_id,
        ident,
        cancel: cancel.clone(),
        clients: HashSet::new(),
        pending: None,
    };
    inner.touch();
    // Loading reads files; keep it off the async workers.
    let loaded = {
        let inner = inner.clone();
        let name = name.clone();
        tokio::task::spawn_blocking(move || inner.connect(&name, id, conn)).await
    };
    let Ok(Ok((room, initial))) = loaded else {
        let _ = socket.send(WsMessage::Close(None)).await;
        return;
    };
    if inner.cancel.is_cancelled() {
        cancel.cancel();
    }
    for msg in initial {
        if socket.send(WsMessage::Binary(msg.into())).await.is_err() {
            room.remove_conn(id);
            inner.touch();
            return;
        }
    }
    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = socket.send(WsMessage::Close(None)).await;
                break;
            }
            out = rx.recv() => match out {
                Some(bytes) => {
                    if socket.send(WsMessage::Binary(bytes.into())).await.is_err() {
                        break;
                    }
                }
                None => break,
            },
            msg = socket.recv() => match msg {
                Some(Ok(WsMessage::Binary(data))) => {
                    for reply in room.handle(&inner, id, &data) {
                        let _ = tx.send(reply);
                    }
                }
                Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
    room.remove_conn(id);
    inner.touch();
}

/// Saves due rooms, unloads idle ones and takes automatic snapshots until `inner.cancel` fires.
pub(crate) async fn maintenance(inner: Arc<Inner>) {
    let shortest = inner
        .save_delay
        .min(inner.snapshot_idle)
        .min(inner.room_idle);
    let tick = (shortest / 4).clamp(Duration::from_millis(10), Duration::from_millis(250));
    let mut interval = tokio::time::interval(tick);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = interval.tick() => {}
            _ = inner.cancel.cancelled() => return,
        }
        let inner = inner.clone();
        let _ = tokio::task::spawn_blocking(move || inner.maintain()).await;
    }
}
