//! One room: a Y.Doc with awareness, its connections, loading and saving.

use std::collections::{HashMap, HashSet};
use std::time::Instant;

use parking_lot::Mutex;
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;
use yrs::encoding::read::Cursor;
use yrs::sync::{Awareness, Message, MessageReader, SyncMessage};
use yrs::updates::decoder::{Decode, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{
    Any, ClientID, Doc, GetString, Map, OffsetKind, Options, Out, ReadTxn, StateVector, Text,
    Transact, Update,
};

use crate::policy::{Access, Applied, HOLD_LIMIT, Pending, Writers};
use crate::runtime::Inner;
use crate::util::{check_rel, minimal_change, write_atomic};
use crate::{TreeEntry, is_text_doc};

pub(crate) const PROJECT_ROOM: &str = "project";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Kind {
    Project,
    File(String),
}

impl Kind {
    /// Parses a room name (`project` or `file:<path>` of a text doc).
    pub(crate) fn parse(name: &str) -> Result<Self, String> {
        if name == PROJECT_ROOM {
            return Ok(Kind::Project);
        }
        let Some(path) = name.strip_prefix("file:") else {
            return Err(format!("Unbekannter Raum: {name}"));
        };
        let path = check_rel(path)?;
        if !is_text_doc(&path) {
            return Err(format!("Keine Textdatei: {path}"));
        }
        Ok(Kind::File(path))
    }
}

/// A WebSocket connection as seen by its room.
pub(crate) struct Conn {
    pub tx: UnboundedSender<Vec<u8>>,
    pub user: String,
    pub access: Access,
    pub user_id: String,
    /// Account fields enforced in this connection's awareness states.
    pub ident: serde_json::Map<String, serde_json::Value>,
    pub cancel: CancellationToken,
    /// Awareness client ids announced over this connection (removed on disconnect).
    pub clients: HashSet<ClientID>,
    /// Checked updates held back until they are complete (`policy.rs`).
    pub pending: Option<Pending>,
}

pub(crate) struct RoomState {
    pub awareness: Awareness,
    pub conns: HashMap<u64, Conn>,
    /// Who wrote the review items (checked connections, since the room was loaded).
    pub writers: Writers,
    /// Time of the first unsaved change.
    pub dirty_since: Option<Instant>,
    /// Since when the room has no connections.
    pub idle_since: Instant,
}

pub(crate) struct Room {
    pub kind: Kind,
    pub st: Mutex<RoomState>,
    save_lock: Mutex<()>,
}

/// An awareness state (JSON) with `ident` merged into its `user` object.
/// `null` (client gone) stays as it is.
fn with_ident(json: &str, ident: &serde_json::Map<String, serde_json::Value>) -> String {
    let Ok(serde_json::Value::Object(mut state)) = serde_json::from_str(json) else {
        return json.to_string();
    };
    let mut user = match state.remove("user") {
        Some(serde_json::Value::Object(user)) => user,
        _ => serde_json::Map::new(),
    };
    user.extend(ident.clone());
    state.insert("user".into(), serde_json::Value::Object(user));
    serde_json::Value::Object(state).to_string()
}

fn new_doc() -> Doc {
    Doc::with_options(Options {
        offset_kind: OffsetKind::Utf16,
        ..Default::default()
    })
}

impl RoomState {
    fn doc(&self) -> &Doc {
        self.awareness.doc()
    }

    /// Sends `msg` to every connection except `skip`.
    pub(crate) fn broadcast(&self, skip: Option<u64>, msg: &[u8]) {
        for (id, c) in &self.conns {
            if Some(*id) != skip {
                let _ = c.tx.send(msg.to_vec());
            }
        }
    }

    fn mark_dirty(&mut self) {
        self.dirty_since.get_or_insert_with(Instant::now);
    }

    pub(crate) fn text(&self) -> String {
        let text = self.doc().get_or_insert_text("text");
        text.get_string(&self.doc().transact())
    }

    /// Changes the text to `new` with one delete + insert; returns the update.
    fn set_text(&mut self, new: &str) -> Option<Vec<u8>> {
        let text = self.doc().get_or_insert_text("text");
        let mut txn = self.doc().transact_mut();
        let old = text.get_string(&txn);
        let (index, delete, insert) = minimal_change(&old, new)?;
        if delete > 0 {
            text.remove_range(&mut txn, index, delete);
        }
        if !insert.is_empty() {
            text.insert(&mut txn, index, &insert);
        }
        Some(txn.encode_update_v1())
    }

    /// Makes the `tree` map equal to `entries`; returns the update if anything changed.
    fn set_tree(&mut self, entries: &[TreeEntry]) -> Option<Vec<u8>> {
        let tree = self.doc().get_or_insert_map("tree");
        let mut txn = self.doc().transact_mut();
        let wanted: HashMap<&str, Any> = entries
            .iter()
            .filter_map(|e| {
                let json = serde_json::to_string(e).ok()?;
                Some((e.path.as_str(), Any::from_json(&json).ok()?))
            })
            .collect();
        let stale: Vec<String> = tree
            .keys(&txn)
            .filter(|k| !wanted.contains_key(k))
            .map(str::to_string)
            .collect();
        for key in stale {
            tree.remove(&mut txn, &key);
        }
        for (key, value) in wanted {
            match tree.get(&txn, key) {
                Some(Out::Any(old)) if old == value => {}
                _ => {
                    tree.insert(&mut txn, key, value);
                }
            }
        }
        txn.has_changes().then(|| txn.encode_update_v1())
    }
}

impl Room {
    /// Loads a room from its state file and the project file (the file wins).
    pub(crate) fn load(inner: &Inner, kind: Kind) -> Room {
        let doc = new_doc();
        match &kind {
            Kind::Project => {
                doc.get_or_insert_map("tree");
                doc.get_or_insert_map("meta");
            }
            Kind::File(_) => {
                doc.get_or_insert_text("text");
                doc.get_or_insert_map("review");
                doc.get_or_insert_map("replies");
            }
        }
        let loaded = std::fs::read(inner.state_file(&kind))
            .ok()
            .and_then(|bytes| Update::decode_v1(&bytes).ok())
            .is_some_and(|update| doc.transact_mut().apply_update(update).is_ok());
        let mut st = RoomState {
            awareness: Awareness::new(doc),
            conns: HashMap::new(),
            writers: Writers::default(),
            dirty_since: None,
            idle_since: Instant::now(),
        };
        match &kind {
            Kind::Project => {
                if st.set_tree(&inner.scan_tree()).is_some() {
                    st.mark_dirty();
                }
            }
            Kind::File(path) => {
                if let Ok(bytes) = std::fs::read(inner.root.join(path)) {
                    let disk = String::from_utf8_lossy(&bytes);
                    // A new doc gets its state file written soon, so clients that
                    // reconnect after a restart do not see the text twice.
                    if st.set_text(&disk).is_some() || !loaded {
                        st.mark_dirty();
                    }
                }
            }
        }
        Room {
            kind,
            st: Mutex::new(st),
            save_lock: Mutex::new(()),
        }
    }

    pub(crate) fn file_path(&self) -> Option<&str> {
        match &self.kind {
            Kind::File(p) => Some(p),
            Kind::Project => None,
        }
    }

    /// Registers a connection; returns the messages to send it first.
    pub(crate) fn add_conn(&self, id: u64, conn: Conn) -> Vec<Vec<u8>> {
        let mut st = self.st.lock();
        st.conns.insert(id, conn);
        let mut out = Vec::new();
        let sv = st.doc().transact().state_vector();
        out.push(Message::Sync(SyncMessage::SyncStep1(sv)).encode_v1());
        if let Ok(update) = st.awareness.update()
            && !update.clients.is_empty()
        {
            out.push(Message::Awareness(update).encode_v1());
        }
        out
    }

    pub(crate) fn remove_conn(&self, id: u64) {
        let mut st = self.st.lock();
        let Some(conn) = st.conns.remove(&id) else {
            return;
        };
        if let Some(pending) = conn.pending {
            st.revert(pending);
            st.mark_dirty();
        }
        let ids: Vec<ClientID> = conn.clients.into_iter().collect();
        for client in &ids {
            st.awareness.remove_state(*client);
        }
        if !ids.is_empty()
            && let Ok(update) = st.awareness.update_with_clients(ids)
        {
            st.broadcast(None, &Message::Awareness(update).encode_v1());
        }
        if st.conns.is_empty() {
            st.idle_since = Instant::now();
        }
    }

    /// Handles one binary frame of connection `id`; returns the replies for it.
    pub(crate) fn handle(&self, inner: &Inner, id: u64, data: &[u8]) -> Vec<Vec<u8>> {
        let mut replies = Vec::new();
        let mut st = self.st.lock();
        let Some(conn) = st.conns.get(&id) else {
            return replies;
        };
        let (user, ident) = (conn.user.clone(), conn.ident.clone());
        // Only `file:` rooms are checked; the project room is for edit+ (`meta`).
        let access = match (&self.kind, conn.access) {
            (Kind::Project, Access::Review) => Access::Read,
            (Kind::Project, Access::Edit) => Access::Write,
            (_, access) => access,
        };
        let mut decoder = DecoderV1::new(Cursor::new(data));
        let messages: Vec<_> = MessageReader::new(&mut decoder).collect();
        for message in messages {
            let Ok(message) = message else { break };
            match message {
                Message::Sync(SyncMessage::SyncStep1(sv)) => {
                    let update = st.doc().transact().encode_state_as_update_v1(&sv);
                    replies.push(Message::Sync(SyncMessage::SyncStep2(update)).encode_v1());
                }
                Message::Sync(SyncMessage::SyncStep2(bytes))
                | Message::Sync(SyncMessage::Update(bytes)) => {
                    match access {
                        Access::Read => continue,
                        Access::Review | Access::Edit => {
                            match st.apply_checked(id, &bytes) {
                                Applied::Accepted => {
                                    st.mark_dirty();
                                    inner.note_change(Some(&user));
                                }
                                Applied::Reverted => st.mark_dirty(),
                                Applied::Held | Applied::Nothing => {}
                            }
                            continue;
                        }
                        Access::Write => {}
                    }
                    let Ok(update) = Update::decode_v1(&bytes) else {
                        continue;
                    };
                    let changed = {
                        let mut txn = st.doc().transact_mut();
                        if txn.apply_update(update).is_err() {
                            continue;
                        }
                        txn.has_changes()
                    };
                    if changed {
                        let msg = Message::Sync(SyncMessage::Update(bytes)).encode_v1();
                        st.broadcast(Some(id), &msg);
                        st.mark_dirty();
                        inner.note_change(Some(&user));
                    }
                }
                Message::Awareness(mut update) => {
                    for entry in update.clients.values_mut() {
                        entry.json = with_ident(&entry.json, &ident).into();
                    }
                    let ids: Vec<ClientID> = update.clients.keys().copied().collect();
                    let msg = Message::Awareness(update.clone()).encode_v1();
                    if st.awareness.apply_update(update).is_ok() {
                        if let Some(c) = st.conns.get_mut(&id) {
                            c.clients.extend(ids);
                        }
                        // Also back to the sender, like the y-websocket server: a
                        // lone client needs traffic or it reconnects after 30 s.
                        st.broadcast(None, &msg);
                    }
                }
                Message::AwarenessQuery => {
                    if let Ok(update) = st.awareness.update() {
                        replies.push(Message::Awareness(update).encode_v1());
                    }
                }
                Message::Auth(_) | Message::Custom(..) => {}
            }
        }
        replies
    }

    pub(crate) fn text(&self) -> String {
        self.st.lock().text()
    }

    /// Server-side text change (outside edit, file API, restore), sent to all clients.
    pub(crate) fn apply_text(&self, inner: &Inner, new: &str) -> bool {
        let mut st = self.st.lock();
        let Some(update) = st.set_text(new) else {
            return false;
        };
        st.broadcast(
            None,
            &Message::Sync(SyncMessage::Update(update)).encode_v1(),
        );
        st.mark_dirty();
        drop(st);
        inner.note_change(None);
        true
    }

    /// Project room: brings `tree` up to date.
    pub(crate) fn apply_tree(&self, entries: &[TreeEntry]) {
        let mut st = self.st.lock();
        if let Some(update) = st.set_tree(entries) {
            st.broadcast(
                None,
                &Message::Sync(SyncMessage::Update(update)).encode_v1(),
            );
            st.mark_dirty();
        }
    }

    /// Project room: `meta.main` if set.
    pub(crate) fn meta_main(&self) -> Option<String> {
        let st = self.st.lock();
        let meta = st.doc().get_or_insert_map("meta");
        let txn = st.doc().transact();
        match meta.get(&txn, "main") {
            Some(Out::Any(Any::String(s))) if !s.is_empty() => Some(s.to_string()),
            _ => None,
        }
    }

    /// Writes the state file and (for text docs) the project file if changed.
    pub(crate) fn save(&self, inner: &Inner) -> std::io::Result<()> {
        let _guard = self.save_lock.lock();
        let (text, state, doc) = {
            let mut st = self.st.lock();
            if st.dirty_since.take().is_none() {
                return Ok(());
            }
            let text = self.file_path().map(|_| st.text());
            let state = st
                .doc()
                .transact()
                .encode_state_as_update_v1(&StateVector::default());
            let doc = inner
                .observer
                .as_ref()
                .map(|_| (st.doc().clone(), st.writers.clone()));
            (text, state, doc)
        };
        let result = (|| {
            write_atomic(&inner.state_file(&self.kind), &state)?;
            if let (Some(path), Some(text)) = (self.file_path(), text) {
                let abs = inner.root.join(path);
                let disk = std::fs::read(&abs).ok();
                let unchanged = disk.as_deref() == Some(text.as_bytes());
                // An empty doc of a missing file does not create the file.
                if !unchanged && !(disk.is_none() && text.is_empty()) {
                    inner.written.lock().insert(path.to_string(), text.clone());
                    write_atomic(&abs, text.as_bytes())?;
                }
            }
            Ok(())
        })();
        if result.is_err() {
            self.st.lock().mark_dirty();
        } else if let (Some(observer), Some(path), Some((doc, writers))) =
            (&inner.observer, self.file_path(), doc)
        {
            observer.doc_saved_by(path, &doc, &writers);
        }
        result
    }

    /// Reverts held updates that waited too long (`policy.rs`).
    pub(crate) fn expire_held(&self) {
        let mut st = self.st.lock();
        if st.expire_held(HOLD_LIMIT) {
            st.mark_dirty();
        }
    }

    /// Project room: sets or clears `meta.main`, sent to all clients.
    pub(crate) fn set_meta_main(&self, main: Option<&str>) {
        if self.meta_main().as_deref() == main {
            return;
        }
        let mut st = self.st.lock();
        let update = {
            let meta = st.doc().get_or_insert_map("meta");
            let mut txn = st.doc().transact_mut();
            match main {
                Some(path) => {
                    meta.insert(&mut txn, "main", path);
                }
                None => {
                    meta.remove(&mut txn, "main");
                }
            }
            txn.encode_update_v1()
        };
        st.broadcast(
            None,
            &Message::Sync(SyncMessage::Update(update)).encode_v1(),
        );
        st.mark_dirty();
    }

    /// Closes all connections (used when the file is renamed or trashed).
    pub(crate) fn close_all(&self) {
        for conn in self.st.lock().conns.values() {
            conn.cancel.cancel();
        }
    }
}
