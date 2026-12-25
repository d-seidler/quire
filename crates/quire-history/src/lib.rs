//! Project history of Quire (Overleaf-like "History"): automatic snapshots and
//! named versions, stored in a shadow Git repository.
//!
//! CONTRACT (fixed, do not change signatures or serialized field names).
//!
//! - The repository lives in `git_dir` (normally `<project>/.quire/history.git`),
//!   the work tree is the project folder. The user's own `.git` (if any) is never
//!   touched: every git call gets `--git-dir`/`--work-tree` explicitly and
//!   `-c user.name=… -c user.email=…`, so no global git config is needed.
//! - Never part of a snapshot: `.quire/`, `.git/`, `.worktrees/`, files larger than
//!   [`MAX_FILE_BYTES`]. Everything else in the project is (images and PDFs, too).
//! - Uses the `git` command line (must be on PATH; error [`HistoryError::GitMissing`] otherwise).
//! - Revisions are full commit hashes (40 hex chars) in all results.
//! - Times are Unix milliseconds.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};

/// Files above this size are left out of snapshots.
pub const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum HistoryError {
    #[error("git ist nicht installiert")]
    GitMissing,
    #[error("Version {0} nicht gefunden")]
    UnknownRevision(String),
    #[error("Verlauf: {0}")]
    Git(String),
    #[error("Verlauf: {0}")]
    Io(#[from] std::io::Error),
}

pub type HistoryResult<T> = Result<T, HistoryError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    /// Project-relative path with `/` (the new path for renames).
    pub path: String,
    pub status: ChangeStatus,
    /// Old path for renames, else None.
    pub old_path: Option<String>,
    /// Added/removed lines (0 for binary files).
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
}

/// One snapshot (= one commit).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub rev: String,
    /// Unix ms.
    pub time: i64,
    /// Display names of everyone who contributed (see [`History::snapshot`]), in the given order.
    pub authors: Vec<String>,
    /// First line(s) of the message without the author trailers.
    pub message: String,
    /// Names given with [`History::label`], oldest first.
    pub labels: Vec<String>,
    /// Files changed compared to the parent (all files for the first snapshot).
    pub files: Vec<ChangedFile>,
}

/// Old and new content of one file between two states.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub status: ChangeStatus,
    pub old_path: Option<String>,
    /// UTF-8 text of the old state; None if added, binary or not valid UTF-8.
    pub old_text: Option<String>,
    /// UTF-8 text of the new state; None if deleted, binary or not valid UTF-8.
    pub new_text: Option<String>,
    pub binary: bool,
}

/// Handle to the shadow repository of one project. Cheap to clone; all methods
/// take `&self` and are safe to call from several threads (calls are serialized
/// internally, git itself is not re-entrant on one repository).
#[derive(Debug, Clone)]
pub struct History {
    work_tree: PathBuf,
    git_dir: PathBuf,
    /// Serializes all git calls on this repository.
    serial: Arc<Mutex<()>>,
}

impl History {
    /// Opens the repository, creating it (bare layout in `git_dir`, exclude
    /// rules in `git_dir/info/exclude`) if it does not exist yet.
    pub fn open(work_tree: &Path, git_dir: &Path) -> HistoryResult<Self> {
        let history = History {
            work_tree: absolute(work_tree)?,
            git_dir: absolute(git_dir)?,
            serial: Arc::default(),
        };
        {
            let _guard = history.lock();
            fs::create_dir_all(&history.work_tree)?;
            if !history.git_dir.join("HEAD").is_file() {
                fs::create_dir_all(&history.git_dir)?;
                // No templates: no sample hooks, no description file.
                let mut init = base_command();
                init.current_dir(&history.work_tree)
                    .args([
                        "-c",
                        "init.defaultBranch=main",
                        "init",
                        "--bare",
                        "--quiet",
                        "--template=",
                    ])
                    .arg(&history.git_dir);
                run(init)?;
                // The work tree is always passed explicitly with --work-tree.
                history.git(["config", "core.bare", "false"])?;
            }
            history.write_excludes(&[])?;
        }
        Ok(history)
    }

    pub fn work_tree(&self) -> &Path {
        &self.work_tree
    }

    pub fn git_dir(&self) -> &Path {
        &self.git_dir
    }

