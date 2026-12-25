//! `quire --mcp-attach`: the stdio bridge between a Claude client and the running Quire app.
//!
//! Claude clients start their MCP servers when they start, so the bridge runs without the
//! app (no window, no Tauri): it answers `initialize`, `ping` and `tools/list` itself from the
//! compiled-in tool definitions ([`quire_mcp::tool_list`]). On a tool call it reads the
//! connection file `mcp.json` (written by the app, see [`quire_mcp::start`]), connects to the
//! app's Streamable HTTP endpoint and forwards the call; the app's answer goes back unchanged.
//! If no app answers, the bridge opens Quire and waits for it (up to [`OPEN_TIMEOUT`]). A
//! dropped connection fails only the call in flight; the next call reconnects, re-reading
//! `mcp.json`.
//!
//! Messages are newline-delimited JSON-RPC on stdin/stdout. Stdout carries only protocol
//! messages; logs go to stderr.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value as Json, json};

pub use crate::mcp_register::ATTACH_ARG;

/// Bundle identifier of the app (`identifier` in `tauri.conf.json`), also the name of its
/// config folder.
pub const IDENTIFIER: &str = "de.dese.quire";
/// How long a tool call waits for Quire to appear after opening it.
pub const OPEN_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a forwarded tool call may take.
const CALL_TIMEOUT: Duration = Duration::from_secs(600);
/// How long the handshake after connecting may take.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long connecting to the port may take (it is on this machine).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
/// Id of the bridge's own `initialize` request to the app.
const INIT_ID: &str = "quire-bridge-init";

/// Quire's config folder under `home`, as Tauri's `app_config_dir` resolves it.
pub fn config_dir(home: &Path) -> PathBuf {
    let base = if cfg!(target_os = "macos") {
        home.join("Library/Application Support")
    } else if cfg!(windows) {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"))
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| home.join(".config"))
    };
    base.join(IDENTIFIER)
}

/// An open MCP session with the app.
struct Conn {
    url: String,
    token: String,
    session: Option<String>,
    agent: ureq::Agent,
}

/// Why a request to the app failed.
#[derive(Debug)]
enum PostError {
    /// Nothing listens on the port: the request was not sent.
    NotSent(String),
    /// The app answered with an HTTP error status.
    Status(u16, String),
    /// The connection broke or the answer was not understood.
    Broken(String),
}

impl std::fmt::Display for PostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PostError::NotSent(e) | PostError::Broken(e) => write!(f, "{e}"),
            PostError::Status(code, e) => write!(f, "HTTP {code}: {e}"),
        }
    }
}

/// Why connecting to the app failed.
enum ConnectError {
    /// No connection file, or nothing listens: Quire is not running.
    Absent(String),
    /// Something answers, but not as expected (busy, wrong token, …).
    Failed(String),
}

impl Conn {
    /// Posts one JSON-RPC message. Returns the answer with the id `id` (as the app sent it),
    /// or `None` for a notification.
    fn post(
        &mut self,
        body: &str,
        id: Option<&Json>,
        timeout: Duration,
    ) -> Result<Option<String>, PostError> {
        let mut request = self
            .agent
            .post(&self.url)
            .timeout(timeout)
            .set("Authorization", &format!("Bearer {}", self.token))
            .set("Content-Type", "application/json")
            .set("Accept", "application/json, text/event-stream");
        if let Some(s) = &self.session {
            request = request.set("Mcp-Session-Id", s);
        }
        let response = match request.send_string(body) {
            Ok(r) => r,
            Err(ureq::Error::Status(code, r)) => {
                return Err(PostError::Status(code, r.into_string().unwrap_or_default()));
            }
            Err(ureq::Error::Transport(t)) if t.kind() == ureq::ErrorKind::ConnectionFailed => {
                return Err(PostError::NotSent(t.to_string()));
            }
            Err(e) => return Err(PostError::Broken(e.to_string())),
        };
        if let Some(s) = response.header("Mcp-Session-Id") {
            self.session = Some(s.to_owned());
        }
        let Some(id) = id else {
            return Ok(None);
        };
        let sse = response.content_type() == "text/event-stream";
        let mut reader = BufReader::new(response.into_reader());
        let answer = if sse {
            read_sse(reader, id)
        } else {
            let mut text = String::new();
            reader
                .read_to_string(&mut text)
                .map_err(|e| PostError::Broken(e.to_string()))?;
            is_answer(&text, id).then(|| text.trim().to_owned())
        };
        answer
            .map(Some)
            .ok_or_else(|| PostError::Broken("Quire hat keine Antwort geschickt".into()))
    }
}

