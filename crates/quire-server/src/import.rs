//! Imports a local project into hosted storage and indexes its saved reviews.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use sqlx::PgPool;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{Doc, Map, Transact, Update};

use crate::config::Limits;
use crate::events::EventHub;
use crate::projects::{MAIN_FILE, import_name, reserve_import};
use crate::review_index::{self, ReviewIndexer, Snapshot};
use crate::storage::{BlobStore, check_path};

struct File {
    path: String,
    bytes: u64,
}

#[derive(Default)]
struct Tree {
    dirs: Vec<String>,
    files: Vec<File>,
}

pub struct Plan {
    root: PathBuf,
    name: String,
    main: String,
    files: Vec<File>,
    bytes: i64,
    metadata: Tree,
    reviews: Vec<(String, bool, Snapshot)>,
    commits: u64,
    skipped: Vec<String>,
}

impl Plan {
    /// Reads the source and validates the import without opening the database or writing files.
    pub fn scan(
        folder: &Path,
        name: Option<&str>,
        main: Option<&str>,
        limits: &Limits,
    ) -> Result<Self, String> {
        if !fs::symlink_metadata(folder)
            .map_err(|e| at(folder, e))?
            .is_dir()
        {
            return Err(format!("expected a project folder: {}", folder.display()));
        }
        let root = folder.canonicalize().map_err(|e| at(folder, e))?;
        let name = import_name(
            name.or_else(|| root.file_name().and_then(|n| n.to_str()))
                .ok_or("project folder has no UTF-8 name; use --name")?,
        )
        .map_err(|e| e.message)?;
        let mut skipped = Vec::new();
        let mut project = Tree::default();
        walk(&root, "", true, &mut project, &mut skipped)?;
        let mut metadata = Tree::default();
        scan_metadata(&root, &mut metadata, &mut skipped)?;
        let bytes = project_bytes(&project.files, limits)?;
        let main = select_main(&project.files, main)?;
        let states: HashMap<_, _> = metadata
            .files
            .iter()
            .map(|f| (f.path.as_str(), f))
            .collect();
        let reviews = project
            .files
            .iter()
            .filter(|file| quire_collab::is_text_doc(&file.path))
            .filter_map(|file| {
                let state = format!(".quire/collab/{}.ydoc", file.path);
                states
                    .get(state.as_str())
                    .map(|state| load_review(&root, state, &file.path))
            })
            .collect::<Result<_, _>>()?;
        let commits = if metadata.dirs.iter().any(|d| d == ".quire/history.git") {
            history_commits(&root.join(".quire/history.git"))?
        } else {
            0
        };
        skipped.sort();
        Ok(Self {
            root,
            name,
            main,
            files: project.files,
            bytes,
            metadata,
            reviews,
            commits,
            skipped,
        })
    }

    pub fn report(&self, owner: &str) -> String {
        let mut report = format!(
            "Would import {:?} for {owner} (main: {})\n{} files, {} bytes, {} documents with review data, {} history commits\n",
            self.name,
            self.main,
            self.files.len(),
            self.bytes,
            self.reviews
                .iter()
                .filter(|(_, has_review, _)| *has_review)
                .count(),
            self.commits,
        );
        for file in &self.files {
            let _ = writeln!(report, "  {:?} ({} bytes)", file.path, file.bytes);
        }
        for (path, has_review, _) in &self.reviews {
            if *has_review {
                let _ = writeln!(report, "  Review: {path:?}");
            }
        }
        self.report_skips(&mut report);
        report
    }

    fn report_skips(&self, report: &mut String) {
        for path in &self.skipped {
            let _ = writeln!(report, "  Skipped: {path:?}");
        }
    }

    /// Publishes an import after the blobs and review index are ready.
    pub async fn execute(
        self,
        db: &PgPool,
        blobs: Arc<dyn BlobStore>,
        email: &str,
        limits: &Limits,
    ) -> Result<(Uuid, String), String> {
        let id = Uuid::new_v4();
        let owner = reserve_import(
            db,
            id,
            email,
            &self.name,
            &self.main,
            self.bytes,
            limits.max_projects_per_user,
        )
        .await
        .map_err(|e| e.message)?;
        let store = blobs.clone();
        let staged = tokio::task::spawn_blocking(move || {
            store.create_project(id).map_err(|e| e.to_string())?;
            if let Err(error) = self.copy(&*store, id) {
                return Err(discard(&*store, id, error));
            }
            Ok(self)
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string()));

        let result = match staged {
            Ok(mut plan) => match plan.publish(db, id, owner).await {
                Ok(()) => {
                    let mut summary = format!(
                        "Imported {:?} for {email}: {} files, {} bytes, {} history commits\n",
                        plan.name,
                        plan.files.len(),
                        plan.bytes,
                        plan.commits,
                    );
                    plan.report_skips(&mut summary);
                    return Ok((id, summary));
                }
                Err(error) => {
                    tokio::task::spawn_blocking(move || discard(&*blobs, id, error.to_string()))
                        .await
                        .unwrap_or_else(|e| e.to_string())
                }
            },
            Err(error) => error,
        };
        if let Err(cleanup) = sqlx::query("DELETE FROM projects WHERE id = $1")
            .bind(id)
            .execute(db)
            .await
        {
            return Err(format!(
                "{result}; could not remove incomplete project {id}: {cleanup}"
            ));
        }
        Err(result)
    }

