//! Quire's side of the MCP server: implements `QuireHost` on top of the open
//! session and forwards edits to the editor in the frontend (event
//! `host-request`, answered with the command `host_reply`).

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use parking_lot::Mutex;
use quire_core::types::{CompileOutcome, Diagnostic, FileEntry, SearchHit, SearchQuery};
use quire_mcp::{EditOutcome, EditRequest, EditorState, HostResult, QuireHost, Status};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{AppState, EVENT_COMPILED, Session, resolve};

/// Event name of requests to the editor (mirrored in `frontend/ui/src/api/backend.ts`).
pub const EVENT_HOST_REQUEST: &str = "host-request";

/// How long an MCP client waits for the editor (it may show a dialog).
const REPLY_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TargetKind {
    #[default]
    None,
    Local,
    Server,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Target {
    kind: TargetKind,
    generation: u64,
}

impl Target {
    fn require_open(self) -> HostResult<Self> {
        if self.kind == TargetKind::None {
            Err("In Quire ist kein Projekt geöffnet.".into())
        } else {
            Ok(self)
        }
    }
}

fn check_server_path(path: &str) -> HostResult<()> {
    // Match quire-server's storage::check_path.
    if path.len() > 512
        || path.contains(['\\', '\0', ':'])
        || path.split('/').any(|part| matches!(part, "" | "." | ".."))
        || path.split('/').next() == Some(".quire")
    {
        Err(format!("ungültiger Pfad: {path}"))
    } else {
        Ok(())
    }
}

#[derive(Clone, Serialize)]
struct HostEvent {
    generation: u64,
    #[serde(flatten)]
    request: HostRequest,
}

/// Request to the desktop editor.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum HostRequest {
    Status {
        id: u64,
        editor: EditorState,
    },
    ListFiles {
        id: u64,
    },
    ReadFile {
        id: u64,
        path: String,
    },
    Diagnostics {
        id: u64,
    },
    Compile {
        id: u64,
    },
    Search {
        id: u64,
        query: SearchQuery,
    },
    RenderPage {
        id: u64,
        page: u32,
        ppi: f32,
    },
    #[serde(rename_all = "camelCase")]
    Edit {
        id: u64,
        path: String,
        old_string: String,
        new_string: String,
        replace_all: bool,
    },
    #[serde(rename_all = "camelCase")]
    Write {
        id: u64,
        path: String,
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    Reveal {
        id: u64,
        path: String,
        line: u32,
        show_pdf: bool,
    },
    #[serde(rename_all = "camelCase")]
    Review {
        id: u64,
        path: String,
    },
    #[serde(rename_all = "camelCase")]
    Comment {
        id: u64,
        path: String,
        quote: String,
        text: String,
        reply_to: Option<String>,
    },
}

/// Answer from the editor (`HostReply` in types.ts).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostReply {
    ok: bool,
    replacements: Option<u32>,
    error: Option<String>,
    /// Result data of review/comment requests.
    #[serde(default)]
    data: Option<serde_json::Value>,
}

/// Shared between the commands and the MCP host: editor state and open requests.
#[derive(Default)]
pub struct Bridge {
    editor: Mutex<EditorState>,
    target: Mutex<Target>,
    pending: Mutex<HashMap<u64, Sender<HostReply>>>,
    next_id: AtomicU64,
}

impl Bridge {
    fn set_target(&self, target: Target) {
        let mut current = self.target.lock();
        if target.generation > current.generation {
            *current = target;
            *self.editor.lock() = EditorState::default();
            self.pending.lock().clear();
        }
    }

    /// Sends a request to the editor and waits for its answer.
    fn ask(
        &self,
        app: &AppHandle,
        target: Target,
        make: impl FnOnce(u64) -> HostRequest,
    ) -> HostResult<HostReply> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::channel();
        let current = self.target.lock();
        if *current != target {
            return Err("Das Projekt wurde gewechselt.".into());
        }
        self.pending.lock().insert(id, tx);
        if let Err(e) = app.emit(
            EVENT_HOST_REQUEST,
            HostEvent {
                generation: target.generation,
                request: make(id),
            },
        ) {
            self.pending.lock().remove(&id);
            return Err(format!("Quire-Fenster nicht erreichbar: {e}"));
        }
        drop(current);
        let reply = rx.recv_timeout(REPLY_TIMEOUT);
        self.pending.lock().remove(&id);
        if *self.target.lock() != target {
            return Err("Das Projekt wurde gewechselt.".into());
        }
        let reply = reply
            .map_err(|_| "Quire hat nicht rechtzeitig geantwortet (Fenster offen?)".to_string())?;
        if reply.ok {
            Ok(reply)
        } else {
            Err(reply.error.unwrap_or_else(|| "unbekannter Fehler".into()))
        }
    }
}

pub struct TauriHost {
    pub app: AppHandle,
    pub bridge: Arc<Bridge>,
}

impl TauriHost {
    fn target(&self) -> HostResult<Target> {
        self.bridge.target.lock().require_open()
    }

