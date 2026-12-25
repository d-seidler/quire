//! Integration tests with temporary projects (needs `git` on PATH).

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use quire_history::{ChangeStatus, History, HistoryError};
use tempfile::TempDir;

struct Project {
    _dir: TempDir,
    root: PathBuf,
    history: History,
}

/// A project folder with spaces and umlauts in its path.
fn project() -> Project {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("Mein Projekt ä");
    fs::create_dir_all(&root).unwrap();
    let history = History::open(&root, &root.join(".quire").join("history.git")).unwrap();
    Project {
        _dir: dir,
        root,
        history,
    }
}

impl Project {
    fn write(&self, rel: &str, content: impl AsRef<[u8]>) {
        let path = self.root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn snap(&self, message: &str) -> String {
        self.history
            .snapshot(message, &[])
            .unwrap()
            .expect("something changed")
            .rev
    }
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

/// Plain git in `dir`, for checking the user's own repository.
fn user_git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@localhost",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

const LONG_TEXT: &str =
    "= Einleitung\n\nZeile eins\nZeile zwei\nZeile drei\nZeile vier\nZeile fünf\nZeile sechs\n";

#[test]
fn open_creates_and_reuses_without_project_git() {
    let p = project();
    let git_dir = p.root.join(".quire").join("history.git");
    assert!(git_dir.join("HEAD").is_file());
    assert!(!p.root.join(".git").exists());
    let exclude = fs::read_to_string(git_dir.join("info").join("exclude")).unwrap();
    assert!(exclude.contains(".quire/") && exclude.contains(".worktrees/"));

    p.write("main.typ", "Hallo");
    let rev = p.snap("Erste");
    let again = History::open(&p.root, &git_dir).unwrap();
    let list = again.list(10, None).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].rev, rev);
    assert_eq!(rev.len(), 40);
    assert!(!p.root.join(".git").exists());
}

#[test]
fn snapshot_records_authors_and_files() {
    let p = project();
    assert!(p.history.list(10, None).unwrap().is_empty());
    assert!(
        p.history.snapshot("", &[]).unwrap().is_none(),
        "empty project"
    );

    p.write("main.typ", "Hallo\nWelt\n");
    p.write("Bilder/über bild.png", [0u8, 159, 146, 150, 0, 1, 2]);
    p.write(".quire/state.json", "{}");
    p.write(".worktrees/x/a.typ", "x");
    let version = p
        .history
        .snapshot("", &names(&["Anna Ä", "Ben"]))
        .unwrap()
        .unwrap();
    assert_eq!(version.authors, names(&["Anna Ä", "Ben"]));
    assert_eq!(version.message, "Automatische Sicherung");
    assert!(version.labels.is_empty());
    assert!(version.time > 1_600_000_000_000);
    let paths: Vec<&str> = version.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, ["Bilder/über bild.png", "main.typ"]);
    let main = &version.files[1];
    assert_eq!(
        (main.status, main.additions, main.deletions, main.binary),
        (ChangeStatus::Added, 2, 0, false)
    );
    let image = &version.files[0];
    assert!(image.binary);
    assert_eq!((image.additions, image.deletions), (0, 0));

    assert!(
        p.history.snapshot("egal", &[]).unwrap().is_none(),
        "nothing changed"
    );
    p.write(".quire/state.json", "{\"a\":1}");
    assert!(
        p.history.snapshot("", &[]).unwrap().is_none(),
        ".quire/ is never committed"
    );

    p.write("main.typ", "Hallo\nWelt!\n");
    let second = p
        .history
        .snapshot("Kapitel 1 überarbeitet", &[])
        .unwrap()
        .unwrap();
    assert_eq!(second.authors, names(&["Quire"]));
    assert_eq!(second.message, "Kapitel 1 überarbeitet");
    assert_eq!(second.files.len(), 1);
    let changed = &second.files[0];
    assert_eq!(
        (changed.status, changed.additions, changed.deletions),
        (ChangeStatus::Modified, 1, 1)
    );
}

