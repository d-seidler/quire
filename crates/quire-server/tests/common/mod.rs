//! Test helpers: a fresh database per test, a running server on `127.0.0.1:0` and an HTTP
//! client that keeps cookies and sends `X-Quire-CSRF`.
#![allow(dead_code)]

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use quire_server::config::Registration;
use quire_server::storage::DiskBlobStore;
use quire_server::{AppState, Config, app, db};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection, PgPool};

pub const PASSWORD: &str = "correct horse battery";

pub struct Server {
    pub addr: SocketAddr,
    pub db: PgPool,
    pub config: Arc<Config>,
    pub data: tempfile::TempDir,
    pub web: tempfile::TempDir,
    admin_url: String,
    db_name: String,
    task: tokio::task::JoinHandle<()>,
}

/// Starts a server on a fresh database, or `None` (with a note) without
/// `QUIRE_TEST_DATABASE_URL`.
pub async fn start() -> Option<Server> {
    start_with(|_| {}).await
}

pub async fn start_with(tweak: impl FnOnce(&mut Config)) -> Option<Server> {
    let Ok(admin_url) = std::env::var("QUIRE_TEST_DATABASE_URL") else {
        eprintln!("QUIRE_TEST_DATABASE_URL not set: skipping");
        return None;
    };
    let db_name = format!("quire_t_{}", uuid::Uuid::new_v4().simple());
    let mut conn = PgConnection::connect(&admin_url)
        .await
        .expect("test database");
    sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {db_name}")))
        .execute(&mut conn)
        .await
        .unwrap();
    conn.close().await.unwrap();
    let (base, _) = admin_url.rsplit_once('/').expect("database url with /db");
    let url = format!("{base}/{db_name}");
    let pool = db::connect(&url).await.unwrap();
    db::migrate(&pool).await.unwrap();

    let data = tempfile::tempdir().unwrap();
    let web = tempfile::tempdir().unwrap();
    std::fs::write(
        web.path().join("index.html"),
        "<!doctype html><title>Quire</title>",
    )
    .unwrap();
    std::fs::write(web.path().join("app.js"), "console.log(1)").unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut config = Config {
        bind: addr,
        public_url: format!("http://{addr}"),
        database_url: url,
        data_dir: data.path().to_path_buf(),
        web_dir: web.path().to_path_buf(),
        registration: Registration::Closed,
        ..Config::default()
    };
    tweak(&mut config);
    let config = Arc::new(config);
    let blobs: Arc<dyn quire_server::storage::BlobStore> =
        Arc::new(DiskBlobStore::new(data.path()));
    let events = Arc::new(quire_server::events::EventHub::new());
    let indexer = quire_server::review_index::ReviewIndexer::new(pool.clone(), events.clone());
    let state = AppState {
        db: pool.clone(),
        config: config.clone(),
        blobs: blobs.clone(),
        rooms: Arc::new(quire_server::rooms::Rooms::new(
            config.clone(),
            blobs,
            Some(indexer),
        )),
        events,
        metrics: Arc::new(quire_server::metrics::Metrics::new()),
    };
    let router = app::router(state);
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    Some(Server {
        addr,
        db: pool,
        config,
        data,
        web,
        admin_url,
        db_name,
        task,
    })
}

impl Server {
    pub fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    pub fn client(&self) -> Client {
        Client {
            base: format!("http://{}/api/v1", self.addr),
            http: reqwest::Client::builder()
                .cookie_store(true)
                .build()
                .unwrap(),
            csrf: Arc::new(Mutex::new(None)),
            bearer: None,
        }
    }

    /// An account invite link as `create-admin` makes it.
    pub async fn account_link(&self, email: Option<&str>, make_admin: bool) -> String {
        let invite = quire_server::admin::create_account_invite(
            &self.db,
            &self.config,
            email.map(str::to_owned),
            make_admin,
            24,
            None,
        )
        .await
        .unwrap();
        invite.link.unwrap()
    }

    /// Registers through an account invite and returns the signed-in client.
    pub async fn user(&self, email: &str, name: &str, admin: bool) -> Client {
        let link = self.account_link(Some(email), admin).await;
        let c = self.client();
        let res = c.register(&token_of(&link), email, name).await;
        assert_eq!(res.status, StatusCode::OK, "{}", res.body);
        c
    }