    /// Records the current state of the work tree. Returns None if nothing
    /// changed since the last snapshot. `authors` are display names (may be
    /// empty, then "Quire" is used); they are stored as `Quire-Author: <name>`
    /// trailers and come back in [`Version::authors`]. `message` may be empty
    /// (then a German default like "Automatische Sicherung" is used).
    pub fn snapshot(&self, message: &str, authors: &[String]) -> HistoryResult<Option<Version>> {
        let _guard = self.lock();
        self.stage_all(None)?;
        let changed = match self.head()? {
            Some(_) => {
                let output =
                    self.git_output(["diff-index", "--cached", "--quiet", "HEAD", "--"])?;
                match output.status.code() {
                    Some(0) => false,
                    Some(1) => true,
                    _ => return Err(git_error(&output)),
                }
            }
            None => !self.git(["ls-files", "-z"])?.is_empty(),
        };
        if !changed {
            return Ok(None);
        }

        let message = clean_message(message);
        let mut full = if message.is_empty() {
            DEFAULT_MESSAGE.to_string()
        } else {
            message
        };
        full.push_str("\n\n");
        let mut names: Vec<String> = authors
            .iter()
            .map(|a| clean_line(a))
            .filter(|a| !a.is_empty())
            .collect();
        if names.is_empty() {
            names.push(DEFAULT_AUTHOR.to_string());
        }
        for name in &names {
            full.push_str(AUTHOR_TRAILER);
            full.push_str(name);
            full.push('\n');
        }
        self.git([
            "commit",
            "--quiet",
            "--no-verify",
            "--cleanup=whitespace",
            "-m",
            &full,
        ])?;

        let rev = self
            .head()?
            .ok_or_else(|| HistoryError::Git("Sicherung fehlgeschlagen".into()))?;
        let mut versions = self.read_versions(&["-n", "1", &rev])?;
        Ok(versions.pop())
    }

    /// Newest first. `before`: continue after this revision (paging). At most `limit`.
    pub fn list(&self, limit: usize, before: Option<&str>) -> HistoryResult<Vec<Version>> {
        let _guard = self.lock();
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit = limit.to_string();
        match before {
            Some(before) => {
                let start = self.resolve(before)?;
                self.read_versions(&["-n", &limit, "--skip=1", &start])
            }
            None => match self.head()? {
                Some(head) => self.read_versions(&["-n", &limit, &head]),
                None => Ok(Vec::new()),
            },
        }
    }

    /// One version by revision (full or abbreviated hash, or a label name).
    pub fn version(&self, rev: &str) -> HistoryResult<Version> {
        let _guard = self.lock();
        let commit = self.resolve(rev)?;
        self.read_versions(&["-n", "1", &commit])?
            .pop()
            .ok_or_else(|| HistoryError::UnknownRevision(rev.to_string()))
    }

    /// Gives a version a name (any text, e.g. "Abgabe an Betreuer"). Several
    /// versions may share a name; a version may have several names.
    pub fn label(&self, rev: &str, name: &str) -> HistoryResult<()> {
        let _guard = self.lock();
        let commit = self.resolve(rev)?;
        let name = clean_line(name);
        if name.is_empty() {
            return Err(HistoryError::Git(
                "Der Name der Version darf nicht leer sein".into(),
            ));
        }
        let labels = self.labels()?;
        if labels.iter().any(|l| l.commit == commit && l.name == name) {
            return Ok(());
        }
        let next = labels.iter().map(|l| l.number).max().map_or(1, |n| n + 1);
        let tag = format!("{LABEL_PREFIX}{next}");
        self.git([
            "tag",
            "-a",
            "--cleanup=whitespace",
            "-m",
            &name,
            &tag,
            &commit,
        ])?;
        Ok(())
    }

    /// Removes the name `name` from version `rev`. Ok if it did not exist.
    pub fn remove_label(&self, rev: &str, name: &str) -> HistoryResult<()> {
        let _guard = self.lock();
        let commit = self.resolve(rev)?;
        let name = clean_line(name);
        let tags: Vec<String> = self
            .labels()?
            .into_iter()
            .filter(|l| l.commit == commit && l.name == name)
            .map(|l| l.tag)
            .collect();
        if !tags.is_empty() {
            let mut args = vec!["tag".to_string(), "-d".to_string()];
            args.extend(tags);
            self.git(&args)?;
        }
        Ok(())
    }