#[test]
fn large_files_are_left_out() {
    let p = project();
    p.write("klein.typ", "klein");
    p.write("riesig.bin", vec![7u8; 60 * 1024 * 1024]);
    let version = p.history.snapshot("", &[]).unwrap().unwrap();
    let paths: Vec<&str> = version.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, ["klein.typ"]);
    assert_eq!(p.history.file_at(&version.rev, "riesig.bin").unwrap(), None);
    assert!(p.history.diff(&version.rev, None, None).unwrap().is_empty());
    assert!(p.history.snapshot("", &[]).unwrap().is_none());

    // A tracked file that grows too large leaves the history.
    p.write("wird gross.bin", "klein");
    let rev = p.snap("");
    p.write("wird gross.bin", vec![1u8; 51 * 1024 * 1024]);
    let version = p.history.snapshot("", &[]).unwrap().unwrap();
    assert_eq!(version.files[0].status, ChangeStatus::Deleted);
    assert_eq!(
        p.history
            .file_at(&rev, "wird gross.bin")
            .unwrap()
            .as_deref(),
        Some(&b"klein"[..])
    );
}

#[test]
fn existing_project_git_stays_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("projekt");
    fs::create_dir_all(&root).unwrap();
    user_git(&root, &["init", "--quiet"]);
    fs::write(root.join("main.typ"), "eins").unwrap();
    user_git(&root, &["add", "main.typ"]);
    user_git(&root, &["commit", "--quiet", "-m", "user"]);
    fs::write(root.join("main.typ"), "zwei").unwrap();
    fs::write(root.join("neu.typ"), "neu").unwrap();
    let head = user_git(&root, &["rev-parse", "HEAD"]);
    let status = user_git(&root, &["status", "--porcelain"]);
    let refs = user_git(&root, &["for-each-ref"]);

    let history = History::open(&root, &root.join(".quire").join("history.git")).unwrap();
    let version = history.snapshot("", &[]).unwrap().unwrap();
    assert!(version.files.iter().all(|f| !f.path.starts_with(".git")));
    assert_eq!(version.files.len(), 2);
    history.label(&version.rev, "Test").unwrap();

    assert_eq!(user_git(&root, &["rev-parse", "HEAD"]), head);
    assert_eq!(user_git(&root, &["for-each-ref"]), refs);
    // `.quire/` shows up as untracked for the user, everything else is as before.
    let after = user_git(&root, &["status", "--porcelain"]);
    let after: String = after
        .lines()
        .filter(|l| !l.contains(".quire"))
        .map(|l| format!("{l}\n"))
        .collect();
    assert_eq!(after, status);
}

#[test]
fn list_is_newest_first_with_paging() {
    let p = project();
    let mut revs = Vec::new();
    for i in 0..5 {
        p.write("main.typ", format!("Stand {i}"));
        revs.push(p.snap(&format!("Stand {i}")));
    }
    let all = p.history.list(10, None).unwrap();
    let messages: Vec<&str> = all.iter().map(|v| v.message.as_str()).collect();
    assert_eq!(
        messages,
        ["Stand 4", "Stand 3", "Stand 2", "Stand 1", "Stand 0"]
    );

    let first = p.history.list(2, None).unwrap();
    assert_eq!(
        first.iter().map(|v| &v.rev).collect::<Vec<_>>(),
        [&revs[4], &revs[3]]
    );
    let next = p.history.list(2, Some(&first[1].rev)).unwrap();
    assert_eq!(
        next.iter().map(|v| &v.rev).collect::<Vec<_>>(),
        [&revs[2], &revs[1]]
    );
    let last = p.history.list(2, Some(&next[1].rev[..10])).unwrap();
    assert_eq!(last.iter().map(|v| &v.rev).collect::<Vec<_>>(), [&revs[0]]);
    assert!(p.history.list(2, Some(&revs[0])).unwrap().is_empty());
    assert!(p.history.list(0, None).unwrap().is_empty());
    assert!(matches!(
        p.history.list(2, Some("gibtsnicht")),
        Err(HistoryError::UnknownRevision(_))
    ));
}

