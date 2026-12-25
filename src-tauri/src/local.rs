//! Local mode without a server: review data of documents (Yjs state next to
//! the project, same place the cloud server uses) and the project history.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use quire_history::{FileDiff, History, Version};
use tauri::State;

use crate::{AppState, CmdResult, resolve};

/// Idle time after changes before an automatic snapshot (like the server).
const SNAPSHOT_IDLE: Duration = Duration::from_secs(120);

pub struct LocalHistory {
    root: PathBuf,
    history: History,
    /// Display name of the user (author of automatic snapshots).
    me: String,
    last_change: Option<Instant>,
    notes: Vec<(String, String)>,
}

pub type HistoryCell = Arc<Mutex<Option<LocalHistory>>>;

/// Opens the history of a local project (None if git is missing).
pub fn open(root: &Path, me: String) -> Option<LocalHistory> {
    match History::open(root, &root.join(".quire").join("history.git")) {
        Ok(history) => Some(LocalHistory {
            root: root.to_path_buf(),
            history,
            me,
            last_change: None,
            notes: Vec::new(),
        }),
        Err(e) => {
            eprintln!("Verlauf nicht verfügbar: {e}");
            None
        }
    }
}

/// Files changed (watcher): an automatic snapshot follows after the idle time.
pub fn mark_changed(cell: &HistoryCell, paths: &[String]) {
    if paths.iter().all(|p| p.starts_with(".quire/")) {
        return;
    }
    if let Some(h) = cell.lock().as_mut() {
        h.last_change = Some(Instant::now());
    }
}

fn take_snapshot(h: &mut LocalHistory, message: &str) -> Result<Option<Version>, String> {
    let mut authors = vec![h.me.clone()];
    let mut lines: Vec<String> = Vec::new();
    for (author, text) in h.notes.drain(..) {
        if !authors.contains(&author) {
            authors.push(author);
        }
        lines.push(text);
    }
    let message = match (message.trim(), lines.is_empty()) {
        ("", true) => String::new(),
        ("", false) => lines.join("\n"),
        (m, true) => m.to_string(),
        (m, false) => format!("{m}\n{}", lines.join("\n")),
    };
    h.last_change = None;
    h.history
        .snapshot(&message, &authors)
        .map_err(|e| e.to_string())
}

/// Background loop: automatic snapshots after the idle time.
pub fn spawn_snapshot_worker(cell: HistoryCell) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_secs(5));
            let mut guard = cell.lock();
            if let Some(h) = guard.as_mut()
                && h.last_change.is_some_and(|t| t.elapsed() >= SNAPSHOT_IDLE)
                && let Err(e) = take_snapshot(h, "")
            {
                eprintln!("Automatische Sicherung: {e}");
            }
        }
    });
}

fn with_history<T>(
    state: &State<'_, AppState>,
    f: impl FnOnce(&mut LocalHistory) -> Result<T, String>,
) -> CmdResult<T> {
    let mut guard = state.history.lock();
    let h = guard
        .as_mut()
        .ok_or("Kein Verlauf (git nicht gefunden oder kein lokales Projekt)")?;
    f(h)
}

fn err(e: quire_history::HistoryError) -> String {
    e.to_string()
}

#[tauri::command]
pub fn history_list(
    state: State<'_, AppState>,
    limit: usize,
    before: Option<String>,
) -> CmdResult<Vec<Version>> {
    with_history(&state, |h| {
        h.history.list(limit, before.as_deref()).map_err(err)
    })
}

#[tauri::command]
pub fn history_version(state: State<'_, AppState>, rev: String) -> CmdResult<Version> {
    with_history(&state, |h| h.history.version(&rev).map_err(err))
}

#[tauri::command]
pub fn history_diff(
    state: State<'_, AppState>,
    from: String,
    to: Option<String>,
    path: Option<String>,
) -> CmdResult<Vec<FileDiff>> {
    with_history(&state, |h| {
        h.history
            .diff(&from, to.as_deref(), path.as_deref())
            .map_err(err)
    })
}

/// Raw bytes of a file at `rev`; an empty response if it did not exist.
#[tauri::command]
pub fn history_file(
    state: State<'_, AppState>,
    rev: String,
    path: String,
) -> CmdResult<tauri::ipc::Response> {
    with_history(&state, |h| {
        let bytes = h.history.file_at(&rev, &path).map_err(err)?;
        Ok(tauri::ipc::Response::new(bytes.unwrap_or_default()))
    })
}

