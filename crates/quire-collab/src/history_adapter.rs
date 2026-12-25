//! [`HistorySource`] for the real project history (`quire_history::History`).

use quire_history::History;

use crate::{FileDiff, HistorySource, Version};

impl HistorySource for History {
    fn snapshot(&self, message: &str, authors: &[String]) -> Result<Option<Version>, String> {
        History::snapshot(self, message, authors).map_err(|e| e.to_string())
    }
    fn list(&self, limit: usize, before: Option<&str>) -> Result<Vec<Version>, String> {
        History::list(self, limit, before).map_err(|e| e.to_string())
    }
    fn version(&self, rev: &str) -> Result<Version, String> {
        History::version(self, rev).map_err(|e| e.to_string())
    }
    fn label(&self, rev: &str, name: &str) -> Result<(), String> {
        History::label(self, rev, name).map_err(|e| e.to_string())
    }
    fn remove_label(&self, rev: &str, name: &str) -> Result<(), String> {
        History::remove_label(self, rev, name).map_err(|e| e.to_string())
    }
    fn file_at(&self, rev: &str, path: &str) -> Result<Option<Vec<u8>>, String> {
        History::file_at(self, rev, path).map_err(|e| e.to_string())
    }
    fn diff(
        &self,
        from: &str,
        to: Option<&str>,
        path: Option<&str>,
    ) -> Result<Vec<FileDiff>, String> {
        History::diff(self, from, to, path).map_err(|e| e.to_string())
    }
}
