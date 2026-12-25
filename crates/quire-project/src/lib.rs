//! Project tree, file watching and project-wide search/replace.
//!
//! CONTRACT (fixed, do not change signatures): implemented in wave 1.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use globset::GlobMatcher;
use ignore::gitignore::Gitignore;
use notify_debouncer_full::notify::event::ModifyKind;
use notify_debouncer_full::notify::{EventKind, RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{DebounceEventResult, Debouncer, RecommendedCache, new_debouncer};
use quire_core::relative_slash_path;
use quire_core::types::{
    FileEntry, FilesChanged, Pos, ReplaceSummary, SearchHit, SearchQuery, TextRange,
};
use regex::{NoExpand, Regex, RegexBuilder};

pub type ProjectResult<T> = Result<T, ProjectError>;

#[derive(Debug, thiserror::Error)]
pub enum ProjectError {
    #[error("{0}: {1}")]
    Io(PathBuf, std::io::Error),
    #[error("invalid search pattern: {0}")]
    Pattern(String),
    #[error("watcher: {0}")]
    Watch(String),
    #[error("ungültiger Pfad: {0}")]
    Invalid(String),
    #[error("existiert bereits: {0}")]
    Exists(String),
    #[error("nicht gefunden: {0}")]
    NotFound(String),
    #[error("Papierkorb: {0}")]
    Trash(String),
}

/// Directory names that are never part of the project tree.
const SKIPPED_DIRS: &[&str] = &[".git", "target", "node_modules"];

/// Extensions of files that search and replace look into.
const TEXT_EXTENSIONS: &[&str] = &[
    "typ", "bib", "yml", "yaml", "txt", "md", "csv", "json", "toml", "xml", "tex", "csl",
];

/// Files larger than this are not searched.
const MAX_SEARCH_FILE_SIZE: u64 = 5 * 1024 * 1024;

/// Maximum number of search hits returned.
const MAX_HITS: usize = 10_000;

const DEBOUNCE: Duration = Duration::from_millis(150);

/// Whether a single path component hides the entry from the project tree.
fn is_skipped_name(name: &str) -> bool {
    name.starts_with('.') || SKIPPED_DIRS.contains(&name)
}

/// All files and directories below `root`, sorted by path.
pub fn list_files(root: &Path) -> ProjectResult<Vec<FileEntry>> {
    if !root.is_dir() {
        return Err(ProjectError::Io(
            root.to_path_buf(),
            std::io::Error::new(std::io::ErrorKind::NotFound, "not a directory"),
        ));
    }
    let walker = ignore::WalkBuilder::new(root)
        .hidden(true)
        .require_git(false)
        .filter_entry(|e| !e.file_name().to_str().is_some_and(is_skipped_name))
        .build();

    let mut entries = Vec::new();
    for entry in walker {
        // Unreadable entries are left out instead of failing the whole listing.
        let Ok(entry) = entry else { continue };
        if entry.depth() == 0 {
            continue;
        }
        let Some(path) = relative_slash_path(root, entry.path()) else {
            continue;
        };
        let is_dir = entry.file_type().is_some_and(|t| t.is_dir());
        entries.push(FileEntry { path, is_dir });
    }
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}

/// Watches `root` recursively and calls `on_change` with debounced batches.
/// Watching stops when the value is dropped.
pub struct ProjectWatcher {
    _debouncer: Debouncer<RecommendedWatcher, RecommendedCache>,
}

impl ProjectWatcher {
    pub fn new(
        root: &Path,
        on_change: impl Fn(FilesChanged) + Send + 'static,
    ) -> ProjectResult<Self> {
        let filter = ChangeFilter::new(root);
        let handler = move |result: DebounceEventResult| {
            // Watcher errors are transient (e.g. a vanished directory); skip them.
            let Ok(events) = result else { return };
            let mut paths = BTreeSet::new();
            let mut structure_changed = false;
            for event in &events {
                let structural = match event.kind {
                    EventKind::Create(_) | EventKind::Remove(_) => true,
                    EventKind::Modify(ModifyKind::Name(_)) => true,
                    EventKind::Modify(_) | EventKind::Any | EventKind::Other => false,
                    EventKind::Access(_) => continue,
                };
                for path in &event.paths {
                    if let Some(rel) = filter.relative(path) {
                        paths.insert(rel);
                        structure_changed |= structural;
                    }
                }
            }
            if !paths.is_empty() {
                on_change(FilesChanged {
                    paths: paths.into_iter().collect(),
                    structure_changed,
                });
            }
        };

        let mut debouncer = new_debouncer(DEBOUNCE, None, handler)
            .map_err(|e| ProjectError::Watch(e.to_string()))?;
        debouncer
            .watch(root, RecursiveMode::Recursive)
            .map_err(|e| ProjectError::Watch(e.to_string()))?;
        Ok(Self {
            _debouncer: debouncer,
        })
    }
}

/// Maps absolute event paths to project paths and applies the skip rules of
/// [`list_files`].
struct ChangeFilter {
    root: PathBuf,
    /// Canonical root: macOS reports e.g. `/private/var/..` for `/var/..`.
    canonical: Option<PathBuf>,
    gitignore: Gitignore,
}

impl ChangeFilter {
    fn new(root: &Path) -> Self {
        let (gitignore, _) = Gitignore::new(root.join(".gitignore"));
        Self {
            root: root.to_path_buf(),
            canonical: root.canonicalize().ok(),
            gitignore,
        }
    }

    fn relative(&self, path: &Path) -> Option<String> {
        let rel = relative_slash_path(&self.root, path).or_else(|| {
            self.canonical
                .as_deref()
                .and_then(|c| relative_slash_path(c, path))
        })?;
        if rel.is_empty() || rel.split('/').any(is_skipped_name) {
            return None;
        }
        if self
            .gitignore
            .matched_path_or_any_parents(Path::new(&rel), path.is_dir())
            .is_ignore()
        {
            return None;
        }
        Some(rel)
    }
}

/// Builds the matcher shared by [`search`] and [`replace_all`].
fn build_regex(query: &SearchQuery) -> ProjectResult<Regex> {
    let mut pattern = if query.regex {
        query.pattern.clone()
    } else {
        regex::escape(&query.pattern)
    };
    if query.whole_word {
        pattern = format!(r"\b(?:{pattern})\b");
    }
    RegexBuilder::new(&pattern)
        .case_insensitive(!query.case_sensitive)
        .multi_line(true)
        .crlf(true)
        .build()
        .map_err(|e| ProjectError::Pattern(e.to_string()))
}

fn build_include(query: &SearchQuery) -> ProjectResult<Option<GlobMatcher>> {
    match query.include.as_deref().map(str::trim) {
        None | Some("") => Ok(None),
        Some(glob) => globset::Glob::new(glob)
            .map(|g| Some(g.compile_matcher()))
            .map_err(|e| ProjectError::Pattern(e.to_string())),
    }
}

fn is_text_file(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| TEXT_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

/// Text files of the project that match the include glob, with their contents.
/// Too large and non-UTF-8 files are skipped.
fn candidate_files(
    root: &Path,
    include: Option<&GlobMatcher>,
) -> ProjectResult<impl Iterator<Item = (String, PathBuf, String)>> {
    let files = list_files(root)?;
    let root = root.to_path_buf();
    Ok(files
        .into_iter()
        .filter(|e| !e.is_dir && is_text_file(&e.path))
        .filter(move |e| include.is_none_or(|g| g.is_match(&e.path)))
        .filter_map(move |e| {
            let abs = root.join(&e.path);
            let meta = fs::metadata(&abs).ok()?;
            if meta.len() > MAX_SEARCH_FILE_SIZE {
                return None;
            }
            let text = String::from_utf8(fs::read(&abs).ok()?).ok()?;
            Some((e.path, abs, text))
        }))
}

/// Byte offsets of line starts, for converting byte offsets to [`Pos`].
struct LineIndex<'a> {
    text: &'a str,
    starts: Vec<usize>,
}

impl<'a> LineIndex<'a> {
    fn new(text: &'a str) -> Self {
        let starts = std::iter::once(0)
            .chain(text.match_indices('\n').map(|(i, _)| i + 1))
            .collect();
        Self { text, starts }
    }

    fn line_of(&self, byte: usize) -> usize {
        self.starts.partition_point(|&s| s <= byte) - 1
    }

    fn pos(&self, byte: usize) -> Pos {
        let line = self.line_of(byte);
        let start = self.starts[line];
        Pos {
            line: line as u32,
            character: self.text[start..byte].encode_utf16().count() as u32,
        }
    }

    /// The line containing `byte`, without its line break.
    fn line_text(&self, byte: usize) -> &'a str {
        let line = self.line_of(byte);
        let start = self.starts[line];
        let end = self
            .starts
            .get(line + 1)
            .map_or(self.text.len(), |&next| next - 1);
        let text = &self.text[start..end];
        text.strip_suffix('\r').unwrap_or(text)
    }
}

