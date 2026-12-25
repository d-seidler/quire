//! Tauri shell: wires the crates to the frontend.
//!
//! Commands and events here are the backend half of the contract in
//! `frontend/ui/src/api/backend.ts`. Keep names and argument names in sync.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{self, Sender};
use std::thread;
use std::time::Duration;

use parking_lot::Mutex;
use quire_core::types::{
    CompileOutcome, Completions, FileEntry, FilesChanged, JumpTarget, PdfPoint, Pos, ProjectInfo,
    ReplaceSummary, SearchHit, SearchQuery,
};
use quire_core::{Compiler, ProjectWorld};
use quire_project::ProjectWatcher;
use tauri::{AppHandle, Emitter, Manager, State};

/// Debounce between a buffer change and the compilation it triggers.
const COMPILE_DEBOUNCE: Duration = Duration::from_millis(120);

/// Event names (mirrored in `frontend/ui/src/api/backend.ts`).
const EVENT_COMPILED: &str = "compiled";
const EVENT_FILES_CHANGED: &str = "files-changed";

pub(crate) type CmdResult<T> = Result<T, String>;

mod local;
pub mod mcp_bridge;
mod mcp_host;
mod mcp_register;
mod share;

struct Session {
    root: PathBuf,
    compiler: Compiler,
    _watcher: Option<ProjectWatcher>,
    /// Outcome of the last compilation (for MCP status and diagnostics).
    last: Option<CompileOutcome>,
}

impl Session {
    /// Compiles and remembers the outcome.
    fn compile(&mut self) -> CompileOutcome {
        let outcome = self.compiler.compile();
        self.last = Some(outcome.clone());
        outcome
    }
}

pub(crate) struct AppState {
    session: Arc<Mutex<Option<Session>>>,
    compile_tx: Sender<()>,
    bridge: Arc<mcp_host::Bridge>,
    mcp: Mutex<Option<quire_mcp::McpServer>>,
    history: local::HistoryCell,
}

impl AppState {
    fn with_session<T>(&self, f: impl FnOnce(&mut Session) -> CmdResult<T>) -> CmdResult<T> {
        let mut guard = self.session.lock();
        let session = guard.as_mut().ok_or("kein Projekt geöffnet")?;
        f(session)
    }

    fn schedule_compile(&self) {
        let _ = self.compile_tx.send(());
    }
}

/// Background thread that coalesces compile requests and emits `compiled`.
fn spawn_compile_worker(app: AppHandle, session: Arc<Mutex<Option<Session>>>) -> Sender<()> {
    let (tx, rx) = mpsc::channel::<()>();
    thread::spawn(move || {
        while rx.recv().is_ok() {
            thread::sleep(COMPILE_DEBOUNCE);
            while rx.try_recv().is_ok() {}
            let outcome = session.lock().as_mut().map(|s| s.compile());
            if let Some(outcome) = outcome {
                let _ = app.emit(EVENT_COMPILED, outcome);
            }
        }
    });
    tx
}

/// Resolves a project-relative path and makes sure it stays inside `root`.
pub(crate) fn resolve(root: &Path, rel: &str) -> CmdResult<PathBuf> {
    // Jeder Teil muss ein gewöhnlicher Name bleiben. `is_absolute` allein genügt nicht: unter
    // Windows ist `/etc` nicht absolut (nur „wurzelbezogen“), `C:x` hat ein Laufwerkspräfix und
    // `\` trennt ebenfalls; `root.join` würde in allen drei Fällen den Projektordner verlassen.
    let erlaubt = |teil: &str| {
        let mut c = Path::new(teil).components();
        match (c.next(), c.next()) {
            (None, _) | (Some(Component::CurDir), None) => true,
            (Some(Component::Normal(name)), None) => name == teil,
            _ => false,
        }
    };
    if rel.is_empty() || rel.starts_with('/') || !rel.split('/').all(erlaubt) {
        return Err(format!("ungültiger Pfad: {rel}"));
    }
    Ok(root.join(rel))
}

/// Default main file: `main.typ`, else the first `.typ` file in the root.
fn default_main(root: &Path) -> CmdResult<String> {
    if root.join("main.typ").is_file() {
        return Ok("main.typ".into());
    }
    let mut typ: Vec<String> = std::fs::read_dir(root)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.ends_with(".typ"))
        .collect();
    typ.sort();
    typ.into_iter()
        .next()
        .ok_or_else(|| "keine .typ-Datei im Projektordner".into())
}

