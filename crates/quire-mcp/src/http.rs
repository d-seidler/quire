//! HTTP transport: MCP over Streamable HTTP on 127.0.0.1, protected by a bearer
//! token. Port and token are stored in a connection file (mode 0600) and reused,
//! so a client configured once keeps working across restarts.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::Request;
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::host::QuireHost;
use crate::server::QuireServer;

/// Port tried first; if it is taken, the system picks a free one.
pub const DEFAULT_PORT: u16 = 39391;

#[derive(Debug, thiserror::Error)]
pub enum McpError {
    #[error("MCP-Server: {0}")]
    Io(#[from] std::io::Error),
}

/// Contents of the connection file (also shown in Quire).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub url: String,
    pub port: u16,
    pub token: String,
    /// Ready-to-paste command for Claude Code.
    pub command: String,
}

impl Connection {
    fn new(port: u16, token: String) -> Self {
        let url = format!("http://127.0.0.1:{port}/mcp");
        let command = format!(
            "claude mcp add --scope user --transport http quire {url} --header \"Authorization: Bearer {token}\""
        );
        Self {
            url,
            port,
            token,
            command,
        }
    }
}

/// A running server; stops when dropped.
pub struct McpServer {
    pub connection: Connection,
    cancel: CancellationToken,
}

impl Drop for McpServer {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

fn new_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn read_previous(file: &Path) -> Option<Connection> {
    let text = std::fs::read_to_string(file).ok()?;
    let c: Connection = serde_json::from_str(&text).ok()?;
    (c.token.len() >= 32).then_some(c)
}

fn write_connection(file: &Path, c: &Connection) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = file.with_extension("json.tmp");
    std::fs::write(
        &tmp,
        serde_json::to_string_pretty(c).expect("serialisierbar"),
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&tmp, file)
}

/// Compares in constant time so the token cannot be guessed byte by byte.
fn token_matches(given: &[u8], expected: &[u8]) -> bool {
    given.len() == expected.len()
        && given
            .iter()
            .zip(expected)
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

async fn require_token(expected: Arc<String>, request: Request, next: Next) -> Response {
    let ok = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(|t| token_matches(t.as_bytes(), expected.as_bytes()));
    if ok {
        next.run(request).await
    } else {
        (
            StatusCode::UNAUTHORIZED,
            "Quire: fehlendes oder falsches Token",
        )
            .into_response()
    }
}

/// Starts the server on 127.0.0.1. Must be called inside a Tokio runtime.
pub async fn start(
    host: Arc<dyn QuireHost>,
    connection_file: PathBuf,
) -> Result<McpServer, McpError> {
    let previous = read_previous(&connection_file);
    let token = previous
        .as_ref()
        .map(|c| c.token.clone())
        .unwrap_or_else(new_token);
    let wanted = previous.as_ref().map(|c| c.port).unwrap_or(DEFAULT_PORT);

    let listener =
        match tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], wanted))).await {
            Ok(l) => l,
            Err(_) => tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await?,
        };
    let port = listener.local_addr()?.port();
    let connection = Connection::new(port, token.clone());
    write_connection(&connection_file, &connection)?;

    let cancel = CancellationToken::new();
    let config =
        StreamableHttpServerConfig::default().with_cancellation_token(cancel.child_token());
    let service = StreamableHttpService::new(
        move || Ok(QuireServer::new(host.clone())),
        Arc::new(LocalSessionManager::default()),
        config,
    );
    let expected = Arc::new(token);
    let app = axum::Router::new()
        .nest_service("/mcp", service)
        .layer(middleware::from_fn(move |req, next| {
            require_token(expected.clone(), req, next)
        }));

    let stop = cancel.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move { stop.cancelled_owned().await })
            .await;
    });
    Ok(McpServer { connection, cancel })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::*;
    use quire_core::types::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct Leer;
    impl QuireHost for Leer {
        fn status(&self) -> HostResult<Status> {
            Err("kein Projekt".into())
        }
        fn list_files(&self) -> HostResult<Vec<FileEntry>> {
            Ok(vec![])
        }
        fn read_file(&self, _: &str) -> HostResult<String> {
            Err("x".into())
        }
        fn diagnostics(&self) -> HostResult<Vec<Diagnostic>> {
            Ok(vec![])
        }
        fn compile(&self) -> HostResult<CompileOutcome> {
            Err("x".into())
        }
        fn search(&self, _: &SearchQuery) -> HostResult<Vec<SearchHit>> {
            Ok(vec![])
        }
        fn render_page(&self, _: u32, _: f32) -> HostResult<Vec<u8>> {
            Err("x".into())
        }
        fn edit(&self, _: EditRequest) -> HostResult<EditOutcome> {
            Err("x".into())
        }
        fn write_file(&self, _: &str, _: &str) -> HostResult<()> {
            Err("x".into())
        }
        fn reveal(&self, _: &str, _: u32, _: bool) -> HostResult<()> {
            Err("x".into())
        }
    }

    const INIT: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}"#;

    async fn post(port: u16, token: Option<&str>, host_header: &str) -> String {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let auth = token
            .map(|t| format!("Authorization: Bearer {t}\r\n"))
            .unwrap_or_default();
        let req = format!(
            "POST /mcp HTTP/1.1\r\nHost: {host_header}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n{auth}Content-Length: {}\r\nConnection: close\r\n\r\n{INIT}",
            INIT.len()
        );
        s.write_all(req.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        let _ =
            tokio::time::timeout(std::time::Duration::from_secs(5), s.read_to_end(&mut out)).await;
        String::from_utf8_lossy(&out).into_owned()
    }

    #[tokio::test]
    async fn token_is_required_and_reused() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("mcp.json");
        let server = start(Arc::new(Leer), file.clone()).await.unwrap();
        let c = server.connection.clone();
        let host = format!("127.0.0.1:{}", c.port);

        assert!(post(c.port, None, &host).await.starts_with("HTTP/1.1 401"));
        assert!(
            post(c.port, Some("falsch"), &host)
                .await
                .starts_with("HTTP/1.1 401")
        );
        let ok = post(c.port, Some(&c.token), &host).await;
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok}");
        assert!(
            ok.contains("Quire ist ein Typst-Editor"),
            "Anweisungen fehlen: {ok}"
        );
        // Fremder Host-Header (DNS-Rebinding) wird trotz Token abgelehnt.
        assert!(
            !post(c.port, Some(&c.token), "evil.example:80")
                .await
                .starts_with("HTTP/1.1 200")
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        drop(server);
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let again = start(Arc::new(Leer), file).await.unwrap();
        assert_eq!(again.connection.token, c.token);
        assert_eq!(again.connection.port, c.port);
    }

    #[test]
    fn constant_time_compare() {
        assert!(token_matches(b"abc", b"abc"));
        assert!(!token_matches(b"abd", b"abc"));
        assert!(!token_matches(b"ab", b"abc"));
    }
}