    /// Content of `path` at `rev`; None if the file did not exist there.
    pub fn file_at(&self, rev: &str, path: &str) -> HistoryResult<Option<Vec<u8>>> {
        let _guard = self.lock();
        let commit = self.resolve(rev)?;
        let path = normalize_path(path);
        if path.is_empty() {
            return Ok(None);
        }
        let Some(object) = self.rev_parse(&format!("{commit}:{path}"))? else {
            return Ok(None);
        };
        if trimmed(self.git(["cat-file", "-t", &object])?) != "blob" {
            return Ok(None);
        }
        Ok(Some(self.git(["cat-file", "blob", &object])?))
    }

    /// Changes from `from` to `to` (None = current work tree, including
    /// changes not yet snapshotted). `path` limits the result to one file.
    /// Unchanged files are not listed.
    pub fn diff(
        &self,
        from: &str,
        to: Option<&str>,
        path: Option<&str>,
    ) -> HistoryResult<Vec<FileDiff>> {
        let _guard = self.lock();
        let from = self.resolve(from)?;
        let to = match to {
            Some(to) => self.resolve(to)?,
            None => self.work_tree_tree()?,
        };
        let output = self.git([
            "diff-tree",
            "-r",
            "-M",
            "-z",
            "--no-commit-id",
            "--raw",
            "--numstat",
            &from,
            &to,
        ])?;
        let filter = path.map(normalize_path);
        let mut diffs = Vec::new();
        for change in parse_changes(&output) {
            let file = change.file;
            if let Some(filter) = &filter
                && file.path != *filter
                && file.old_path.as_deref() != Some(filter.as_str())
            {
                continue;
            }
            let mut binary = file.binary;
            let mut old_text = None;
            let mut new_text = None;
            if !binary && file.status != ChangeStatus::Added {
                old_text = self.blob_text(&change.old_blob)?;
                binary = old_text.is_none();
            }
            if !binary && file.status != ChangeStatus::Deleted {
                new_text = self.blob_text(&change.new_blob)?;
                binary = new_text.is_none();
            }
            if binary {
                old_text = None;
                new_text = None;
            }
            diffs.push(FileDiff {
                path: file.path,
                status: file.status,
                old_path: file.old_path,
                old_text,
                new_text,
                binary,
            });
        }
        Ok(diffs)
    }

    // ---- internals (callers hold the lock) ----

    fn lock(&self) -> MutexGuard<'_, ()> {
        self.serial.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A git command bound to this repository and work tree.
    fn command(&self, index: Option<&Path>) -> Command {
        let mut command = base_command();
        command
            .current_dir(&self.work_tree)
            .arg("-c")
            .arg(prefixed("core.hooksPath=", &self.git_dir.join("hooks")))
            .arg("-c")
            .arg(prefixed(
                "core.excludesFile=",
                &self.git_dir.join("info").join("no-global-excludes"),
            ))
            .arg(prefixed("--git-dir=", &self.git_dir))
            .arg(prefixed("--work-tree=", &self.work_tree));
        if let Some(index) = index {
            command.env("GIT_INDEX_FILE", index);
        }
        command
    }