/// Whether `text` is the JSON-RPC answer to the request `id`.
fn is_answer(text: &str, id: &Json) -> bool {
    serde_json::from_str::<Json>(text).is_ok_and(|v| {
        v.get("id") == Some(id) && (v.get("result").is_some() || v.get("error").is_some())
    })
}

/// Reads server-sent events until the answer to `id` arrives; skips other messages.
fn read_sse(reader: impl BufRead, id: &Json) -> Option<String> {
    let mut data = String::new();
    for line in reader.lines() {
        let line = line.ok()?;
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            if is_answer(&data, id) {
                return Some(data);
            }
            data.clear();
        } else if let Some(d) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(d.strip_prefix(' ').unwrap_or(d));
        }
    }
    is_answer(&data, id).then_some(data)
}

/// The bridge state: the connection (if any) and how to open Quire.
pub struct Bridge {
    connection_file: PathBuf,
    open_app: Box<dyn FnMut() -> Result<(), String>>,
    /// How long to wait for Quire after opening it.
    pub timeout: Duration,
    conn: Option<Conn>,
    /// The client's `initialize` parameters, replayed to the app.
    init: Option<Json>,
}

impl Bridge {
    /// A bridge to the app described by `connection_file`. `open_app` starts Quire.
    pub fn new(connection_file: PathBuf, open_app: Box<dyn FnMut() -> Result<(), String>>) -> Self {
        Self {
            connection_file,
            open_app,
            timeout: OPEN_TIMEOUT,
            conn: None,
            init: None,
        }
    }

    /// Handles one line from the client; returns the line to send back, if any.
    pub fn handle_line(&mut self, line: &str) -> Option<String> {
        let Ok(msg) = serde_json::from_str::<Json>(line) else {
            return Some(error(Json::Null, -32700, "Parse error"));
        };
        // Notifications (and answers to requests we never send) need no reply.
        let id = msg.get("id").cloned()?;
        let method = msg.get("method").and_then(Json::as_str)?;
        let reply = match method {
            "initialize" => {
                self.init = msg.get("params").cloned();
                let mut info = serde_json::to_value(quire_mcp::server_info()).unwrap_or_default();
                // Answer with the client's protocol version (clients refuse versions they do
                // not know, e.g. Claude Code with a newer one from rmcp).
                if let Some(v) = msg
                    .pointer("/params/protocolVersion")
                    .filter(|v| v.is_string())
                {
                    info["protocolVersion"] = v.clone();
                }
                info
            }
            "ping" => json!({}),
            "tools/list" => json!({ "tools": quire_mcp::tool_list() }),
            "tools/call" => return Some(self.forward(id, line)),
            "resources/list" => json!({ "resources": [] }),
            "resources/templates/list" => json!({ "resourceTemplates": [] }),
            "prompts/list" => json!({ "prompts": [] }),
            _ => return Some(error(id, -32601, &format!("Method not found: {method}"))),
        };
        Some(json!({ "jsonrpc": "2.0", "id": id, "result": reply }).to_string())
    }

    /// Forwards a tool call to the app, connecting (and opening Quire) if needed.
    fn forward(&mut self, id: Json, line: &str) -> String {
        for attempt in 0..2 {
            if self.conn.is_none() {
                match self.connect() {
                    Ok(c) => self.conn = Some(c),
                    Err(e) => return tool_error(id, e),
                }
            }
            let conn = self.conn.as_mut().expect("connected above");
            match conn.post(line, Some(&id), CALL_TIMEOUT) {
                Ok(Some(reply)) => return reply,
                Ok(None) => unreachable!("a request with an id has an answer"),
                // The app is gone or restarted (new port, token or session): the call did not
                // run, so connect again and send it once more.
                Err(PostError::NotSent(_) | PostError::Status(401 | 404, _)) if attempt == 0 => {
                    eprintln!("quire bridge: session gone, reconnecting");
                    self.conn = None;
                }
                Err(e) => {
                    eprintln!("quire bridge: connection lost ({e})");
                    self.conn = None;
                    return tool_error(
                        id,
                        format!(
                            "Die Verbindung zu Quire ist abgebrochen ({e}). Der Aufruf wurde \
                             vielleicht nicht ausgeführt. Der nächste Aufruf verbindet neu \
                             (und öffnet Quire bei Bedarf)."
                        ),
                    );
                }
            }
        }
        tool_error(id, "Quire antwortet nicht.".into())
    }