    fn copy(&self, blobs: &dyn BlobStore, id: Uuid) -> Result<(), String> {
        let root = blobs
            .local_dir(id)
            .ok_or("project storage has no local folder")?;
        for file in &self.files {
            let bytes = read_file(&self.root, file)?;
            blobs
                .write(id, &file.path, &bytes)
                .map_err(|e| at(Path::new(&file.path), e))?;
        }
        for dir in &self.metadata.dirs {
            let dest = root.join(dir);
            fs::create_dir_all(&dest).map_err(|e| at(&dest, e))?;
        }
        for file in &self.metadata.files {
            let source = self.root.join(&file.path);
            let dest = root.join(&file.path);
            let mut input = open_file(&source)?.take(file.bytes.saturating_add(1));
            let mut output = fs::File::create(&dest).map_err(|e| at(&dest, e))?;
            let copied = io::copy(&mut input, &mut output).map_err(|e| at(&source, e))?;
            if copied != file.bytes {
                return Err(at(&source, "file size changed during import"));
            }
        }
        Ok(())
    }

    async fn publish(&mut self, db: &PgPool, id: Uuid, owner: Uuid) -> Result<(), sqlx::Error> {
        let index = ReviewIndexer::new(db.clone(), Arc::new(EventHub::new()));
        // The indexer's time window includes recent imports. With membership still empty,
        // even recently written mentions and replies have no notification recipients.
        for (path, _, snap) in self.reviews.drain(..) {
            index.index(id, &path, snap).await?;
        }
        let mut tx = db.begin().await?;
        sqlx::query(
            "INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'owner')",
        )
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
        crate::db::audit(
            &mut *tx,
            Some(owner),
            Some(id),
            "project.import",
            serde_json::json!({ "name": self.name, "main": self.main, "files": self.files.len() }),
        )
        .await?;
        tx.commit().await
    }
}

fn at(path: &Path, error: impl std::fmt::Display) -> String {
    format!("{}: {error}", path.display())
}

fn discard(blobs: &dyn BlobStore, id: Uuid, error: String) -> String {
    match blobs.delete_project(id) {
        Ok(()) => error,
        Err(cleanup) => format!("{error}; could not discard files for {id}: {cleanup}"),
    }
}

fn open_file(path: &Path) -> Result<fs::File, String> {
    if !fs::symlink_metadata(path)
        .map_err(|e| at(path, e))?
        .is_file()
    {
        return Err(at(path, "expected a regular file"));
    }
    fs::File::open(path).map_err(|e| at(path, e))
}

fn read_file(root: &Path, file: &File) -> Result<Vec<u8>, String> {
    let path = root.join(&file.path);
    let mut bytes = Vec::new();
    open_file(&path)?
        .take(file.bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| at(&path, e))?;
    if bytes.len() as u64 != file.bytes {
        return Err(at(&path, "file size changed during import"));
    }
    Ok(bytes)
}

fn walk(
    root: &Path,
    dir: &str,
    project: bool,
    tree: &mut Tree,
    skipped: &mut Vec<String>,
) -> Result<(), String> {
    let abs = root.join(dir);
    let mut entries = fs::read_dir(&abs)
        .and_then(|entries| entries.collect::<io::Result<Vec<_>>>())
        .map_err(|e| at(&abs, e))?;
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        let name = entry.file_name();
        let kind = entry.file_type().map_err(|e| at(&entry.path(), e))?;
        let relative = Path::new(dir).join(&name);
        if project && dir.is_empty() && name == ".quire" {
            continue;
        }
        if kind.is_symlink()
            || matches!(
                name.to_str(),
                Some(".git" | ".DS_Store" | "node_modules" | "target")
            )
            || !(kind.is_dir() || kind.is_file())
        {
            skipped.push(relative.to_string_lossy().into_owned());
            continue;
        }
        let path = relative
            .to_str()
            .ok_or_else(|| at(&relative, "path is not UTF-8"))?;
        if project {
            check_path(path).map_err(|e| e.message)?;
        }
        if kind.is_dir() {
            tree.dirs.push(path.to_owned());
            walk(root, path, project, tree, skipped)?;
        } else {
            let bytes = entry.metadata().map_err(|e| at(&entry.path(), e))?.len();
            tree.files.push(File {
                path: path.to_owned(),
                bytes,
            });
        }
    }
    Ok(())
}