#[test]
fn labels_with_spaces_and_umlauts() {
    let p = project();
    p.write("main.typ", "eins");
    let first = p.snap("");
    p.write("main.typ", "zwei");
    let second = p.snap("");

    p.history.label(&first, "Abgabe an Betreuer").unwrap();
    p.history.label(&first, "Größere Überarbeitung").unwrap();
    p.history.label(&first, "Größere Überarbeitung").unwrap();
    p.history.label(&second[..8], "Endfassung").unwrap();
    p.history.label(&second, "Abgabe an Betreuer").unwrap();

    let v = p.history.version(&first).unwrap();
    assert_eq!(
        v.labels,
        names(&["Abgabe an Betreuer", "Größere Überarbeitung"])
    );
    assert_eq!(
        p.history.version("Größere Überarbeitung").unwrap().rev,
        first
    );
    assert_eq!(p.history.version("Endfassung").unwrap().rev, second);
    // A shared name refers to the newest labelled version.
    assert_eq!(p.history.version("Abgabe an Betreuer").unwrap().rev, second);

    p.history
        .remove_label(&first, "Abgabe an Betreuer")
        .unwrap();
    p.history.remove_label(&first, "gab es nie").unwrap();
    assert_eq!(
        p.history.version(&first).unwrap().labels,
        names(&["Größere Überarbeitung"])
    );
    let list = p.history.list(10, None).unwrap();
    assert_eq!(list[0].labels, names(&["Endfassung", "Abgabe an Betreuer"]));

    assert!(p.history.label(&first, "  ").is_err());
    assert!(matches!(
        p.history.version("unbekannt"),
        Err(HistoryError::UnknownRevision(_))
    ));
    assert!(matches!(
        p.history.label("--all", "x"),
        Err(HistoryError::UnknownRevision(_))
    ));
}

#[test]
fn file_at_existing_and_missing() {
    let p = project();
    p.write("kapitel/eins ü.typ", "alt");
    let first = p.snap("");
    p.write("kapitel/eins ü.typ", "neu");
    p.write("zwei.typ", "zwei");
    let second = p.snap("");

    assert_eq!(
        p.history
            .file_at(&first, "kapitel/eins ü.typ")
            .unwrap()
            .as_deref(),
        Some(&b"alt"[..])
    );
    assert_eq!(
        p.history
            .file_at(&second[..7], "kapitel/eins ü.typ")
            .unwrap()
            .as_deref(),
        Some(&b"neu"[..])
    );
    assert_eq!(p.history.file_at(&first, "zwei.typ").unwrap(), None);
    assert_eq!(p.history.file_at(&first, "kapitel").unwrap(), None);
    assert_eq!(p.history.file_at(&first, "kapitel/*").unwrap(), None);
    assert!(matches!(
        p.history.file_at("abcdef12", "zwei.typ"),
        Err(HistoryError::UnknownRevision(_))
    ));
}