    /// Connects to the running app; opens Quire and waits for it if it is not running.
    fn connect(&mut self) -> Result<Conn, String> {
        match self.try_connect() {
            Ok(c) => return Ok(c),
            Err(ConnectError::Failed(e)) => return Err(format!("Quire antwortet nicht ({e}).")),
            Err(ConnectError::Absent(e)) => eprintln!("quire bridge: {e}; opening Quire"),
        }
        (self.open_app)()
            .map_err(|e| format!("Quire läuft nicht und konnte nicht geöffnet werden: {e}"))?;
        let deadline = Instant::now() + self.timeout;
        let step = (self.timeout / 10).min(Duration::from_millis(250));
        let mut last = String::new();
        while Instant::now() < deadline {
            std::thread::sleep(step);
            match self.try_connect() {
                Ok(c) => return Ok(c),
                Err(ConnectError::Absent(e) | ConnectError::Failed(e)) => last = e,
            }
        }
        Err(format!(
            "Quire wurde geöffnet, war aber nach {} s noch nicht bereit ({last}). Nochmal \
             versuchen, sobald das Fenster offen ist.",
            self.timeout.as_secs_f64().round()
        ))
    }

    /// Reads the connection file and opens an MCP session (`initialize`, then
    /// `notifications/initialized`).
    fn try_connect(&self) -> Result<Conn, ConnectError> {
        let file = &self.connection_file;
        let info: Json = std::fs::read_to_string(file)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .ok_or_else(|| {
                ConnectError::Absent(format!("keine Verbindungsdatei {}", file.display()))
            })?;
        let token = info["token"].as_str().unwrap_or_default().to_owned();
        let url = match (info["url"].as_str(), info["port"].as_u64()) {
            (Some(url), _) => url.to_owned(),
            (None, Some(port)) => format!("http://127.0.0.1:{port}/mcp"),
            _ => return Err(ConnectError::Absent("Verbindungsdatei ohne Adresse".into())),
        };
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(CONNECT_TIMEOUT)
            .build();
        let mut conn = Conn {
            url,
            token,
            session: None,
            agent,
        };
        let params = self.init.clone().unwrap_or_else(|| {
            let info = serde_json::to_value(quire_mcp::server_info()).unwrap_or_default();
            json!({ "protocolVersion": info["protocolVersion"], "capabilities": {},
                "clientInfo": { "name": "quire-bridge", "version": env!("CARGO_PKG_VERSION") } })
        });
        let id = json!(INIT_ID);
        let init = json!({ "jsonrpc": "2.0", "id": id, "method": "initialize", "params": params });
        let fail = |e: PostError| match e {
            PostError::NotSent(e) => ConnectError::Absent(e),
            e => ConnectError::Failed(e.to_string()),
        };
        let reply = conn
            .post(&init.to_string(), Some(&id), PROBE_TIMEOUT)
            .map_err(fail)?
            .unwrap_or_default();
        if serde_json::from_str::<Json>(&reply).is_ok_and(|v| v.get("result").is_none()) {
            return Err(ConnectError::Failed(format!(
                "unerwartete Antwort: {reply}"
            )));
        }
        let initialized = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        conn.post(&initialized.to_string(), None, PROBE_TIMEOUT)
            .map_err(fail)?;
        eprintln!("quire bridge: connected to {}", conn.url);
        Ok(conn)
    }
}

fn error(id: Json, code: i64, message: &str) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }).to_string()
}

fn tool_error(id: Json, text: String) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "result": {
        "content": [{ "type": "text", "text": text }], "isError": true } })
    .to_string()
}