fn scan_metadata(root: &Path, tree: &mut Tree, skipped: &mut Vec<String>) -> Result<(), String> {
    let dir = root.join(".quire");
    match fs::symlink_metadata(&dir) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            skipped.push(".quire".into());
            return Ok(());
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(at(&dir, e)),
    }
    for entry in fs::read_dir(&dir).map_err(|e| at(&dir, e))? {
        let entry = entry.map_err(|e| at(&dir, e))?;
        let name = entry.file_name();
        let path = format!(".quire/{}", name.to_string_lossy());
        if matches!(name.to_str(), Some("collab" | "history.git"))
            && entry
                .file_type()
                .map_err(|e| at(&entry.path(), e))?
                .is_dir()
        {
            tree.dirs.push(path.clone());
            walk(root, &path, false, tree, skipped)?;
        } else {
            skipped.push(path);
        }
    }
    Ok(())
}

fn project_bytes(files: &[File], limits: &Limits) -> Result<i64, String> {
    let mut total = 0u64;
    for file in files {
        if file.bytes > limits.max_file_bytes {
            return Err(format!(
                "{:?}: file exceeds {} bytes",
                file.path, limits.max_file_bytes
            ));
        }
        total = total
            .checked_add(file.bytes)
            .ok_or("project size overflow")?;
        for (kind, max) in [
            ("project", limits.max_project_bytes),
            ("upload", limits.max_upload_bytes),
        ] {
            if total > max {
                return Err(format!("{kind} exceeds {max} bytes"));
            }
        }
    }
    i64::try_from(total).map_err(|e| e.to_string())
}

fn select_main(files: &[File], main: Option<&str>) -> Result<String, String> {
    if let Some(main) = main {
        check_path(main).map_err(|e| e.message)?;
        if files.iter().any(|file| file.path == main) {
            return Ok(main.to_owned());
        }
        return Err(format!("main file is missing: {main:?}"));
    }
    if files.iter().any(|file| file.path == MAIN_FILE) {
        return Ok(MAIN_FILE.into());
    }
    files
        .iter()
        .filter(|file| {
            Path::new(&file.path)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("typ"))
        })
        .map(|file| &file.path)
        .min()
        .cloned()
        .ok_or_else(|| "no .typ file found; specify --main".into())
}

fn load_review(root: &Path, state: &File, path: &str) -> Result<(String, bool, Snapshot), String> {
    let bytes = read_file(root, state)?;
    let update = Update::decode_v1(&bytes).map_err(|e| at(Path::new(&state.path), e))?;
    let doc = Doc::new();
    let review = doc.get_or_insert_map(review_index::REVIEW_KEY);
    let replies = doc.get_or_insert_map(review_index::REPLIES_KEY);
    doc.transact_mut()
        .apply_update(update)
        .map_err(|e| at(Path::new(&state.path), e))?;
    let txn = doc.transact();
    let has_review = review.len(&txn) > 0 || replies.len(&txn) > 0;
    drop(txn);
    Ok((path.to_owned(), has_review, review_index::snapshot(&doc)))
}