/// Opens `root` as the current session (compiler and watcher).
fn open_session(
    app: &AppHandle,
    state: &State<'_, AppState>,
    root: PathBuf,
    main: Option<String>,
) -> CmdResult<ProjectInfo> {
    let main = match main {
        Some(m) => m,
        None => default_main(&root)?,
    };
    let world = ProjectWorld::new(&root, &main).map_err(|e| e.to_string())?;
    let files = quire_project::list_files(&root).map_err(|e| e.to_string())?;

    let watch_state = state.compile_tx.clone();
    let watch_app = app.clone();
    let watch_history = state.history.clone();
    let watcher = ProjectWatcher::new(&root, move |changed: FilesChanged| {
        local::mark_changed(&watch_history, &changed.paths);
        let _ = watch_app.emit(EVENT_FILES_CHANGED, changed);
        let _ = watch_state.send(());
    })
    .ok();

    *state.session.lock() = Some(Session {
        root: root.clone(),
        compiler: Compiler::new(world),
        _watcher: watcher,
        last: None,
    });
    state.schedule_compile();
    Ok(ProjectInfo {
        root: root.to_string_lossy().into_owned(),
        main,
        files,
    })
}

#[tauri::command]
fn open_project(
    app: AppHandle,
    state: State<'_, AppState>,
    root: String,
    main: Option<String>,
) -> CmdResult<ProjectInfo> {
    let root = PathBuf::from(root)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let info = open_session(&app, &state, root.clone(), main)?;
    *state.history.lock() = local::open(&root, share::load_user(&app).name);
    Ok(info)
}

/// Diagnosis log of the frontend (debug builds only): appends to /tmp/quire-scroll.log.
#[tauri::command]
fn debug_log(text: String) {
    if cfg!(debug_assertions) {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open("/tmp/quire-scroll.log")
        {
            let _ = f.write_all(text.as_bytes());
        }
    }
}

/// Project folder given on the command line (`quire <ordner>`), if any.
#[tauri::command]
fn startup_project() -> Option<String> {
    std::env::args()
        .skip(1)
        .find(|a| !a.starts_with('-') && Path::new(a).is_dir())
}

#[tauri::command]
fn set_main_file(state: State<'_, AppState>, path: String) -> CmdResult<CompileOutcome> {
    state.with_session(|s| {
        s.compiler
            .world_mut()
            .set_main(&path)
            .map_err(|e| e.to_string())?;
        Ok(s.compile())
    })
}

#[tauri::command]
fn list_files(state: State<'_, AppState>) -> CmdResult<Vec<FileEntry>> {
    state.with_session(|s| quire_project::list_files(&s.root).map_err(|e| e.to_string()))
}

#[tauri::command]
fn read_file(state: State<'_, AppState>, path: String) -> CmdResult<String> {
    state.with_session(|s| {
        std::fs::read_to_string(resolve(&s.root, &path)?).map_err(|e| format!("{path}: {e}"))
    })
}

/// Checks the target and writes the PDF atomically (temp file, then rename).
fn pdf_schreiben(target: &Path, bytes: &[u8]) -> CmdResult<()> {
    let ist_pdf = target
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
    if !target.is_absolute() || !ist_pdf {
        return Err("Bitte einen Dateinamen mit der Endung .pdf wählen.".into());
    }
    let tmp = target.with_extension("pdf.quire-tmp");
    std::fs::write(&tmp, bytes).map_err(|e| format!("{}: {e}", target.display()))?;
    std::fs::rename(&tmp, target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{}: {e}", target.display())
    })
}

/// Writes the last good PDF to `target` (an absolute path the user chose in
/// the save dialog). Returns the number of pages written.
#[tauri::command]
fn export_pdf(state: State<'_, AppState>, target: String) -> CmdResult<u32> {
    let (bytes, pages) = state.with_session(|s| {
        let pdf = s
            .compiler
            .pdf()
            .ok_or("Es gibt noch kein PDF (Kompilierung abwarten).")?;
        Ok((
            pdf.clone(),
            s.compiler.document().map_or(0, |d| d.pages().len() as u32),
        ))
    })?;
    pdf_schreiben(Path::new(&target), bytes.as_slice())?;
    Ok(pages)
}

/// Largest file `read_binary` hands to the frontend (previews).
const MAX_BINARY: u64 = 200 * 1024 * 1024;