    /// Drops the test database.
    pub async fn stop(self) {
        self.task.abort();
        self.db.close().await;
        let mut conn = PgConnection::connect(&self.admin_url).await.unwrap();
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE IF EXISTS {} WITH (FORCE)",
            self.db_name
        )))
        .execute(&mut conn)
        .await
        .unwrap();
        conn.close().await.unwrap();
    }
}

pub fn token_of(link: &str) -> String {
    link.rsplit('/').next().unwrap().to_owned()
}

pub struct Res {
    pub status: StatusCode,
    pub body: Value,
    pub headers: reqwest::header::HeaderMap,
}

impl Res {
    pub fn code(&self) -> &str {
        self.body["error"]["code"].as_str().unwrap_or("")
    }
}

#[derive(Clone)]
pub struct Client {
    base: String,
    http: reqwest::Client,
    csrf: Arc<Mutex<Option<String>>>,
    pub bearer: Option<String>,
}

impl Client {
    pub fn with_bearer(&self, token: &str) -> Client {
        Client {
            base: self.base.clone(),
            http: reqwest::Client::new(),
            csrf: Arc::new(Mutex::new(None)),
            bearer: Some(token.to_owned()),
        }
    }

    pub fn set_csrf(&self, csrf: Option<String>) {
        *self.csrf.lock().unwrap() = csrf;
    }