/// Opens Quire: on macOS by its bundle identifier, else (or if that fails) the own executable
/// without arguments, detached from the bridge's stdin and stdout.
pub fn open_quire() -> Result<(), String> {
    use std::process::{Command, Stdio};
    #[cfg(target_os = "macos")]
    {
        let status = Command::new("open")
            .args(["-b", IDENTIFIER])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        match status {
            Ok(s) if s.success() => return Ok(()),
            Ok(s) => eprintln!("quire bridge: 'open -b {IDENTIFIER}' failed ({s})"),
            Err(e) => eprintln!("quire bridge: 'open' failed ({e})"),
        }
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = Command::new(&exe);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| format!("{}: {e}", exe.display()))?;
    // Reap it when it exits, so no zombie stays behind while the bridge runs.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// Runs the bridge on stdin/stdout until stdin closes. Never exits because Quire is closed.
pub fn run_attach() -> std::io::Result<()> {
    let home = crate::mcp_register::home_dir().unwrap_or_default();
    let file = config_dir(&home).join("mcp.json");
    let mut bridge = Bridge::new(file, Box::new(open_quire));
    let mut stdout = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        if let Some(out) = bridge.handle_line(&line) {
            writeln!(stdout, "{out}")?;
            stdout.flush()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{TcpListener, TcpStream};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    /// A tiny stand-in for the app's HTTP endpoint. Tool calls are answered with the text
    /// "<tag>:<tool>" (as an error for the tool `fails`), as JSON or as server-sent events.
    struct FakeApp {
        port: u16,
        token: String,
        /// The next this many tool calls are dropped (connection closed, no answer).
        drop_calls: Arc<AtomicUsize>,
        stop: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl FakeApp {
        fn start(tag: &'static str, token: &str, sse: bool) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let drop_calls = Arc::new(AtomicUsize::new(0));
            let stop = Arc::new(AtomicBool::new(false));
            let (d, s, t) = (drop_calls.clone(), stop.clone(), token.to_owned());
            let thread = std::thread::spawn(move || {
                for stream in listener.incoming() {
                    if s.load(Ordering::SeqCst) {
                        break;
                    }
                    if let Ok(stream) = stream {
                        serve(stream, tag, &t, sse, &d);
                    }
                }
            });
            Self {
                port,
                token: token.to_owned(),
                drop_calls,
                stop,
                thread: Some(thread),
            }
        }

        /// Writes the app's connection file.
        fn write_connection(&self, file: &Path) {
            let info = json!({ "url": format!("http://127.0.0.1:{}/mcp", self.port),
                "port": self.port, "token": self.token, "command": "" });
            std::fs::write(file, info.to_string()).unwrap();
        }
    }

    impl Drop for FakeApp {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect(("127.0.0.1", self.port));
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    fn serve(stream: TcpStream, tag: &str, token: &str, sse: bool, drop_calls: &AtomicUsize) {
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut headers = Vec::new();
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                return;
            }
            let line = line.trim_end().to_owned();
            if line.is_empty() {
                break;
            }
            if let Some((k, v)) = line.split_once(':') {
                headers.push((k.trim().to_ascii_lowercase(), v.trim().to_owned()));
            }
        }
        let header = |k: &str| {
            headers
                .iter()
                .find(|(n, _)| n == k)
                .map(|(_, v)| v.as_str())
        };
        let len: usize = header("content-length").map_or(0, |v| v.parse().unwrap());
        let mut body = vec![0; len];
        reader.read_exact(&mut body).unwrap();
        let session = format!("session-{tag}");
        let mut out = stream;
        let mut respond = |code: &str, content_type: &str, extra: &str, body: &str| {
            let _ = write!(
                out,
                "HTTP/1.1 {code}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n\
                 Connection: close\r\n{extra}\r\n{body}",
                body.len()
            );
        };
        if header("authorization") != Some(format!("Bearer {token}").as_str()) {
            return respond("401 Unauthorized", "text/plain", "", "wrong token");
        }
        let msg: Json = serde_json::from_slice(&body).unwrap();
        let Some(id) = msg.get("id") else {
            return respond("202 Accepted", "text/plain", "", "");
        };
        let result = match msg["method"].as_str().unwrap() {
            "initialize" => {
                assert_eq!(msg["id"], INIT_ID);
                let r = json!({ "jsonrpc": "2.0", "id": id, "result": {
                    "protocolVersion": "2025-06-18", "capabilities": { "tools": {} },
                    "serverInfo": { "name": "quire", "version": "0" } } });
                let extra = format!("Mcp-Session-Id: {session}\r\n");
                return respond("200 OK", "application/json", &extra, &r.to_string());
            }
            "tools/call" => {
                if header("mcp-session-id") != Some(session.as_str()) {
                    return respond("404 Not Found", "text/plain", "", "no session");
                }
                if drop_calls.load(Ordering::SeqCst) > 0 {
                    drop_calls.fetch_sub(1, Ordering::SeqCst);
                    return;
                }
                let name = msg["params"]["name"].as_str().unwrap();
                json!({ "content": [{ "type": "text", "text": format!("{tag}:{name}") }],
                    "isError": name == "fails" })
            }
            m => panic!("unexpected method {m}"),
        };
        let reply = json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string();
        if sse {
            let progress = json!({ "jsonrpc": "2.0", "method": "notifications/progress",
                "params": { "progress": 1 } });
            let events =
                format!("event: message\ndata: {progress}\n\nevent: message\ndata: {reply}\n\n");
            respond("200 OK", "text/event-stream", "", &events);
        } else {
            respond("200 OK", "application/json", "", &reply);
        }
    }

    fn no_open() -> Box<dyn FnMut() -> Result<(), String>> {
        Box::new(|| panic!("must not open the app"))
    }

    /// Sends a tool call; returns the whole reply.
    fn call_raw(b: &mut Bridge, tool: &str) -> Json {
        let msg = json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": { "name": tool, "arguments": {} } });
        let r: Json = serde_json::from_str(&b.handle_line(&msg.to_string()).unwrap()).unwrap();
        assert_eq!(r["id"], 7);
        r
    }

    /// Sends a tool call; returns `isError` and the text.
    fn call(b: &mut Bridge, tool: &str) -> (bool, String) {
        let r = call_raw(b, tool);
        (
            r["result"]["isError"].as_bool().unwrap(),
            r["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .to_owned(),
        )
    }

    #[test]
    fn answers_initialize_and_tool_list_without_the_app() {
        let dir = tempfile::tempdir().unwrap();
        let mut b = Bridge::new(dir.path().join("mcp.json"), no_open());
        let init = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": "2025-06-18", "capabilities": {},
                "clientInfo": { "name": "test", "version": "1" } } });
        let r: Json = serde_json::from_str(&b.handle_line(&init.to_string()).unwrap()).unwrap();
        assert_eq!(r["id"], 1);
        assert_eq!(r["result"]["serverInfo"]["name"], "quire");
        assert!(r["result"]["capabilities"]["tools"].is_object(), "{r}");
        assert_eq!(r["result"]["protocolVersion"], "2025-06-18", "{r}");
        assert!(
            b.handle_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
                .is_none()
        );
        let r: Json = serde_json::from_str(
            &b.handle_line(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)
                .unwrap(),
        )
        .unwrap();
        let names: Vec<&str> = r["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        let expected: Vec<String> = quire_mcp::tool_list()
            .into_iter()
            .map(|t| t.name.into())
            .collect();
        assert_eq!(names, expected);
        assert!(r["result"]["tools"][0]["inputSchema"].is_object());
        let r = b
            .handle_line(r#"{"jsonrpc":"2.0","id":3,"method":"ping"}"#)
            .unwrap();
        assert!(r.contains("\"result\""), "{r}");
        let r = b
            .handle_line(r#"{"jsonrpc":"2.0","id":4,"method":"nope"}"#)
            .unwrap();
        assert!(r.contains("-32601"), "{r}");
    }

    #[test]
    fn forwards_tool_calls_with_json_and_sse_answers() {
        for sse in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join("mcp.json");
            let app = FakeApp::start("a", "token-a", sse);
            app.write_connection(&file);
            let mut b = Bridge::new(file, no_open());
            assert_eq!(call(&mut b, "status"), (false, "a:status".into()));
            assert_eq!(call(&mut b, "read_file"), (false, "a:read_file".into()));
            // Errors of the tool come back unchanged.
            let r = call_raw(&mut b, "fails");
            assert_eq!(
                r,
                json!({ "jsonrpc": "2.0", "id": 7, "result": {
                    "content": [{ "type": "text", "text": "a:fails" }], "isError": true } })
            );
        }
    }

    #[test]
    fn reconnects_after_a_restart_and_a_dropped_connection() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("mcp.json");
        let first = FakeApp::start("a", "token-a", false);
        first.write_connection(&file);
        let mut b = Bridge::new(file.clone(), no_open());
        assert_eq!(call(&mut b, "status"), (false, "a:status".into()));
        // The app restarts with another port and token.
        drop(first);
        let second = FakeApp::start("b", "token-b", true);
        second.write_connection(&file);
        assert_eq!(call(&mut b, "status"), (false, "b:status".into()));
        // A connection dropped mid-call fails only that call.
        second.drop_calls.store(1, Ordering::SeqCst);
        let (err, text) = call(&mut b, "compile");
        assert!(
            err && text.contains("Verbindung zu Quire ist abgebrochen"),
            "{text}"
        );
        assert_eq!(call(&mut b, "compile"), (false, "b:compile".into()));
    }

    #[test]
    fn opens_the_app_and_connects_when_it_appears() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("mcp.json");
        let started: Arc<parking_lot::Mutex<Option<FakeApp>>> = Default::default();
        let (s, f) = (started.clone(), file.clone());
        let mut b = Bridge::new(
            file,
            Box::new(move || {
                let s = s.clone();
                let f = f.clone();
                // The app comes up a little later.
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(150));
                    let app = FakeApp::start("new", "token-new", false);
                    app.write_connection(&f);
                    *s.lock() = Some(app);
                });
                Ok(())
            }),
        );
        b.timeout = Duration::from_secs(5);
        assert_eq!(call(&mut b, "status"), (false, "new:status".into()));
    }

    #[test]
    fn opening_the_app_times_out_with_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let opened = Arc::new(AtomicUsize::new(0));
        let o = opened.clone();
        let mut b = Bridge::new(
            dir.path().join("mcp.json"),
            Box::new(move || {
                o.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
        );
        b.timeout = Duration::from_millis(300);
        let (err, text) = call(&mut b, "status");
        assert!(err && text.contains("nicht bereit"), "{text}");
        assert_eq!(opened.load(Ordering::SeqCst), 1);
        // The next call tries again.
        assert!(call(&mut b, "status").0);
        assert_eq!(opened.load(Ordering::SeqCst), 2);
    }

    /// A host without a project: every tool reports that as an error.
    struct NoProject;

    impl quire_mcp::QuireHost for NoProject {
        fn status(&self) -> quire_mcp::HostResult<quire_mcp::Status> {
            Err("kein Projekt".into())
        }
        fn list_files(&self) -> quire_mcp::HostResult<Vec<quire_core::types::FileEntry>> {
            Ok(vec![])
        }
        fn read_file(&self, _: &str) -> quire_mcp::HostResult<String> {
            Err("kein Projekt".into())
        }
        fn diagnostics(&self) -> quire_mcp::HostResult<Vec<quire_core::types::Diagnostic>> {
            Ok(vec![])
        }
        fn compile(&self) -> quire_mcp::HostResult<quire_core::types::CompileOutcome> {
            Err("kein Projekt".into())
        }
        fn search(
            &self,
            _: &quire_core::types::SearchQuery,
        ) -> quire_mcp::HostResult<Vec<quire_core::types::SearchHit>> {
            Ok(vec![])
        }
        fn render_page(&self, _: u32, _: f32) -> quire_mcp::HostResult<Vec<u8>> {
            Err("kein Projekt".into())
        }
        fn edit(&self, _: quire_mcp::EditRequest) -> quire_mcp::HostResult<quire_mcp::EditOutcome> {
            Err("kein Projekt".into())
        }
        fn write_file(&self, _: &str, _: &str) -> quire_mcp::HostResult<()> {
            Err("kein Projekt".into())
        }
        fn reveal(&self, _: &str, _: u32, _: bool) -> quire_mcp::HostResult<()> {
            Err("kein Projekt".into())
        }
    }

    #[test]
    fn works_with_the_real_http_server() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("mcp.json");
        let server =
            tauri::async_runtime::block_on(quire_mcp::start(Arc::new(NoProject), file.clone()))
                .unwrap();
        let mut b = Bridge::new(file, no_open());
        let init = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": "2025-06-18", "capabilities": {},
                "clientInfo": { "name": "test", "version": "1" } } });
        b.handle_line(&init.to_string()).unwrap();
        assert_eq!(call(&mut b, "list_files"), (false, "Keine Dateien.".into()));
        assert_eq!(call(&mut b, "status"), (true, "kein Projekt".into()));
        drop(server);
    }

    #[test]
    fn sse_reader_skips_other_messages() {
        let id = json!(5);
        let stream = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"x\"}\n\n\
                      data: {\"jsonrpc\":\"2.0\",\"id\":5,\"result\":{}}\n";
        assert_eq!(
            read_sse(stream.as_bytes(), &id).as_deref(),
            Some("{\"jsonrpc\":\"2.0\",\"id\":5,\"result\":{}}")
        );
        assert_eq!(read_sse("data: {}\n\n".as_bytes(), &id), None);
    }
}