/// Raw bytes of a project file (image/PDF previews, thumbnails).
#[tauri::command]
fn read_binary(state: State<'_, AppState>, path: String) -> CmdResult<tauri::ipc::Response> {
    state.with_session(|s| {
        let full = resolve(&s.root, &path)?;
        let size = std::fs::metadata(&full)
            .map_err(|e| format!("{path}: {e}"))?
            .len();
        if size > MAX_BINARY {
            return Err(format!(
                "{path}: zu groß für die Vorschau ({} MB)",
                size / 1024 / 1024
            ));
        }
        let bytes = std::fs::read(&full).map_err(|e| format!("{path}: {e}"))?;
        Ok(tauri::ipc::Response::new(bytes))
    })
}

#[tauri::command]
fn write_file(state: State<'_, AppState>, path: String, text: String) -> CmdResult<()> {
    state.with_session(|s| {
        let full = resolve(&s.root, &path)?;
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&full, text).map_err(|e| format!("{path}: {e}"))?;
        s.compiler
            .world_mut()
            .clear_buffer(&path)
            .map_err(|e| e.to_string())
    })?;
    state.schedule_compile();
    Ok(())
}

#[tauri::command]
fn update_buffer(state: State<'_, AppState>, path: String, text: String) -> CmdResult<()> {
    state.with_session(|s| {
        resolve(&s.root, &path)?;
        s.compiler
            .world_mut()
            .set_buffer(&path, text)
            .map_err(|e| e.to_string())
    })?;
    state.schedule_compile();
    Ok(())
}

#[tauri::command]
fn clear_buffer(state: State<'_, AppState>, path: String) -> CmdResult<()> {
    state.with_session(|s| {
        resolve(&s.root, &path)?;
        s.compiler
            .world_mut()
            .clear_buffer(&path)
            .map_err(|e| e.to_string())
    })?;
    state.schedule_compile();
    Ok(())
}

#[tauri::command]
fn compile(state: State<'_, AppState>) -> CmdResult<CompileOutcome> {
    state.with_session(|s| Ok(s.compile()))
}

/// Raw PDF bytes of the last good compilation (empty if there is none).
#[tauri::command]
fn pdf(state: State<'_, AppState>) -> CmdResult<tauri::ipc::Response> {
    state.with_session(|s| {
        let bytes = s
            .compiler
            .pdf()
            .map(|p| p.as_ref().clone())
            .unwrap_or_default();
        Ok(tauri::ipc::Response::new(bytes))
    })
}

#[tauri::command]
fn jump_from_cursor(
    state: State<'_, AppState>,
    path: String,
    pos: Pos,
) -> CmdResult<Vec<PdfPoint>> {
    state.with_session(|s| {
        let Some(doc) = s.compiler.document() else {
            return Ok(Vec::new());
        };
        quire_sync::jump_from_cursor(s.compiler.world(), doc, &path, pos).map_err(|e| e.to_string())
    })
}

#[tauri::command]
fn jump_from_click(state: State<'_, AppState>, point: PdfPoint) -> CmdResult<Option<JumpTarget>> {
    state.with_session(|s| {
        let Some(doc) = s.compiler.document() else {
            return Ok(None);
        };
        Ok(quire_sync::jump_from_click(s.compiler.world(), doc, point))
    })
}

#[tauri::command]
fn autocomplete(
    state: State<'_, AppState>,
    path: String,
    pos: Pos,
    explicit: bool,
) -> CmdResult<Option<Completions>> {
    state.with_session(|s| {
        let doc = s.compiler.document().map(|d| d.as_ref());
        quire_ide::autocomplete(s.compiler.world(), doc, &path, pos, explicit)
            .map_err(|e| e.to_string())
    })
}

#[tauri::command]
fn search(state: State<'_, AppState>, query: SearchQuery) -> CmdResult<Vec<SearchHit>> {
    let root = state.with_session(|s| Ok(s.root.clone()))?;
    quire_project::search(&root, &query).map_err(|e| e.to_string())
}

#[tauri::command]
fn replace_all(
    state: State<'_, AppState>,
    query: SearchQuery,
    replacement: String,
    paths: Option<Vec<String>>,
) -> CmdResult<ReplaceSummary> {
    let root = state.with_session(|s| Ok(s.root.clone()))?;
    let summary = quire_project::replace_all(&root, &query, &replacement, paths.as_deref())
        .map_err(|e| e.to_string())?;
    state.schedule_compile();
    Ok(summary)
}