    fn git_output<I, S>(&self, args: I) -> HistoryResult<Output>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let mut command = self.command(None);
        command.args(args);
        exec(command)
    }

    /// Runs git and returns stdout; a non-zero exit is an error.
    fn git<I, S>(&self, args: I) -> HistoryResult<Vec<u8>>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let output = self.git_output(args)?;
        if output.status.success() {
            Ok(output.stdout)
        } else {
            Err(git_error(&output))
        }
    }

    /// Full hash of `spec`, None if it does not resolve.
    fn rev_parse(&self, spec: &str) -> HistoryResult<Option<String>> {
        let output = self.git_output(["rev-parse", "--verify", "--quiet", spec])?;
        Ok(output.status.success().then(|| trimmed(output.stdout)))
    }

    fn head(&self) -> HistoryResult<Option<String>> {
        self.rev_parse("HEAD^{commit}")
    }

    /// Resolves a (possibly abbreviated) hash or label name to a full commit hash.
    fn resolve(&self, rev: &str) -> HistoryResult<String> {
        let rev = rev.trim();
        let looks_like_option = rev.is_empty() || rev.starts_with('-');
        if !looks_like_option
            && rev.len() >= 4
            && rev.bytes().all(|b| b.is_ascii_hexdigit())
            && let Some(commit) = self.rev_parse(&format!("{rev}^{{commit}}"))?
        {
            return Ok(commit);
        }
        let name = clean_line(rev);
        if let Some(label) = self.labels()?.into_iter().rev().find(|l| l.name == name) {
            return Ok(label.commit);
        }
        if !looks_like_option && let Some(commit) = self.rev_parse(&format!("{rev}^{{commit}}"))? {
            return Ok(commit);
        }
        Err(HistoryError::UnknownRevision(rev.to_string()))
    }

    /// All labels, oldest first.
    fn labels(&self) -> HistoryResult<Vec<Label>> {
        let output = self.git([
            "for-each-ref",
            "--format=%(refname:strip=2)%1f%(objectname)%1f%(*objectname)%1f%(contents)%1e",
            "refs/tags/",
        ])?;
        let text = String::from_utf8_lossy(&output);
        let mut labels: Vec<Label> = text
            .split('\x1e')
            .filter_map(|record| {
                let mut fields = record.trim_start_matches('\n').split('\x1f');
                let tag = fields.next()?;
                let number = tag.strip_prefix(LABEL_PREFIX)?.parse::<u64>().ok()?;
                let object = fields.next()?;
                let peeled = fields.next()?;
                let name = fields.next()?.trim().to_string();
                let commit = if peeled.is_empty() { object } else { peeled };
                Some(Label {
                    number,
                    tag: tag.to_string(),
                    name,
                    commit: commit.to_string(),
                })
            })
            .collect();
        labels.sort_by_key(|l| l.number);
        Ok(labels)
    }

    /// Runs `git log` with `args` (revision selection) and builds the versions.
    fn read_versions(&self, args: &[&str]) -> HistoryResult<Vec<Version>> {
        let mut command_args = vec!["log", "--format=%H%x1f%ct%x1f%B%x1e"];
        command_args.extend_from_slice(args);
        command_args.push("--");
        let output = self.git(&command_args)?;
        let text = String::from_utf8_lossy(&output);
        let labels = self.labels()?;
        let mut versions = Vec::new();
        for record in text.split('\x1e') {
            let record = record.trim_start_matches('\n');
            let mut fields = record.splitn(3, '\x1f');
            let (Some(rev), Some(time), Some(body)) = (fields.next(), fields.next(), fields.next())
            else {
                continue;
            };
            let mut authors = Vec::new();
            let mut lines = Vec::new();
            for line in body.lines() {
                match line.strip_prefix(AUTHOR_TRAILER) {
                    Some(author) => authors.push(author.trim().to_string()),
                    None => lines.push(line),
                }
            }
            let files = parse_changes(&self.git([
                "diff-tree",
                "-r",
                "-M",
                "-z",
                "--root",
                "--no-commit-id",
                "--raw",
                "--numstat",
                rev,
            ])?)
            .into_iter()
            .map(|c| c.file)
            .collect();
            versions.push(Version {
                rev: rev.to_string(),
                time: time.trim().parse::<i64>().unwrap_or(0) * 1000,
                authors,
                message: lines.join("\n").trim().to_string(),
                labels: labels
                    .iter()
                    .filter(|l| l.commit == rev)
                    .map(|l| l.name.clone())
                    .collect(),
                files,
            });
        }
        Ok(versions)
    }

    /// Stages the whole work tree into `index` (None = the repository index),
    /// leaving out excluded paths and files above [`MAX_FILE_BYTES`].
    fn stage_all(&self, index: Option<&Path>) -> HistoryResult<()> {
        let large = large_files(&self.work_tree)?;
        self.write_excludes(&large)?;
        if !large.is_empty() {
            // A file that grew too large must leave the index, ignoring alone is not enough.
            let mut command = self.command(index);
            command
                .args(["rm", "--cached", "--quiet", "--ignore-unmatch", "--"])
                .args(&large);
            run(command)?;
        }
        let mut command = self.command(index);
        command.args(["add", "-A"]);
        run(command)?;
        Ok(())
    }

    /// Tree hash of the current work tree as a snapshot would record it.
    fn work_tree_tree(&self) -> HistoryResult<String> {
        let index = self.git_dir.join(DIFF_INDEX);
        let real = self.git_dir.join("index");
        if real.is_file() {
            // Start from the real index so unchanged files need not be hashed again.
            fs::copy(&real, &index)?;
        } else if index.exists() {
            fs::remove_file(&index)?;
        }
        let result = self.stage_all(Some(&index)).and_then(|()| {
            let mut command = self.command(Some(&index));
            command.arg("write-tree");
            run(command).map(trimmed)
        });
        let _ = fs::remove_file(&index);
        result
    }

    fn write_excludes(&self, large: &[String]) -> HistoryResult<()> {
        let mut content =
            String::from("# Quire: never part of the history\n.quire/\n.git/\n.worktrees/\n");
        if !large.is_empty() {
            content.push_str("# Quire: larger than MAX_FILE_BYTES\n");
            for path in large {
                content.push('/');
                content.push_str(&escape_pattern(path));
                content.push('\n');
            }
        }
        let info = self.git_dir.join("info");
        let file = info.join("exclude");
        if fs::read_to_string(&file).ok().as_deref() != Some(content.as_str()) {
            fs::create_dir_all(&info)?;
            fs::write(&file, content)?;
        }
        Ok(())
    }

    /// UTF-8 content of a blob; None if it is not valid UTF-8.
    fn blob_text(&self, blob: &str) -> HistoryResult<Option<String>> {
        Ok(String::from_utf8(self.git(["cat-file", "blob", blob])?).ok())
    }
}