    fn check_path(&self, target: Target, path: &str) -> HostResult<()> {
        if target.kind == TargetKind::Server {
            check_server_path(path)
        } else {
            self.with_session(target, |s| resolve(&s.root, path).map(|_| ()))
        }
    }

    fn ask_data<T: DeserializeOwned>(
        &self,
        target: Target,
        make: impl FnOnce(u64) -> HostRequest,
    ) -> HostResult<T> {
        let reply = self.bridge.ask(&self.app, target, make)?;
        serde_json::from_value(reply.data.ok_or("Quire hat keine Daten zurückgegeben.")?)
            .map_err(|e| format!("Ungültige Quire-Antwort: {e}"))
    }

    fn with_session<T>(
        &self,
        target: Target,
        f: impl FnOnce(&mut Session) -> HostResult<T>,
    ) -> HostResult<T> {
        let state = self.app.state::<AppState>();
        let mut guard = state.session.lock();
        if *self.bridge.target.lock() != target {
            return Err("Das Projekt wurde gewechselt.".into());
        }
        let session = guard
            .as_mut()
            .ok_or("In Quire ist kein Projekt geöffnet.")?;
        f(session)
    }
}

impl QuireHost for TauriHost {
    fn status(&self) -> HostResult<Status> {
        let target = self.target()?;
        let editor = self.bridge.editor.lock().clone();
        if target.kind == TargetKind::Server {
            return self.ask_data(target, |id| HostRequest::Status { id, editor });
        }
        self.with_session(target, |s| {
            let last = s.last.as_ref();
            let count = |sev| {
                last.map_or(0, |o| {
                    o.diagnostics.iter().filter(|d| d.severity == sev).count() as u32
                })
            };
            Ok(Status {
                root: s.root.to_string_lossy().into_owned(),
                main: s.compiler.world().main_path(),
                editor,
                page_count: s.compiler.document().map_or(0, |d| d.pages().len() as u32),
                compile_ok: last.is_some_and(|o| o.ok),
                errors: count(quire_core::types::Severity::Error),
                warnings: count(quire_core::types::Severity::Warning),
            })
        })
    }

    fn list_files(&self) -> HostResult<Vec<FileEntry>> {
        let target = self.target()?;
        if target.kind == TargetKind::Server {
            return self.ask_data(target, |id| HostRequest::ListFiles { id });
        }
        let root = self.with_session(target, |s| Ok(s.root.clone()))?;
        quire_project::list_files(&root).map_err(|e| e.to_string())
    }

    fn read_file(&self, path: &str) -> HostResult<String> {
        let target = self.target()?;
        if target.kind == TargetKind::Server {
            self.check_path(target, path)?;
            return self.ask_data(target, |id| HostRequest::ReadFile {
                id,
                path: path.into(),
            });
        }
        self.with_session(target, |s| {
            if let Some(text) = s.compiler.world().buffer(path) {
                return Ok(text);
            }
            std::fs::read_to_string(resolve(&s.root, path)?).map_err(|e| format!("{path}: {e}"))
        })
    }

    fn diagnostics(&self) -> HostResult<Vec<Diagnostic>> {
        let target = self.target()?;
        if target.kind == TargetKind::Server {
            return self.ask_data(target, |id| HostRequest::Diagnostics { id });
        }
        self.with_session(target, |s| {
            Ok(s.last
                .as_ref()
                .map(|o| o.diagnostics.clone())
                .unwrap_or_default())
        })
    }

    fn compile(&self) -> HostResult<CompileOutcome> {
        let target = self.target()?;
        if target.kind == TargetKind::Server {
            return self.ask_data(target, |id| HostRequest::Compile { id });
        }
        let outcome = self.with_session(target, |s| Ok(s.compile()))?;
        let _ = self.app.emit(EVENT_COMPILED, outcome.clone());
        Ok(outcome)
    }

    fn search(&self, query: &SearchQuery) -> HostResult<Vec<SearchHit>> {
        let target = self.target()?;
        if target.kind == TargetKind::Server {
            return self.ask_data(target, |id| HostRequest::Search {
                id,
                query: query.clone(),
            });
        }
        let root = self.with_session(target, |s| Ok(s.root.clone()))?;
        quire_project::search(&root, query).map_err(|e| e.to_string())
    }

    fn render_page(&self, page: u32, ppi: f32) -> HostResult<Vec<u8>> {
        let target = self.target()?;
        if target.kind == TargetKind::Server {
            let encoded: String =
                self.ask_data(target, |id| HostRequest::RenderPage { id, page, ppi })?;
            return STANDARD.decode(encoded).map_err(|e| e.to_string());
        }
        self.with_session(target, |s| {
            s.compiler
                .render_page_png(page as usize, ppi)
                .map_err(|e| e.to_string())
        })
    }