fn history_commits(dir: &Path) -> Result<u64, String> {
    // History::open writes its excludes file. Ask Git directly to keep the scan read-only.
    let mut git = Command::new("git");
    git.arg("--git-dir").arg(dir).env("GIT_OPTIONAL_LOCKS", "0");
    let head = git
        .args(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
        .output()
        .map_err(|e| at(dir, e))?;
    if head.status.code() == Some(1) {
        return Ok(0);
    }
    if !head.status.success() {
        return Err(at(dir, String::from_utf8_lossy(&head.stderr).trim()));
    }
    let count = Command::new("git")
        .arg("--git-dir")
        .arg(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["rev-list", "--count", "HEAD"])
        .output()
        .map_err(|e| at(dir, e))?;
    if !count.status.success() {
        return Err(at(dir, String::from_utf8_lossy(&count.stderr).trim()));
    }
    String::from_utf8_lossy(&count.stdout)
        .trim()
        .parse()
        .map_err(|e| at(dir, e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::ReadTxn;

    #[test]
    fn walk_skips_unwanted_entries_and_checks_paths() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        for dir in [
            ".git",
            "assets",
            "assets/node_modules",
            "assets/target",
            ".quire",
        ] {
            fs::create_dir(root.join(dir)).unwrap();
        }
        for file in [
            ".DS_Store",
            "assets/photo.png",
            "main.typ",
            ".quire/server.json",
            ".git/config",
        ] {
            fs::write(root.join(file), "content").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink("main.typ", root.join("linked.typ")).unwrap();

        let plan = Plan::scan(root, None, None, &Limits::default()).unwrap();
        assert_eq!(plan.main, "main.typ");
        assert_eq!(plan.bytes, 14);
        assert_eq!(
            plan.files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["assets/photo.png", "main.typ"]
        );
        for path in [
            ".git",
            ".DS_Store",
            "assets/node_modules",
            "assets/target",
            ".quire/server.json",
        ] {
            assert!(plan.skipped.contains(&path.to_owned()), "{path}");
        }
        #[cfg(unix)]
        assert!(plan.skipped.contains(&"linked.typ".into()));
        assert!(
            Plan::scan(root, None, Some("../main.typ"), &Limits::default())
                .err()
                .unwrap()
                .contains("bad path")
        );
        assert!(
            Plan::scan(root, None, Some("absent.typ"), &Limits::default())
                .err()
                .unwrap()
                .contains("main file is missing")
        );
        fs::write(root.join("bad:name.typ"), "").unwrap();
        assert!(
            Plan::scan(root, None, None, &Limits::default())
                .err()
                .unwrap()
                .contains("bad path: bad:name.typ")
        );
    }

    #[test]
    fn walk_enforces_file_project_and_upload_limits() {
        let folder = tempfile::tempdir().unwrap();
        for file in ["a.typ", "b.typ"] {
            fs::write(folder.path().join(file), "1234").unwrap();
        }
        for (file, project, upload, expected) in
            [(3, 8, 8, "file"), (4, 7, 8, "project"), (4, 8, 7, "upload")]
        {
            let limits = Limits {
                max_file_bytes: file,
                max_project_bytes: project,
                max_upload_bytes: upload,
                ..Limits::default()
            };
            let error = Plan::scan(folder.path(), None, None, &limits)
                .err()
                .unwrap();
            assert!(error.contains(&format!("{expected} exceeds")), "{error}");
        }
        let limits = Limits {
            max_file_bytes: 4,
            max_project_bytes: 8,
            max_upload_bytes: 8,
            ..Limits::default()
        };
        assert_eq!(
            Plan::scan(folder.path(), None, None, &limits).unwrap().main,
            "a.typ"
        );
    }

    #[test]
    fn dry_run_reports_files_suggestions_skips_and_history() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        fs::write(root.join("paper.typ"), "= Paper").unwrap();
        fs::write(root.join(".DS_Store"), "").unwrap();
        let collab = root.join(".quire/collab");
        fs::create_dir_all(&collab).unwrap();
        let doc = Doc::new();
        doc.get_or_insert_map("review").insert(
            &mut doc.transact_mut(),
            "suggestion",
            yrs::Any::from_json(r#"{"kind":"suggestion"}"#).unwrap(),
        );
        fs::write(
            collab.join("paper.typ.ydoc"),
            doc.transact()
                .encode_state_as_update_v1(&yrs::StateVector::default()),
        )
        .unwrap();
        let history_dir = root.join(".quire/history.git");
        let history = quire_collab::History::open(root, &history_dir).unwrap();
        history.snapshot("First version", &[]).unwrap().unwrap();
        let excludes = history_dir.join("info/exclude");
        fs::write(&excludes, "# sentinel\n").unwrap();

        let plan = Plan::scan(root, Some("Paper"), None, &Limits::default()).unwrap();
        let report = plan.report("owner@example.org");
        assert!(report.contains("Would import \"Paper\" for owner@example.org (main: paper.typ)"));
        assert!(
            report.contains("1 files, 7 bytes, 1 documents with review data, 1 history commits")
        );
        assert!(report.contains("\"paper.typ\" (7 bytes)"));
        assert!(report.contains("Review: \"paper.typ\""));
        assert!(report.contains("Skipped: \".DS_Store\""));
        assert_eq!(fs::read_to_string(excludes).unwrap(), "# sentinel\n");
    }
}
