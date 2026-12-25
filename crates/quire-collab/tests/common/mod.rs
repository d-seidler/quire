//! Test utilities for the embeddable project hub.
#![allow(dead_code)]

use std::io::ErrorKind;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{Path as RoomPath, State, WebSocketUpgrade};
use axum::response::Response;
use axum::routing::get;
use quire_collab::{
    Access, ChangeStatus, ConnInfo, FileDiff, HistorySource, HubOptions, ProjectHub, Version,
};
use tokio_tungstenite::tungstenite::{self, Message as WsMessage, WebSocket};
use yrs::encoding::read::Cursor;
use yrs::sync::{Message, MessageReader, SyncMessage};
use yrs::updates::decoder::{Decode, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{Any, Doc, GetString, Map, OffsetKind, Options, Out, ReadTxn, Text, Transact, Update};

pub struct RunningHub {
    pub hub: Arc<ProjectHub>,
    addr: SocketAddr,
    worker: Option<std::thread::JoinHandle<()>>,
    stopped: tokio_util::sync::CancellationToken,
}

impl RunningHub {
    pub fn start(options: HubOptions) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let stopped = tokio_util::sync::CancellationToken::new();
        let stop = stopped.clone();
        let (send, receive) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap()
                .block_on(async move {
                    let hub = ProjectHub::open(options).unwrap();
                    send.send(hub.clone()).unwrap();
                    let router = axum::Router::new()
                        .route("/ws/{room}/{user}/{mode}", get(room))
                        .with_state(hub);
                    let listener = tokio::net::TcpListener::from_std(listener).unwrap();
                    axum::serve(listener, router)
                        .with_graceful_shutdown(stop.cancelled_owned())
                        .await
                        .unwrap();
                });
        });
        Self {
            hub: receive.recv().unwrap(),
            addr,
            worker: Some(worker),
            stopped,
        }
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn shutdown(mut self) {
        self.stop();
    }

    fn stop(&mut self) {
        if let Some(worker) = self.worker.take() {
            let result = self.hub.close();
            self.stopped.cancel();
            worker.join().unwrap();
            result.unwrap();
        }
    }
}

impl Drop for RunningHub {
    fn drop(&mut self) {
        self.stop();
    }
}

async fn room(
    State(hub): State<Arc<ProjectHub>>,
    RoomPath((name, user, mode)): RoomPath<(String, String, String)>,
    ws: WebSocketUpgrade,
) -> Response {
    ws.on_upgrade(move |socket| async move {
        hub.serve_socket(
            socket,
            name,
            ConnInfo {
                user_id: user.clone(),
                user_name: user,
                color: "#222222".into(),
                access: match mode.as_str() {
                    "write" => Access::Write,
                    "edit" => Access::Edit,
                    "review" => Access::Review,
                    _ => Access::Read,
                },
            },
        )
        .await
    })
}

pub const EDIT: bool = true;
pub const OWNER: bool = true;
pub const REVIEW: bool = true;
pub const READ: bool = false;

pub fn start(root: &Path) -> RunningHub {
    RunningHub::start(HubOptions {
        save_delay: Duration::from_millis(50),
        ..HubOptions::new(root)
    })
}

/// A temp project with the given files.
pub fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for (path, text) in files {
        let abs = dir.path().join(path);
        std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
        std::fs::write(abs, text).unwrap();
    }
    dir
}

pub fn read(root: &Path, path: &str) -> String {
    std::fs::read_to_string(root.join(path)).unwrap_or_default()
}

/// Polls `cond` for up to 5 s.
pub fn eventually(mut cond: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if cond() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    cond()
}

pub fn enc(room: &str) -> String {
    room.replace(':', "%3A").replace('/', "%2F")
}

/// A y-websocket client with its own doc.
pub struct Client {
    ws: WebSocket<TcpStream>,
    pub doc: Doc,
    pub closed: bool,
    /// Document updates received after the initial sync.
    pub updates: usize,
}

impl Client {
    pub fn connect(
        addr: SocketAddr,
        room: &str,
        can_write: bool,
        user: &str,
    ) -> tungstenite::Result<Self> {
        Self::connect_as(addr, room, if can_write { "write" } else { "read" }, user)
    }