#[test]
fn diff_between_revisions() {
    let p = project();
    p.write("a.typ", "a1\n");
    p.write("weg.typ", "weg\n");
    p.write("alt name.typ", LONG_TEXT);
    p.write("bild.png", [0u8, 1, 2, 255, 254]);
    let first = p.snap("");

    p.write("a.typ", "a2\n");
    fs::remove_file(p.root.join("weg.typ")).unwrap();
    fs::rename(p.root.join("alt name.typ"), p.root.join("neuer Näme.typ")).unwrap();
    p.write("dazu.typ", "dazu\n");
    p.write("bild.png", [0u8, 1, 2, 255, 253, 7]);
    let second = p.history.snapshot("", &[]).unwrap().unwrap();

    let renamed = second
        .files
        .iter()
        .find(|f| f.status == ChangeStatus::Renamed)
        .unwrap();
    assert_eq!(renamed.path, "neuer Näme.typ");
    assert_eq!(renamed.old_path.as_deref(), Some("alt name.typ"));

    let diffs = p.history.diff(&first, Some(&second.rev), None).unwrap();
    let find = |path: &str| {
        diffs
            .iter()
            .find(|d| d.path == path)
            .unwrap_or_else(|| panic!("{path} missing"))
    };
    assert_eq!(diffs.len(), 5);

    let a = find("a.typ");
    assert_eq!(a.status, ChangeStatus::Modified);
    assert_eq!(
        (a.old_text.as_deref(), a.new_text.as_deref()),
        (Some("a1\n"), Some("a2\n"))
    );
    let gone = find("weg.typ");
    assert_eq!(
        (
            gone.status,
            gone.old_text.as_deref(),
            gone.new_text.as_deref()
        ),
        (ChangeStatus::Deleted, Some("weg\n"), None)
    );
    let added = find("dazu.typ");
    assert_eq!(
        (
            added.status,
            added.old_text.as_deref(),
            added.new_text.as_deref()
        ),
        (ChangeStatus::Added, None, Some("dazu\n"))
    );
    let moved = find("neuer Näme.typ");
    assert_eq!(moved.status, ChangeStatus::Renamed);
    assert_eq!(moved.old_path.as_deref(), Some("alt name.typ"));
    assert_eq!(moved.new_text.as_deref(), Some(LONG_TEXT));
    let image = find("bild.png");
    assert!(image.binary);
    assert_eq!(
        (image.old_text.as_ref(), image.new_text.as_ref()),
        (None, None)
    );

    // Path filter, also by the old name of a renamed file.
    let only = p
        .history
        .diff(&first, Some(&second.rev), Some("a.typ"))
        .unwrap();
    assert_eq!(only.len(), 1);
    let by_old = p
        .history
        .diff(&first, Some(&second.rev), Some("alt name.typ"))
        .unwrap();
    assert_eq!(by_old.len(), 1);
    assert_eq!(by_old[0].path, "neuer Näme.typ");

    assert!(
        p.history
            .diff(&second.rev, Some(&second.rev), None)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn diff_against_work_tree() {
    let p = project();
    p.write("main.typ", "alt\n");
    p.write("bleibt.typ", "gleich\n");
    let rev = p.snap("");
    p.history.label(&rev, "Stand vor Änderung").unwrap();

    assert!(p.history.diff(&rev, None, None).unwrap().is_empty());

    p.write("main.typ", "neu\n");
    p.write("ungesichert ö.typ", "frisch\n");
    p.write("latin1.txt", [0x47u8, 0x72, 0xf6, 0xdf, 0x65]);
    p.write(".quire/cache.json", "{}");
    let diffs = p.history.diff("Stand vor Änderung", None, None).unwrap();
    let paths: Vec<&str> = diffs.iter().map(|d| d.path.as_str()).collect();
    assert_eq!(paths, ["latin1.txt", "main.typ", "ungesichert ö.typ"]);
    assert_eq!(diffs[1].old_text.as_deref(), Some("alt\n"));
    assert_eq!(diffs[1].new_text.as_deref(), Some("neu\n"));
    assert!(diffs[0].binary, "non-UTF-8 counts as binary");
    assert_eq!(diffs[0].new_text, None);
    assert_eq!(diffs[2].status, ChangeStatus::Added);

    let only = p
        .history
        .diff(&rev, None, Some("ungesichert ö.typ"))
        .unwrap();
    assert_eq!(only.len(), 1);
    assert_eq!(only[0].new_text.as_deref(), Some("frisch\n"));

    // Comparing does not snapshot: the work tree changes are still pending.
    assert_eq!(p.history.list(10, None).unwrap().len(), 1);
    let next = p.history.snapshot("", &[]).unwrap().unwrap();
    assert_eq!(next.files.len(), 3);
    assert!(
        !p.root
            .join(".quire")
            .join("history.git")
            .join("quire-diff.index")
            .exists()
    );
}

#[test]
fn concurrent_snapshots_from_clones() {
    let p = project();
    let handles: Vec<_> = (0..4)
        .map(|i| {
            let history = p.history.clone();
            let root = p.root.clone();
            std::thread::spawn(move || {
                fs::write(root.join(format!("datei {i}.typ")), format!("{i}")).unwrap();
                history.snapshot("", &[]).unwrap();
                history.list(10, None).unwrap();
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
    assert!(p.history.snapshot("", &[]).unwrap().is_none());
    let files: usize = p
        .history
        .list(10, None)
        .unwrap()
        .iter()
        .map(|v| v.files.len())
        .sum();
    assert_eq!(files, 4);
}
