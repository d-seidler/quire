//! Watches the project folder for changes outside the Yjs rooms.

use std::sync::{Arc, Weak};
use std::time::Duration;

use notify_debouncer_full::notify::{EventKind, RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{DebounceEventResult, Debouncer, RecommendedCache, new_debouncer};

use crate::runtime::Inner;
use crate::util::{is_excluded, rel_of};
use crate::{CollabError, CollabResult, file_room, is_text_doc};

pub(crate) type Watcher = Debouncer<RecommendedWatcher, RecommendedCache>;

const WATCH_DEBOUNCE: Duration = Duration::from_millis(100);

/// Watches the project folder until the returned value is dropped.
pub(crate) fn start_watcher(inner: &Arc<Inner>) -> CollabResult<Watcher> {
    let weak: Weak<Inner> = Arc::downgrade(inner);
    let handler = move |result: DebounceEventResult| {
        let Ok(events) = result else { return };
        let Some(inner) = weak.upgrade() else { return };
        let mut paths = Vec::new();
        for event in &events {
            if matches!(event.kind, EventKind::Access(_)) {
                continue;
            }
            for p in &event.paths {
                if let Some(rel) = rel_of(&inner.root, p)
                    && !is_excluded(&rel, &inner.excluded)
                    && !paths.contains(&rel)
                {
                    paths.push(rel);
                }
            }
        }
        if !paths.is_empty() {
            on_changes(&inner, &paths);
        }
    };
    let mut debouncer = new_debouncer(WATCH_DEBOUNCE, None, handler)
        .map_err(|e| CollabError::Other(format!("Dateiüberwachung: {e}")))?;
    debouncer
        .watch(&inner.root, RecursiveMode::Recursive)
        .map_err(|e| CollabError::Other(format!("Dateiüberwachung: {e}")))?;
    Ok(debouncer)
}

/// Applies changed paths: outside edits of live text docs, then the tree.
fn on_changes(inner: &Inner, paths: &[String]) {
    for rel in paths {
        if !is_text_doc(rel) {
            continue;
        }
        let Some(room) = inner.live_room(&file_room(rel)) else {
            continue;
        };
        let Ok(bytes) = std::fs::read(inner.root.join(rel)) else {
            continue;
        };
        let disk = String::from_utf8_lossy(&bytes);
        if inner.written.lock().get(rel).is_some_and(|w| *w == disk) {
            continue;
        }
        room.apply_text(inner, &disk);
    }
    inner.refresh_tree();
}