    pub async fn send(&self, method: Method, path: &str, body: Option<Value>) -> Res {
        let mut req = self.http.request(method, format!("{}{path}", self.base));
        if let Some(csrf) = self.csrf.lock().unwrap().clone() {
            req = req.header("X-Quire-CSRF", csrf);
        }
        if let Some(token) = &self.bearer {
            req = req.bearer_auth(token);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let res = req.send().await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let text = res.text().await.unwrap();
        let body = if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).unwrap_or(Value::String(text))
        };
        if let Some(csrf) = body
            .get("csrf")
            .and_then(Value::as_str)
            .filter(|c| !c.is_empty())
        {
            self.set_csrf(Some(csrf.to_owned()));
        }
        Res {
            status,
            body,
            headers,
        }
    }

    pub async fn get(&self, path: &str) -> Res {
        self.send(Method::GET, path, None).await
    }
    pub async fn post(&self, path: &str, body: Value) -> Res {
        self.send(Method::POST, path, Some(body)).await
    }
    pub async fn patch(&self, path: &str, body: Value) -> Res {
        self.send(Method::PATCH, path, Some(body)).await
    }
    pub async fn put(&self, path: &str, body: Value) -> Res {
        self.send(Method::PUT, path, Some(body)).await
    }
    pub async fn delete(&self, path: &str) -> Res {
        self.send(Method::DELETE, path, None).await
    }

    pub async fn register(&self, token: &str, email: &str, name: &str) -> Res {
        self.post(
            "/auth/register",
            json!({ "inviteToken": token, "email": email, "name": name, "password": PASSWORD }),
        )
        .await
    }

    pub async fn login(&self, email: &str, password: &str) -> Res {
        self.post(
            "/auth/login",
            json!({ "email": email, "password": password }),
        )
        .await
    }

    pub async fn me(&self) -> Value {
        let res = self.get("/auth/me").await;
        assert_eq!(res.status, StatusCode::OK, "{}", res.body);
        res.body
    }

    /// Creates a project and returns its JSON.
    pub async fn project(&self, name: &str) -> Value {
        let res = self.post("/projects", json!({ "name": name })).await;
        assert_eq!(res.status, StatusCode::OK, "{}", res.body);
        res.body
    }

    /// A GET whose answer body is kept as raw bytes.
    pub async fn get_bytes(&self, path: &str) -> (StatusCode, reqwest::header::HeaderMap, Vec<u8>) {
        let mut req = self.http.get(format!("{}{path}", self.base));
        if let Some(token) = &self.bearer {
            req = req.bearer_auth(token);
        }
        let res = req.send().await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        (status, headers, res.bytes().await.unwrap().to_vec())
    }

    /// A multipart POST (with CSRF header and bearer token like [`Client::send`]).
    pub async fn post_multipart(&self, path: &str, form: reqwest::multipart::Form) -> Res {
        let mut req = self
            .http
            .post(format!("{}{path}", self.base))
            .multipart(form);
        if let Some(csrf) = self.csrf.lock().unwrap().clone() {
            req = req.header("X-Quire-CSRF", csrf);
        }
        if let Some(token) = &self.bearer {
            req = req.bearer_auth(token);
        }
        let res = req.send().await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let text = res.text().await.unwrap();
        let body = serde_json::from_str(&text).unwrap_or(Value::String(text));
        Res {
            status,
            body,
            headers,
        }
    }

    /// A request with a raw body; returns status and raw answer.
    pub async fn raw(&self, method: Method, path: &str, body: Vec<u8>) -> (StatusCode, Vec<u8>) {
        let mut req = self
            .http
            .request(method, format!("{}{path}", self.base))
            .body(body);
        if let Some(csrf) = self.csrf.lock().unwrap().clone() {
            req = req.header("X-Quire-CSRF", csrf);
        }
        if let Some(token) = &self.bearer {
            req = req.bearer_auth(token);
        }
        let res = req.send().await.unwrap();
        let status = res.status();
        (status, res.bytes().await.unwrap().to_vec())
    }

    /// A multipart upload.
    pub async fn multipart(&self, path: &str, form: reqwest::multipart::Form) -> Res {
        let mut req = self
            .http
            .post(format!("{}{path}", self.base))
            .multipart(form);
        if let Some(csrf) = self.csrf.lock().unwrap().clone() {
            req = req.header("X-Quire-CSRF", csrf);
        }
        if let Some(token) = &self.bearer {
            req = req.bearer_auth(token);
        }
        let res = req.send().await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let text = res.text().await.unwrap();
        let body = serde_json::from_str(&text).unwrap_or(Value::String(text));
        Res {
            status,
            body,
            headers,
        }
    }

    /// Creates a personal access token (`qt_…`).
    pub async fn token(&self) -> String {
        let res = self.post("/auth/tokens", json!({ "name": "test" })).await;
        assert_eq!(res.status, StatusCode::OK, "{}", res.body);
        res.body["token"].as_str().unwrap().to_owned()
    }

    /// The account id.
    pub async fn id(&self) -> String {
        self.me().await["user"]["id"].as_str().unwrap().to_owned()
    }

    /// Adds an existing account to a project.
    pub async fn add_member(&self, project: &str, email: &str, role: &str) {
        let res = self
            .post(
                &format!("/projects/{project}/members"),
                json!({ "email": email, "role": role }),
            )
            .await;
        assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    }
}

// ---- wave 2, server-rooms: rooms, files, history -------------------------------------------