    fn edit(&self, request: EditRequest) -> HostResult<EditOutcome> {
        let target = self.target()?;
        self.check_path(target, &request.path)?;
        let reply = self.bridge.ask(&self.app, target, |id| HostRequest::Edit {
            id,
            path: request.path,
            old_string: request.old_string,
            new_string: request.new_string,
            replace_all: request.replace_all,
        })?;
        Ok(EditOutcome {
            replacements: reply.replacements.unwrap_or(0),
        })
    }

    fn write_file(&self, path: &str, text: &str) -> HostResult<()> {
        let target = self.target()?;
        self.check_path(target, path)?;
        self.bridge
            .ask(&self.app, target, |id| HostRequest::Write {
                id,
                path: path.into(),
                text: text.into(),
            })
            .map(|_| ())
    }

    fn review(&self, path: &str) -> HostResult<serde_json::Value> {
        let target = self.target()?;
        self.check_path(target, path)?;
        let reply = self
            .bridge
            .ask(&self.app, target, |id| HostRequest::Review {
                id,
                path: path.into(),
            })?;
        Ok(reply.data.unwrap_or(serde_json::Value::Array(Vec::new())))
    }

    fn comment(&self, request: quire_mcp::CommentRequest) -> HostResult<String> {
        let target = self.target()?;
        self.check_path(target, &request.path)?;
        let reply = self
            .bridge
            .ask(&self.app, target, |id| HostRequest::Comment {
                id,
                path: request.path,
                quote: request.quote,
                text: request.text,
                reply_to: request.reply_to,
            })?;
        Ok(reply
            .data
            .and_then(|d| d.as_str().map(String::from))
            .unwrap_or_default())
    }

    fn reveal(&self, path: &str, line: u32, show_pdf: bool) -> HostResult<()> {
        let target = self.target()?;
        self.check_path(target, path)?;
        self.bridge
            .ask(&self.app, target, |id| HostRequest::Reveal {
                id,
                path: path.into(),
                line,
                show_pdf,
            })
            .map(|_| ())
    }
}

/// Starts the MCP server in the background; the connection file lives in the
/// app's config directory.
pub fn start(app: &AppHandle, bridge: Arc<Bridge>) {
    let Ok(dir) = app.path().app_config_dir() else {
        return;
    };
    let host = Arc::new(TauriHost {
        app: app.clone(),
        bridge,
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        match quire_mcp::start(host, dir.join("mcp.json")).await {
            Ok(server) => *app.state::<AppState>().mcp.lock() = Some(server),
            Err(e) => eprintln!("MCP-Server nicht gestartet: {e}"),
        }
    });
}

#[tauri::command]
pub fn set_mcp_target(
    state: State<'_, AppState>,
    kind: TargetKind,
    generation: Option<u64>,
) -> u64 {
    let generation = generation.unwrap_or_else(|| state.bridge.target.lock().generation + 1);
    state.bridge.set_target(Target { kind, generation });
    generation
}

#[tauri::command]
pub fn update_editor_state(
    state: State<'_, AppState>,
    editor: EditorState,
    generation: Option<u64>,
) {
    let target = state.bridge.target.lock();
    if generation.is_none_or(|generation| generation == target.generation) {
        *state.bridge.editor.lock() = editor;
    }
}

#[tauri::command]
pub fn host_reply(state: State<'_, AppState>, id: u64, reply: HostReply) {
    if let Some(tx) = state.bridge.pending.lock().remove(&id) {
        let _ = tx.send(reply);
    }
}

#[tauri::command]
pub fn mcp_connection(state: State<'_, AppState>) -> Option<quire_mcp::Connection> {
    state.mcp.lock().as_ref().map(|s| s.connection.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_switch_clears_editor_and_pending_requests() {
        let bridge = Bridge::default();
        assert!(bridge.target.lock().require_open().is_err());
        for (generation, kind) in [
            (1, TargetKind::Local),
            (2, TargetKind::Server),
            (3, TargetKind::None),
        ] {
            bridge.editor.lock().path = Some("old.typ".into());
            let (tx, rx) = mpsc::channel();
            bridge.pending.lock().insert(generation, tx);
            bridge.set_target(Target { kind, generation });
            assert_eq!(bridge.target.lock().kind, kind);
            assert_eq!(*bridge.editor.lock(), EditorState::default());
            assert!(rx.try_recv().is_err());
        }
        bridge.set_target(Target {
            kind: TargetKind::Server,
            generation: 2,
        });
        assert!(bridge.target.lock().require_open().is_err());
    }

    #[test]
    fn server_paths_match_storage_rules() {
        for path in [
            "main.typ",
            "chapters/Überblick.typ",
            "nested/.quire/main.typ",
        ] {
            assert!(check_server_path(path).is_ok(), "{path:?}");
        }
        for path in [
            "",
            "/main.typ",
            "..",
            "a/../b",
            "a/./b",
            "a//b",
            "a/",
            "C:x",
            "a\\b",
            "a\0b",
            ".quire",
            ".quire/a",
            &"ä".repeat(257),
        ] {
            assert!(check_server_path(path).is_err(), "{path:?}");
        }
    }
}