const DEFAULT_MESSAGE: &str = "Automatische Sicherung";
const DEFAULT_AUTHOR: &str = "Quire";
const AUTHOR_TRAILER: &str = "Quire-Author: ";
const LABEL_PREFIX: &str = "quire-label-";
/// Directory names never part of a snapshot (at any depth).
const ALWAYS_EXCLUDED: [&str; 3] = [".quire", ".git", ".worktrees"];
/// Temporary index used to compare against the work tree.
const DIFF_INDEX: &str = "quire-diff.index";

struct Label {
    number: u64,
    tag: String,
    name: String,
    commit: String,
}

struct Change {
    file: ChangedFile,
    old_blob: String,
    new_blob: String,
}

/// `git` with a clean environment and the fixed configuration.
fn base_command() -> Command {
    let mut command = Command::new("git");
    for config in [
        "user.name=Quire",
        "user.email=quire@localhost",
        "core.quotepath=false",
        "core.autocrlf=false",
        "core.safecrlf=false",
        "commit.gpgsign=false",
        "tag.gpgsign=false",
        "tag.forceSignAnnotated=false",
        "log.showSignature=false",
        "gc.autoDetach=false",
    ] {
        command.arg("-c").arg(config);
    }
    for var in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_COMMON_DIR",
        "GIT_NAMESPACE",
        "GIT_AUTHOR_NAME",
        "GIT_AUTHOR_EMAIL",
        "GIT_AUTHOR_DATE",
        "GIT_COMMITTER_NAME",
        "GIT_COMMITTER_EMAIL",
        "GIT_COMMITTER_DATE",
    ] {
        command.env_remove(var);
    }
    command
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: no console window flashing up.
        command.creation_flags(0x0800_0000);
    }
    command
}

fn exec(mut command: Command) -> HistoryResult<Output> {
    command.output().map_err(|e| {
        if e.kind() == ErrorKind::NotFound {
            HistoryError::GitMissing
        } else {
            HistoryError::Io(e)
        }
    })
}

fn run(command: Command) -> HistoryResult<Vec<u8>> {
    let output = exec(command)?;
    if output.status.success() {
        Ok(output.stdout)
    } else {
        Err(git_error(&output))
    }
}

fn git_error(output: &Output) -> HistoryError {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if stderr.is_empty() {
        HistoryError::Git(format!("git fehlgeschlagen ({})", output.status))
    } else {
        HistoryError::Git(stderr)
    }
}

fn prefixed(prefix: &str, path: &Path) -> OsString {
    let mut arg = OsString::from(prefix);
    arg.push(path);
    arg
}

fn absolute(path: &Path) -> std::io::Result<PathBuf> {
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        Ok(std::env::current_dir()?.join(path))
    }
}

fn trimmed(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).trim().to_string()
}

/// Trimmed single-line text without control characters (author and label names).
fn clean_line(text: &str) -> String {
    let line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    line.trim().to_string()
}

/// Trimmed message without control characters and without lines that would
/// be read back as author trailers.
fn clean_message(text: &str) -> String {
    let text: String = text
        .chars()
        .filter(|&c| c == '\n' || !c.is_control())
        .collect();
    let lines: Vec<&str> = text
        .lines()
        .filter(|l| !l.starts_with(AUTHOR_TRAILER))
        .collect();
    lines.join("\n").trim().to_string()
}