/// Runs a file operation and recompiles; buffers below `stale` are dropped.
fn file_op(
    state: &State<'_, AppState>,
    stale: Option<&str>,
    op: impl FnOnce(&Path) -> quire_project::ProjectResult<()>,
) -> CmdResult<()> {
    state.with_session(|s| {
        op(&s.root).map_err(|e| e.to_string())?;
        if let Some(path) = stale {
            s.compiler.world_mut().clear_buffers_under(path);
        }
        Ok(())
    })?;
    state.schedule_compile();
    Ok(())
}

#[tauri::command]
fn create_file(state: State<'_, AppState>, path: String) -> CmdResult<()> {
    file_op(&state, None, |root| quire_project::create_file(root, &path))
}

#[tauri::command]
fn create_dir(state: State<'_, AppState>, path: String) -> CmdResult<()> {
    file_op(&state, None, |root| quire_project::create_dir(root, &path))
}

#[tauri::command]
fn rename_path(state: State<'_, AppState>, from: String, to: String) -> CmdResult<()> {
    file_op(&state, Some(&from), |root| {
        quire_project::rename_path(root, &from, &to)
    })
}

#[tauri::command]
fn trash_path(state: State<'_, AppState>, path: String) -> CmdResult<()> {
    file_op(&state, Some(&path), |root| {
        quire_project::trash_path(root, &path)
    })
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let session = Arc::new(Mutex::new(None));
            let compile_tx = spawn_compile_worker(app.handle().clone(), session.clone());
            let bridge = Arc::new(mcp_host::Bridge::default());
            let history: local::HistoryCell = Default::default();
            app.manage(AppState {
                session,
                compile_tx,
                bridge: bridge.clone(),
                mcp: Mutex::new(None),
                history: history.clone(),
            });
            local::spawn_snapshot_worker(history);
            mcp_host::start(app.handle(), bridge);
            // Register `quire --mcp-attach` with Claude Code and Claude Desktop.
            if let Ok(dir) = app.path().app_config_dir() {
                thread::spawn(move || mcp_register::sync_on_start(&dir.join("settings.json")));
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_project,
            debug_log,
            startup_project,
            set_main_file,
            list_files,
            read_file,
            read_binary,
            export_pdf,
            write_file,
            update_buffer,
            clear_buffer,
            compile,
            pdf,
            jump_from_cursor,
            jump_from_click,
            autocomplete,
            search,
            replace_all,
            create_file,
            mcp_host::update_editor_state,
            mcp_host::host_reply,
            mcp_host::mcp_connection,
            create_dir,
            rename_path,
            trash_path,
            share::local_user,
            share::set_user,
            mcp_host::set_mcp_target,
            local::history_list,
            local::history_version,
            local::history_diff,
            local::history_file,
            local::history_snapshot,
            local::history_label,
            local::history_unlabel,
            local::history_note,
            local::history_restore,
            local::doc_state_read,
            local::doc_state_write,
            local::review_summary,
        ])
        .run(tauri::generate_context!())
        .expect("Tauri-App konnte nicht gestartet werden");
}

#[cfg(test)]
mod tests {
    use super::resolve;
    use std::path::Path;

    #[test]
    fn resolve_rejects_escapes() {
        let root = Path::new("/p");
        assert!(resolve(root, "a/b.typ").is_ok());
        assert!(resolve(root, "../x").is_err());
        assert!(resolve(root, "a/../../x").is_err());
        assert!(resolve(root, "/etc/passwd").is_err());
        assert!(resolve(root, "").is_err());
        #[cfg(windows)]
        for bad in ["C:x", "C:/x", "a\\..\\..\\x", "\\\\server\\share\\x"] {
            assert!(
                resolve(root, bad).is_err(),
                "{bad:?} sollte abgelehnt werden"
            );
        }
    }

    #[test]
    fn pdf_export_checks_target_and_writes_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let ziel = dir.path().join("Bericht.PDF");
        super::pdf_schreiben(&ziel, b"%PDF-1.7 test").unwrap();
        assert_eq!(std::fs::read(&ziel).unwrap(), b"%PDF-1.7 test");
        assert_eq!(
            std::fs::read_dir(dir.path()).unwrap().count(),
            1,
            "keine Temp-Datei übrig"
        );
        assert!(super::pdf_schreiben(&dir.path().join("x.txt"), b"x").is_err());
        assert!(super::pdf_schreiben(Path::new("relativ.pdf"), b"x").is_err());
        assert!(super::pdf_schreiben(&dir.path().join("fehlt/x.pdf"), b"x").is_err());
    }
}
