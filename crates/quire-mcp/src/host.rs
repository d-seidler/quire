//! What the MCP server needs from the running app (CONTRACT, fixed).
//!
//! The Tauri shell implements [`QuireHost`]. Methods are synchronous and may
//! block (edits travel to the editor in the frontend and back); the server
//! calls them on a blocking thread. Errors are user-facing German text.

use quire_core::types::{CompileOutcome, Diagnostic, FileEntry, Pos, SearchHit, SearchQuery};
use serde::{Deserialize, Serialize};

/// What the user is looking at in the editor (pushed by the frontend).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorState {
    /// Project-relative path of the active tab.
    pub path: Option<String>,
    pub cursor: Option<Pos>,
    /// Selected text (empty or missing if nothing is selected).
    pub selection: Option<String>,
    /// Paths of all open tabs and whether they have unsaved changes.
    #[serde(default)]
    pub open: Vec<OpenFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFile {
    pub path: String,
    pub dirty: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// Absolute project root.
    pub root: String,
    /// Project-relative main file.
    pub main: String,
    pub editor: EditorState,
    /// Pages of the last good PDF (0 if none).
    pub page_count: u32,
    /// Whether the last compilation succeeded.
    pub compile_ok: bool,
    pub errors: u32,
    pub warnings: u32,
}

/// Exact-text replacement, same semantics as Claude Code's Edit tool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditRequest {
    pub path: String,
    /// Text to replace; must occur exactly once unless `replace_all`.
    pub old_string: String,
    pub new_string: String,
    #[serde(default)]
    pub replace_all: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditOutcome {
    pub replacements: u32,
}

/// A comment of the AI on a text passage, or a reply to an existing comment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentRequest {
    pub path: String,
    /// Exact text to comment on (first occurrence); ignored for replies.
    #[serde(default)]
    pub quote: String,
    pub text: String,
    /// Id of the comment to answer instead of starting a new one.
    #[serde(default)]
    pub reply_to: Option<String>,
}

pub type HostResult<T> = Result<T, String>;

pub trait QuireHost: Send + Sync + 'static {
    /// Project, editor state and last compilation. Err if no project is open.
    fn status(&self) -> HostResult<Status>;
    /// All files and folders of the project (same list as the tree, including hidden ones).
    fn list_files(&self) -> HostResult<Vec<FileEntry>>;
    /// Current text of a project file: the editor's unsaved text if the file
    /// is open and dirty, else the file on disk.
    fn read_file(&self, path: &str) -> HostResult<String>;
    /// Diagnostics of the last compilation.
    fn diagnostics(&self) -> HostResult<Vec<Diagnostic>>;
    /// Compiles now (with unsaved editor content) and returns the outcome.
    fn compile(&self) -> HostResult<CompileOutcome>;
    /// Project-wide search (same engine as the search panel).
    fn search(&self, query: &SearchQuery) -> HostResult<Vec<SearchHit>>;
    /// PNG of a page of the last good document; `page` is 0-based.
    fn render_page(&self, page: u32, ppi: f32) -> HostResult<Vec<u8>>;
    /// Applies an exact-text edit in the editor (undoable, then saved).
    fn edit(&self, request: EditRequest) -> HostResult<EditOutcome>;
    /// Creates or overwrites a file through the editor (undoable if open), then saved.
    fn write_file(&self, path: &str, text: &str) -> HostResult<()>;
    /// Opens `path` at `line` (1-based) in the editor; with `show_pdf` also scrolls the PDF there.
    fn reveal(&self, path: &str, line: u32, show_pdf: bool) -> HostResult<()>;
    /// Open suggestions and comments of a file (JSON list, see the `list_review` tool).
    fn review(&self, path: &str) -> HostResult<serde_json::Value> {
        let _ = path;
        Err("Review wird nicht unterstützt".into())
    }
    /// Adds a comment (or reply) by the AI; returns its id.
    fn comment(&self, request: CommentRequest) -> HostResult<String> {
        let _ = request;
        Err("Kommentare werden nicht unterstützt".into())
    }
}