    /// Connects with `mode` "read", "review", "edit" or "write" (unchecked).
    pub fn connect_as(
        addr: SocketAddr,
        room: &str,
        mode: &str,
        user: &str,
    ) -> tungstenite::Result<Self> {
        let stream = TcpStream::connect(addr)?;
        let url = format!("ws://{addr}/ws/{}/{user}/{mode}", enc(room));
        let (ws, _) = tungstenite::client(url, stream).map_err(|e| match e {
            tungstenite::HandshakeError::Failure(e) => e,
            tungstenite::HandshakeError::Interrupted(_) => {
                tungstenite::Error::Io(std::io::Error::other("interrupted"))
            }
        })?;
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_millis(10)))?;
        let doc = Doc::with_options(Options {
            offset_kind: OffsetKind::Utf16,
            ..Default::default()
        });
        let mut client = Self {
            ws,
            doc,
            closed: false,
            updates: 0,
        };
        let sv = client.doc.transact().state_vector();
        client.send(Message::Sync(SyncMessage::SyncStep1(sv)));
        Ok(client)
    }

    pub fn send(&mut self, msg: Message) {
        let _ = self.ws.send(WsMessage::Binary(msg.encode_v1().into()));
    }

    /// Reads what arrives during `dur`.
    pub fn pump(&mut self, dur: Duration) {
        let deadline = Instant::now() + dur;
        while Instant::now() < deadline && !self.closed {
            self.read_once();
        }
    }

    fn read_once(&mut self) {
        match self.ws.read() {
            Ok(WsMessage::Binary(data)) => self.handle(&data),
            Ok(WsMessage::Close(_)) => self.closed = true,
            Ok(_) => {}
            Err(tungstenite::Error::Io(e))
                if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => self.closed = true,
        }
    }

    fn handle(&mut self, data: &[u8]) {
        let mut decoder = DecoderV1::new(Cursor::new(data));
        let messages: Vec<_> = MessageReader::new(&mut decoder).collect();
        for msg in messages {
            match msg.unwrap() {
                Message::Sync(SyncMessage::SyncStep1(sv)) => {
                    let update = self.doc.transact().encode_state_as_update_v1(&sv);
                    self.send(Message::Sync(SyncMessage::SyncStep2(update)));
                }
                Message::Sync(SyncMessage::SyncStep2(u)) => {
                    self.doc
                        .transact_mut()
                        .apply_update(Update::decode_v1(&u).unwrap())
                        .unwrap();
                }
                Message::Sync(SyncMessage::Update(u)) => {
                    self.updates += 1;
                    self.doc
                        .transact_mut()
                        .apply_update(Update::decode_v1(&u).unwrap())
                        .unwrap();
                }
                _ => {}
            }
        }
    }

    /// Reads until `cond` holds (max 5 s).
    pub fn wait(&mut self, cond: impl Fn(&Client) -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if cond(self) {
                return true;
            }
            if self.closed {
                return false;
            }
            self.read_once();
        }
        cond(self)
    }

    pub fn text(&self) -> String {
        let text = self.doc.get_or_insert_text("text");
        text.get_string(&self.doc.transact())
    }

    pub fn insert(&mut self, index: u32, s: &str) {
        let text = self.doc.get_or_insert_text("text");
        let update = {
            let mut txn = self.doc.transact_mut();
            text.insert(&mut txn, index, s);
            txn.encode_update_v1()
        };
        self.send(Message::Sync(SyncMessage::Update(update)));
    }

    pub fn set_entry(&mut self, map: &str, key: &str, value: &str) {
        let m = self.doc.get_or_insert_map(map);
        let update = {
            let mut txn = self.doc.transact_mut();
            m.insert(&mut txn, key, value);
            txn.encode_update_v1()
        };
        self.send(Message::Sync(SyncMessage::Update(update)));
    }

    pub fn entry(&self, map: &str, key: &str) -> Option<Out> {
        let m = self.doc.get_or_insert_map(map);
        m.get(&self.doc.transact(), key)
    }

    pub fn keys(&self, map: &str) -> Vec<String> {
        let m = self.doc.get_or_insert_map(map);
        let txn = self.doc.transact();
        let mut keys: Vec<String> = m.keys(&txn).map(str::to_string).collect();
        keys.sort();
        keys
    }

    /// `isDir` of a `project/tree` entry.
    pub fn tree_is_dir(&self, path: &str) -> Option<bool> {
        match self.entry("tree", path)? {
            Out::Any(Any::Map(m)) => match m.get("isDir") {
                Some(Any::Bool(b)) => Some(*b),
                _ => None,
            },
            _ => None,
        }
    }
}

/// A [`HistorySource`] that records calls.
#[derive(Default)]
pub struct FakeHistory {
    pub snapshots: Mutex<Vec<Version>>,
    pub labels: Mutex<Vec<(String, String)>>,
}

impl FakeHistory {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }
}

impl HistorySource for FakeHistory {
    fn snapshot(&self, message: &str, authors: &[String]) -> Result<Option<Version>, String> {
        let mut snaps = self.snapshots.lock().unwrap();
        let v = Version {
            rev: format!("r{}", snaps.len() + 1),
            time: 0,
            authors: authors.to_vec(),
            message: message.to_string(),
            labels: vec![],
            files: vec![],
        };
        snaps.push(v.clone());
        Ok(Some(v))
    }
    fn list(&self, limit: usize, _before: Option<&str>) -> Result<Vec<Version>, String> {
        let snaps = self.snapshots.lock().unwrap();
        Ok(snaps.iter().rev().take(limit).cloned().collect())
    }
    fn version(&self, rev: &str) -> Result<Version, String> {
        self.snapshots
            .lock()
            .unwrap()
            .iter()
            .find(|v| v.rev == rev)
            .cloned()
            .ok_or_else(|| format!("unbekannt: {rev}"))
    }
    fn label(&self, rev: &str, name: &str) -> Result<(), String> {
        self.labels.lock().unwrap().push((rev.into(), name.into()));
        Ok(())
    }
    fn remove_label(&self, rev: &str, name: &str) -> Result<(), String> {
        self.labels
            .lock()
            .unwrap()
            .retain(|(r, n)| !(r == rev && n == name));
        Ok(())
    }
    fn file_at(&self, _rev: &str, path: &str) -> Result<Option<Vec<u8>>, String> {
        Ok((path == "main.typ").then(|| b"Alte Fassung".to_vec()))
    }
    fn diff(
        &self,
        from: &str,
        to: Option<&str>,
        path: Option<&str>,
    ) -> Result<Vec<FileDiff>, String> {
        Ok(vec![FileDiff {
            path: path.unwrap_or("main.typ").into(),
            status: ChangeStatus::Modified,
            old_path: None,
            old_text: Some(from.into()),
            new_text: Some(to.unwrap_or("jetzt").into()),
            binary: false,
        }])
    }
}

pub fn root_of(dir: &tempfile::TempDir) -> PathBuf {
    dir.path().canonicalize().unwrap()
}