/// Project-relative path with `/`, without leading `./` or `/`.
fn normalize_path(path: &str) -> String {
    let path = path.replace('\\', "/");
    let mut path = path.as_str();
    loop {
        if let Some(rest) = path.strip_prefix("./") {
            path = rest;
        } else if let Some(rest) = path.strip_prefix('/') {
            path = rest;
        } else {
            break;
        }
    }
    path.to_string()
}

/// Escapes a path for use as a literal gitignore pattern.
fn escape_pattern(path: &str) -> String {
    let body = path.trim_end_matches(' ');
    let mut out = String::with_capacity(path.len() + 4);
    for c in body.chars() {
        if matches!(c, '\\' | '*' | '?' | '[') {
            out.push('\\');
        }
        out.push(c);
    }
    for _ in body.len()..path.len() {
        out.push_str("\\ ");
    }
    out
}

/// Project-relative paths of all files above [`MAX_FILE_BYTES`], sorted.
fn large_files(root: &Path) -> HistoryResult<Vec<String>> {
    let mut found = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if dir == root => return Err(e.into()),
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            // Non-UTF-8 names cannot be written as exclude rules; git handles them as usual.
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let rel = format!("{prefix}{name}");
            if file_type.is_dir() {
                if !ALWAYS_EXCLUDED.contains(&name.as_str()) {
                    stack.push((entry.path(), format!("{rel}/")));
                }
            } else if file_type.is_file()
                && entry.metadata().is_ok_and(|m| m.len() > MAX_FILE_BYTES)
            {
                found.push(rel);
            }
        }
    }
    found.sort();
    Ok(found)
}

/// Parses `git diff-tree -z --raw --numstat` output.
fn parse_changes(output: &[u8]) -> Vec<Change> {
    let text = String::from_utf8_lossy(output);
    let tokens: Vec<&str> = text.split('\0').collect();
    let token = |i: usize| tokens.get(i).copied().unwrap_or_default().to_string();
    let mut changes = Vec::new();
    let mut stats: HashMap<String, (u32, u32, bool)> = HashMap::new();
    let mut i = 0;
    while i < tokens.len() {
        let current = tokens[i];
        if current.is_empty() {
            i += 1;
        } else if let Some(header) = current.strip_prefix(':') {
            // ":<old mode> <new mode> <old blob> <new blob> <status>" then path(s)
            let fields: Vec<&str> = header.split(' ').collect();
            let letter = fields.get(4).and_then(|s| s.chars().next()).unwrap_or('M');
            let (path, old_path, step) = if matches!(letter, 'R' | 'C') {
                (token(i + 2), Some(token(i + 1)), 3)
            } else {
                (token(i + 1), None, 2)
            };
            let (status, old_path) = match letter {
                'A' => (ChangeStatus::Added, None),
                'D' => (ChangeStatus::Deleted, None),
                'R' => (ChangeStatus::Renamed, old_path),
                'C' => (ChangeStatus::Added, None),
                _ => (ChangeStatus::Modified, None),
            };
            changes.push(Change {
                file: ChangedFile {
                    path,
                    status,
                    old_path,
                    additions: 0,
                    deletions: 0,
                    binary: false,
                },
                old_blob: fields.get(2).copied().unwrap_or_default().to_string(),
                new_blob: fields.get(3).copied().unwrap_or_default().to_string(),
            });
            i += step;
        } else {
            // "<added>\t<deleted>\t<path>", or for renames "<added>\t<deleted>\t" old new
            let mut parts = current.splitn(3, '\t');
            let added = parts.next().unwrap_or_default();
            let deleted = parts.next().unwrap_or_default();
            let path = parts.next().unwrap_or_default();
            let (key, step) = if path.is_empty() {
                (token(i + 2), 3)
            } else {
                (path.to_string(), 1)
            };
            let binary = added == "-" || deleted == "-";
            stats.insert(
                key,
                (
                    added.parse().unwrap_or(0),
                    deleted.parse().unwrap_or(0),
                    binary,
                ),
            );
            i += step;
        }
    }
    for change in &mut changes {
        if let Some(&(additions, deletions, binary)) = stats.get(&change.file.path) {
            change.file.additions = additions;
            change.file.deletions = deletions;
            change.file.binary = binary;
        }
    }
    changes
}