#[tauri::command]
pub fn history_snapshot(state: State<'_, AppState>, message: String) -> CmdResult<Option<Version>> {
    with_history(&state, |h| take_snapshot(h, &message))
}

#[tauri::command]
pub fn history_label(state: State<'_, AppState>, rev: String, name: String) -> CmdResult<()> {
    with_history(&state, |h| h.history.label(&rev, &name).map_err(err))
}

#[tauri::command]
pub fn history_unlabel(state: State<'_, AppState>, rev: String, name: String) -> CmdResult<()> {
    with_history(&state, |h| h.history.remove_label(&rev, &name).map_err(err))
}

#[tauri::command]
pub fn history_note(state: State<'_, AppState>, author: String, text: String) -> CmdResult<()> {
    with_history(&state, |h| {
        h.notes.push((author, text));
        h.last_change.get_or_insert_with(Instant::now);
        Ok(())
    })
}

/// Snapshot of the current state, then the file's content at `rev` back on disk
/// (open editors follow through the watcher).
#[tauri::command]
pub fn history_restore(
    state: State<'_, AppState>,
    rev: String,
    path: String,
) -> CmdResult<Option<Version>> {
    with_history(&state, |h| {
        let safety = take_snapshot(h, &format!("Vor dem Wiederherstellen von {path}"))?;
        let full = resolve(&h.root, &path)?;
        match h.history.file_at(&rev, &path).map_err(err)? {
            Some(bytes) => {
                if let Some(dir) = full.parent() {
                    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                }
                std::fs::write(&full, bytes).map_err(|e| format!("{path}: {e}"))?;
            }
            None => {
                let _ = std::fs::remove_file(&full);
            }
        }
        h.notes
            .push((h.me.clone(), format!("{path} wiederhergestellt")));
        Ok(safety)
    })
}

// ---- Yjs state of documents (review data) --------------------------------------

fn state_file(root: &Path, path: &str) -> CmdResult<PathBuf> {
    resolve(root, path)?;
    Ok(root
        .join(".quire")
        .join("collab")
        .join(format!("{path}.ydoc")))
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(b) =
                u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or(""), 16)
        {
            out.push(b);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Stored Yjs state of a document (empty if there is none).
#[tauri::command]
pub fn doc_state_read(state: State<'_, AppState>, path: String) -> CmdResult<tauri::ipc::Response> {
    let root = state.with_session(|s| Ok(s.root.clone()))?;
    let bytes = std::fs::read(state_file(&root, &path)?).unwrap_or_default();
    Ok(tauri::ipc::Response::new(bytes))
}

/// Stores the Yjs state of a document. Body: raw bytes; header `x-path`: URL-encoded path.
#[tauri::command]
pub fn doc_state_write(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> CmdResult<()> {
    let path = request
        .headers()
        .get("x-path")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .ok_or("Pfad fehlt")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Zustand fehlt".into());
    };
    let root = state.with_session(|s| Ok(s.root.clone()))?;
    let file = state_file(&root, &path)?;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = file.with_extension("ydoc.tmp");
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &file).map_err(|e| e.to_string())
}

/// Open review items of one project file (mirror of `ReviewCount` in `frontend/ui/src/api/types.ts`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCount {
    pub path: String,
    /// Suggested insertions and deletions.
    pub suggestions: u32,
    /// Unresolved comments.
    pub comments: u32,
    /// Items of the above written by an AI agent.
    pub ai: u32,
}

/// Counts the `"review"` map of a stored Yjs v1 update; `None` if it cannot be decoded.
fn count_review(path: String, bytes: &[u8]) -> Option<ReviewCount> {
    use yrs::updates::decoder::Decode;
    use yrs::{Any, Doc, Map, Out, Transact, Update};

    // yrs may panic on corrupt input; one broken file must not break the summary.
    std::panic::catch_unwind(|| {
        let update = Update::decode_v1(bytes).ok()?;
        let doc = Doc::new();
        let review = doc.get_or_insert_map("review");
        doc.transact_mut().apply_update(update).ok()?;
        let txn = doc.transact();
        let mut count = ReviewCount {
            path,
            suggestions: 0,
            comments: 0,
            ai: 0,
        };
        for (_, value) in review.iter(&txn) {
            let Out::Any(Any::Map(item)) = value else {
                continue;
            };
            let text = |key: &str| match item.get(key) {
                Some(Any::String(s)) => Some(s.clone()),
                _ => None,
            };
            match text("kind").as_deref() {
                Some("insert" | "delete") => count.suggestions += 1,
                Some("comment") if !matches!(item.get("resolved"), Some(Any::Bool(true))) => {
                    count.comments += 1
                }
                _ => continue,
            }
            if let Some(Any::Map(author)) = item.get("author")
                && matches!(author.get("kind"), Some(Any::String(k)) if &**k == "ai")
            {
                count.ai += 1;
            }
        }
        Some(count)
    })
    .ok()
    .flatten()
}

