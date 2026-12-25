//! Embeddable collaboration rooms and persistence for Quire projects.

use std::path::Path;

use serde::{Deserialize, Serialize};

mod history_adapter;
mod hub;
mod policy;
mod room;
mod runtime;
mod util;
mod watcher;

/// Embeddable rooms of one project (used by `quire-server`).
pub use hub::{ConnInfo, DocObserver, HubOptions, ProjectHub};
pub use policy::{Access, Writers};
pub use quire_history::{ChangeStatus, ChangedFile, FileDiff, History, Version};

/// Version of the wire protocol.
pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, thiserror::Error)]
pub enum CollabError {
    #[error("Zusammenarbeit: {0}")]
    Io(#[from] std::io::Error),
    #[error("Zusammenarbeit: {0}")]
    Other(String),
}

pub type CollabResult<T> = Result<T, CollabError>;

/// One entry of the `project` room's `tree` map.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub path: String,
    pub is_dir: bool,
    /// Bytes (0 for dirs).
    pub size: u64,
    /// Unix ms of the last modification.
    pub mtime: i64,
}

/// What the server needs from the project history. Implemented for
/// `quire_history::History` by the integration (`history_adapter.rs`); tests use fakes.
pub trait HistorySource: Send + Sync + 'static {
    fn snapshot(&self, message: &str, authors: &[String]) -> Result<Option<Version>, String>;
    fn list(&self, limit: usize, before: Option<&str>) -> Result<Vec<Version>, String>;
    fn version(&self, rev: &str) -> Result<Version, String>;
    fn label(&self, rev: &str, name: &str) -> Result<(), String>;
    fn remove_label(&self, rev: &str, name: &str) -> Result<(), String>;
    fn file_at(&self, rev: &str, path: &str) -> Result<Option<Vec<u8>>, String>;
    fn diff(
        &self,
        from: &str,
        to: Option<&str>,
        path: Option<&str>,
    ) -> Result<Vec<FileDiff>, String>;
}

/// Files edited as Yjs text documents (case-insensitive extension). Everything
/// else is a binary file served through the file API only.
pub fn is_text_doc(path: &str) -> bool {
    const EXT: &[&str] = &[
        "typ", "bib", "csl", "yml", "yaml", "txt", "md", "toml", "json", "csv", "tsv", "tex", "xml",
    ];
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EXT.iter().any(|x| x.eq_ignore_ascii_case(e)))
}

/// Room name of a text document.
pub fn file_room(path: &str) -> String {
    format!("file:{path}")
}