/// Searches all text files of the project.
pub fn search(root: &Path, query: &SearchQuery) -> ProjectResult<Vec<SearchHit>> {
    if query.pattern.is_empty() {
        return Ok(Vec::new());
    }
    let re = build_regex(query)?;
    let include = build_include(query)?;
    let mut hits = Vec::new();
    for (path, _, text) in candidate_files(root, include.as_ref())? {
        let index = LineIndex::new(&text);
        for m in re.find_iter(&text) {
            if m.is_empty() {
                continue;
            }
            hits.push(SearchHit {
                path: path.clone(),
                range: TextRange {
                    start: index.pos(m.start()),
                    end: index.pos(m.end()),
                },
                line_text: index.line_text(m.start()).to_owned(),
            });
            if hits.len() >= MAX_HITS {
                return Ok(hits);
            }
        }
    }
    Ok(hits)
}

/// Replaces all matches of `query` with `replacement` on disk. With
/// `paths = Some(..)` only these project-relative files are touched.
pub fn replace_all(
    root: &Path,
    query: &SearchQuery,
    replacement: &str,
    paths: Option<&[String]>,
) -> ProjectResult<ReplaceSummary> {
    let mut summary = ReplaceSummary {
        files_changed: 0,
        replacements: 0,
        changed_paths: Vec::new(),
    };
    if query.pattern.is_empty() {
        return Ok(summary);
    }
    let re = build_regex(query)?;
    let include = build_include(query)?;
    for (path, abs, text) in candidate_files(root, include.as_ref())? {
        if paths.is_some_and(|p| !p.contains(&path)) {
            continue;
        }
        let count = re.find_iter(&text).count();
        if count == 0 {
            continue;
        }
        let new = if query.regex {
            re.replace_all(&text, replacement)
        } else {
            re.replace_all(&text, NoExpand(replacement))
        };
        if new == text {
            continue;
        }
        write_atomic(&abs, new.as_bytes())?;
        summary.files_changed += 1;
        summary.replacements += count as u32;
        summary.changed_paths.push(path);
    }
    Ok(summary)
}

/// Writes via a hidden temp file in the same directory and a rename, so
/// readers never see a half-written file.
fn write_atomic(path: &Path, bytes: &[u8]) -> ProjectResult<()> {
    let io_err = |e| ProjectError::Io(path.to_path_buf(), e);
    let dir = path.parent().unwrap_or(Path::new("."));
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dir.join(format!(".{name}.quire-{}.tmp", std::process::id()));
    let result = fs::write(&tmp, bytes)
        .and_then(|()| {
            if let Ok(meta) = fs::metadata(path) {
                fs::set_permissions(&tmp, meta.permissions())?;
            }
            Ok(())
        })
        .and_then(|()| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(io_err)
}

mod fs_ops;
pub use fs_ops::{create_dir, create_file, rename_path, resolve, trash_path};

#[cfg(test)]
mod tests;