/// Review counts of all stored states under `<root>/.quire/collab`, sorted by path.
/// States of files that no longer exist, broken states and states without open
/// items are left out.
fn review_counts(root: &Path) -> Vec<ReviewCount> {
    fn walk(root: &Path, dir: &Path, prefix: &str, out: &mut Vec<ReviewCount>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                walk(root, &entry.path(), &rel, out);
                continue;
            }
            let Some(path) = rel.strip_suffix(".ydoc") else {
                continue;
            };
            if !root.join(path).is_file() {
                continue;
            }
            let Ok(bytes) = std::fs::read(entry.path()) else {
                continue;
            };
            if let Some(count) = count_review(path.to_string(), &bytes)
                && count.suggestions + count.comments > 0
            {
                out.push(count);
            }
        }
    }
    let mut out = Vec::new();
    walk(root, &root.join(".quire").join("collab"), "", &mut out);
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// Open review items per file of the local project (from the stored Yjs states).
#[tauri::command]
pub fn review_summary(state: State<'_, AppState>) -> CmdResult<Vec<ReviewCount>> {
    let root = state.with_session(|s| Ok(s.root.clone()))?;
    Ok(review_counts(&root))
}

#[cfg(test)]
mod tests {
    use super::{ReviewCount, review_counts};
    use std::path::Path;
    use yrs::{Any, Doc, Map, ReadTxn, StateVector, Transact};

    fn item(kind: &str, author_kind: &str, resolved: bool) -> Any {
        Any::from_json(&format!(
            r##"{{"id":"x","kind":"{kind}","author":{{"id":"a","name":"A","color":"#000","kind":"{author_kind}"}},"time":1,"text":"t","resolved":{resolved}}}"##
        ))
        .unwrap()
    }

    fn write_state(root: &Path, path: &str, items: &[Any]) {
        let doc = Doc::new();
        let review = doc.get_or_insert_map("review");
        {
            let mut txn = doc.transact_mut();
            for (i, it) in items.iter().enumerate() {
                review.insert(&mut txn, format!("id{i}"), it.clone());
            }
        }
        let bytes = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let file = root.join(".quire/collab").join(format!("{path}.ydoc"));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, bytes).unwrap();
    }

    #[test]
    fn counts_review_items() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("kapitel")).unwrap();
        for f in ["main.typ", "kapitel/a.typ", "leer.typ", "kaputt.typ"] {
            std::fs::write(root.join(f), "").unwrap();
        }
        write_state(
            root,
            "kapitel/a.typ",
            &[
                item("insert", "human", false),
                item("delete", "ai", false),
                item("comment", "ai", false),
                item("comment", "human", true),
            ],
        );
        write_state(root, "main.typ", &[item("comment", "human", false)]);
        // Only a resolved comment: no open items.
        write_state(root, "leer.typ", &[item("comment", "human", true)]);
        // Project file is gone.
        write_state(root, "weg.typ", &[item("insert", "human", false)]);
        std::fs::write(
            root.join(".quire/collab/kaputt.typ.ydoc"),
            b"\xff\x00\x13kaputt",
        )
        .unwrap();

        assert_eq!(
            review_counts(root),
            vec![
                ReviewCount {
                    path: "kapitel/a.typ".into(),
                    suggestions: 2,
                    comments: 1,
                    ai: 2,
                },
                ReviewCount {
                    path: "main.typ".into(),
                    suggestions: 0,
                    comments: 1,
                    ai: 0,
                },
            ]
        );
    }

    #[test]
    fn no_states_no_counts() {
        let dir = tempfile::tempdir().unwrap();
        assert!(review_counts(dir.path()).is_empty());
    }

    #[test]
    fn decodes_paths() {
        assert_eq!(
            super::percent_decode("kapitel%2F%C3%BCbersicht.typ"),
            "kapitel/übersicht.typ"
        );
        assert_eq!(super::percent_decode("a%2"), "a%2");
    }
}
