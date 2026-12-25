//! Shared, serialisable types of the app contract.
//!
//! These types cross the Rust/TypeScript boundary (Tauri commands and events).
//! `frontend/ui/src/api/types.ts` mirrors them field by field; change both together.
//!
//! Conventions:
//! - Paths of project files are relative to the project root, with `/` as
//!   separator on every platform (e.g. `"chapters/intro.typ"`).
//! - Text positions are LSP-style: 0-based line and 0-based column counted in
//!   UTF-16 code units (what CodeMirror uses).
//! - PDF positions are in typographic points (1/72 inch), origin at the top
//!   left corner of the page, y grows downwards; pages are 0-based.

use serde::{Deserialize, Serialize};

/// A position in a text file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pos {
    /// 0-based line.
    pub line: u32,
    /// 0-based column in UTF-16 code units.
    pub character: u32,
}

/// A half-open range `[start, end)` in a text file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRange {
    pub start: Pos,
    pub end: Pos,
}

/// A position in a project file.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceLocation {
    /// Project-relative path with `/` separators.
    pub path: String,
    pub pos: Pos,
}

/// A point in the compiled PDF.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfPoint {
    /// 0-based page index.
    pub page: u32,
    /// Points from the left edge of the page.
    pub x: f64,
    /// Points from the top edge of the page.
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Severity {
    Error,
    Warning,
}

/// A compiler diagnostic, already resolved to file and text range.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub severity: Severity,
    pub message: String,
    /// Project-relative path, or e.g. `"@preview/unify:0.7.1/lib.typ"` for
    /// package files. `None` if the diagnostic is not tied to a file.
    pub path: Option<String>,
    pub range: Option<TextRange>,
    pub hints: Vec<String>,
}

/// Result of one compilation, sent to the frontend as the `compiled` event.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileOutcome {
    /// `true` if a new document (and PDF) was produced.
    pub ok: bool,
    pub diagnostics: Vec<Diagnostic>,
    /// Increases with every successful compilation; the viewer reloads the PDF
    /// when it changes. Stays at the last good value on failure.
    pub pdf_version: u64,
    /// Number of pages of the last good document (0 if there is none).
    pub page_count: u32,
    pub duration_ms: u64,
}

/// Where a click into the PDF leads.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum JumpTarget {
    /// A position in a project file (package files are not reported).
    Source { location: SourceLocation },
    /// An external link.
    Url { url: String },
    /// An internal link to another place in the document.
    Position { point: PdfPoint },
}

/// What kind of item a completion inserts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CompletionKind {
    Syntax,
    Func,
    Type,
    Param,
    Constant,
    Path,
    Package,
    Label,
    Font,
    Symbol,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionItem {
    pub label: String,
    pub kind: CompletionKind,
    /// Text to insert, possibly with Typst-IDE snippet placeholders
    /// (`${}` or `${name}`). `None` means: insert `label`.
    pub apply: Option<String>,
    /// Short description, at most one sentence.
    pub detail: Option<String>,
}

/// Completions valid for the text from `from` up to the cursor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Completions {
    pub from: Pos,
    pub items: Vec<CompletionItem>,
}

/// One entry of the project tree.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    /// Project-relative path with `/` separators.
    pub path: String,
    pub is_dir: bool,
}

/// Files changed on disk (sent as the `files-changed` event).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesChanged {
    /// Project-relative paths of changed, created or removed files.
    pub paths: Vec<String>,
    /// `true` if files or directories were created, removed or renamed, i.e.
    /// the tree must be reloaded.
    pub structure_changed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    pub pattern: String,
    /// Interpret `pattern` as a regular expression (Rust `regex` syntax).
    pub regex: bool,
    pub case_sensitive: bool,
    pub whole_word: bool,
    /// Optional glob relative to the project root, e.g. `"kapitel/**/*.typ"`.
    pub include: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    /// Range of the match in the file.
    pub range: TextRange,
    /// Full text of the (first) line of the match, without line break.
    pub line_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceSummary {
    pub files_changed: u32,
    pub replacements: u32,
    pub changed_paths: Vec<String>,
}

/// Returned by `open_project`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    /// Absolute project root.
    pub root: String,
    /// Project-relative main file.
    pub main: String,
    pub files: Vec<FileEntry>,
}