/// Like [`start_with`], with a [`quire_server::rooms::DocListener`].
pub async fn start_with_listener(
    tweak: impl FnOnce(&mut Config),
    listener: Option<Arc<dyn quire_server::rooms::DocListener>>,
) -> Option<Server> {
    let Ok(admin_url) = std::env::var("QUIRE_TEST_DATABASE_URL") else {
        eprintln!("QUIRE_TEST_DATABASE_URL not set: skipping");
        return None;
    };
    let db_name = format!("quire_t_{}", uuid::Uuid::new_v4().simple());
    let mut conn = PgConnection::connect(&admin_url)
        .await
        .expect("test database");
    sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {db_name}")))
        .execute(&mut conn)
        .await
        .unwrap();
    conn.close().await.unwrap();
    let (base, _) = admin_url.rsplit_once('/').expect("database url with /db");
    let url = format!("{base}/{db_name}");
    let pool = db::connect(&url).await.unwrap();
    db::migrate(&pool).await.unwrap();

    let data = tempfile::tempdir().unwrap();
    let web = tempfile::tempdir().unwrap();
    std::fs::write(web.path().join("index.html"), "<!doctype html>").unwrap();

    let listener_socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener_socket.local_addr().unwrap();
    let mut config = Config {
        bind: addr,
        public_url: format!("http://{addr}"),
        database_url: url,
        data_dir: data.path().to_path_buf(),
        web_dir: web.path().to_path_buf(),
        registration: Registration::Closed,
        ..Config::default()
    };
    tweak(&mut config);
    let config = Arc::new(config);
    let blobs: Arc<dyn quire_server::storage::BlobStore> =
        Arc::new(DiskBlobStore::new(data.path()));
    let state = AppState {
        db: pool.clone(),
        config: config.clone(),
        blobs: blobs.clone(),
        rooms: Arc::new(quire_server::rooms::Rooms::new(
            config.clone(),
            blobs,
            listener,
        )),
        events: Arc::new(quire_server::events::EventHub::new()),
        metrics: Arc::new(quire_server::metrics::Metrics::new()),
    };
    let router = app::router(state);
    let task = tokio::spawn(async move {
        axum::serve(
            listener_socket,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    Some(Server {
        addr,
        db: pool,
        config,
        data,
        web,
        admin_url,
        db_name,
        task,
    })
}

impl Server {
    /// Registers through an account invite; returns the client and its `Cookie` header value.
    pub async fn user_with_cookie(&self, email: &str, name: &str) -> (Client, String) {
        let link = self.account_link(Some(email), false).await;
        let c = self.client();
        let res = c.register(&token_of(&link), email, name).await;
        assert_eq!(res.status, StatusCode::OK, "{}", res.body);
        let cookie = res
            .headers
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .find(|v| v.starts_with("quire_session="))
            .and_then(|v| v.split(';').next())
            .expect("session cookie")
            .to_owned();
        (c, cookie)
    }

    /// A project file on disk.
    pub fn file(&self, project: &str, path: &str) -> Option<String> {
        std::fs::read_to_string(self.data.path().join("projects").join(project).join(path)).ok()
    }

    /// `ws://…/api/v1/projects/<id>/ws/<room>`.
    pub fn ws_url(&self, project: &str, room: &str) -> String {
        let room = room.replace(':', "%3A").replace('/', "%2F");
        format!("ws://{}/api/v1/projects/{project}/ws/{room}", self.addr)
    }
}

/// Polls `cond` for up to 5 s.
pub async fn eventually(mut cond: impl FnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        if cond() {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    cond()
}

pub enum WsAuth<'a> {
    None,
    Token(&'a str),
    /// Cookie header value and `Origin` (None: no Origin header).
    Cookie(&'a str, Option<&'a str>),
}

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// A y-websocket client with its own doc.
pub struct Ws {
    stream: WsStream,
    pub doc: yrs::Doc,
    pub closed: bool,
    /// Awareness states received (JSON).
    pub awareness: Vec<String>,
}

impl Ws {
    /// Connects; Err(status) when the server answers the upgrade with an HTTP error.
    pub async fn connect(url: &str, auth: WsAuth<'_>) -> Result<Ws, u16> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let url = match auth {
            WsAuth::Token(t) => format!("{url}?access_token={t}"),
            _ => url.to_owned(),
        };
        let mut req = url.into_client_request().unwrap();
        if let WsAuth::Cookie(cookie, origin) = auth {
            req.headers_mut().insert("Cookie", cookie.parse().unwrap());
            if let Some(origin) = origin {
                req.headers_mut().insert("Origin", origin.parse().unwrap());
            }
        }
        let (stream, _) = match tokio_tungstenite::connect_async(req).await {
            Ok(x) => x,
            Err(tokio_tungstenite::tungstenite::Error::Http(res)) => {
                return Err(res.status().as_u16());
            }
            Err(e) => panic!("websocket: {e}"),
        };
        let doc = yrs::Doc::with_options(yrs::Options {
            offset_kind: yrs::OffsetKind::Utf16,
            ..Default::default()
        });
        let mut ws = Ws {
            stream,
            doc,
            closed: false,
            awareness: Vec::new(),
        };
        use yrs::{ReadTxn, Transact};
        let sv = ws.doc.transact().state_vector();
        ws.send(yrs::sync::Message::Sync(yrs::sync::SyncMessage::SyncStep1(
            sv,
        )))
        .await;
        Ok(ws)
    }

    pub async fn send(&mut self, msg: yrs::sync::Message) {
        use futures_util::SinkExt;
        use yrs::updates::encoder::Encode;
        let _ = self
            .stream
            .send(tokio_tungstenite::tungstenite::Message::Binary(
                msg.encode_v1().into(),
            ))
            .await;
    }

    async fn read_once(&mut self) {
        use futures_util::StreamExt;
        use tokio_tungstenite::tungstenite::Message as WsMessage;
        let next =
            tokio::time::timeout(std::time::Duration::from_millis(20), self.stream.next()).await;
        match next {
            Err(_) => {}
            Ok(Some(Ok(WsMessage::Binary(data)))) => self.handle(&data).await,
            Ok(Some(Ok(WsMessage::Close(_)))) | Ok(Some(Err(_))) | Ok(None) => self.closed = true,
            Ok(Some(Ok(_))) => {}
        }
    }

    async fn handle(&mut self, data: &[u8]) {
        use yrs::encoding::read::Cursor;
        use yrs::sync::{Message, MessageReader, SyncMessage};
        use yrs::updates::decoder::{Decode, DecoderV1};
        use yrs::{ReadTxn, Transact, Update};
        let messages: Vec<_> = {
            let mut decoder = DecoderV1::new(Cursor::new(data));
            MessageReader::new(&mut decoder).collect()
        };
        for msg in messages {
            match msg.unwrap() {
                Message::Sync(SyncMessage::SyncStep1(sv)) => {
                    let update = self.doc.transact().encode_state_as_update_v1(&sv);
                    self.send(Message::Sync(SyncMessage::SyncStep2(update)))
                        .await;
                }
                Message::Sync(SyncMessage::SyncStep2(u))
                | Message::Sync(SyncMessage::Update(u)) => {
                    self.doc
                        .transact_mut()
                        .apply_update(Update::decode_v1(&u).unwrap())
                        .unwrap();
                }
                Message::Awareness(update) => {
                    for entry in update.clients.values() {
                        self.awareness.push(entry.json.to_string());
                    }
                }
                _ => {}
            }
        }
    }

    /// Reads what arrives during `dur`.
    pub async fn pump(&mut self, dur: std::time::Duration) {
        let deadline = std::time::Instant::now() + dur;
        while std::time::Instant::now() < deadline && !self.closed {
            self.read_once().await;
        }
    }

    /// Reads until `cond` holds (max 5 s).
    pub async fn wait(&mut self, cond: impl Fn(&Ws) -> bool) -> bool {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if cond(self) {
                return true;
            }
            if self.closed {
                return false;
            }
            self.read_once().await;
        }
        cond(self)
    }

    pub fn text(&self) -> String {
        use yrs::{GetString, Transact};
        let text = self.doc.get_or_insert_text("text");
        text.get_string(&self.doc.transact())
    }

    pub async fn insert(&mut self, index: u32, s: &str) {
        use yrs::{Text, Transact};
        let text = self.doc.get_or_insert_text("text");
        let update = {
            let mut txn = self.doc.transact_mut();
            text.insert(&mut txn, index, s);
            txn.encode_update_v1()
        };
        self.send(yrs::sync::Message::Sync(yrs::sync::SyncMessage::Update(
            update,
        )))
        .await;
    }

    /// A string entry of a map (`meta.main`), if set.
    pub fn entry(&self, map: &str, key: &str) -> Option<String> {
        use yrs::{Map, Out, Transact};
        let m = self.doc.get_or_insert_map(map);
        match m.get(&self.doc.transact(), key) {
            Some(Out::Any(yrs::Any::String(s))) => Some(s.to_string()),
            _ => None,
        }
    }

    /// Sends an awareness state for `client`.
    pub async fn announce(&mut self, client: u64, json: &str) {
        let mut clients = std::collections::HashMap::new();
        clients.insert(
            yrs::ClientID::new(client),
            yrs::sync::awareness::AwarenessUpdateEntry {
                clock: 1,
                json: json.into(),
            },
        );
        self.send(yrs::sync::Message::Awareness(
            yrs::sync::awareness::AwarenessUpdate { clients },
        ))
        .await;
    }
}
