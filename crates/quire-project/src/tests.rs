use std::sync::mpsc;
use std::time::Instant;

use super::*;

fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for (path, text) in files {
        let abs = dir.path().join(path);
        fs::create_dir_all(abs.parent().unwrap()).unwrap();
        fs::write(abs, text).unwrap();
    }
    dir
}

fn query(pattern: &str) -> SearchQuery {
    SearchQuery {
        pattern: pattern.into(),
        regex: false,
        case_sensitive: false,
        whole_word: false,
        include: None,
    }
}

fn pos(line: u32, character: u32) -> Pos {
    Pos { line, character }
}

fn read(dir: &tempfile::TempDir, path: &str) -> String {
    fs::read_to_string(dir.path().join(path)).unwrap()
}

#[test]
fn list_sorted_with_skip_rules() {
    let dir = project(&[
        ("main.typ", ""),
        ("kapitel/b.typ", ""),
        ("kapitel/a.typ", ""),
        ("bilder/x.png", ""),
        (".hidden", ""),
        (".git/config", ""),
        ("target/out.pdf", ""),
        ("node_modules/pkg/index.js", ""),
        ("build/ignored.pdf", ""),
        (".gitignore", "build/\n*.log\n"),
        ("debug.log", ""),
    ]);
    let entries = list_files(dir.path()).unwrap();
    let got: Vec<(&str, bool)> = entries
        .iter()
        .map(|e| (e.path.as_str(), e.is_dir))
        .collect();
    assert_eq!(
        got,
        vec![
            ("bilder", true),
            ("bilder/x.png", false),
            ("kapitel", true),
            ("kapitel/a.typ", false),
            ("kapitel/b.typ", false),
            ("main.typ", false),
        ]
    );
}

#[test]
fn search_literal_case_insensitive_by_default() {
    let dir = project(&[
        ("main.typ", "Hallo Welt\nhallo (welt)\n"),
        ("bild.png", "hallo"),
    ]);
    let hits = search(dir.path(), &query("hallo")).unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].path, "main.typ");
    assert_eq!(hits[0].range.start, pos(0, 0));
    assert_eq!(hits[0].range.end, pos(0, 5));
    assert_eq!(hits[0].line_text, "Hallo Welt");
    assert_eq!(hits[1].range.start, pos(1, 0));

    // Regex metacharacters are literal without `regex`.
    let hits = search(dir.path(), &query("(welt)")).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].range.start, pos(1, 6));
}

#[test]
fn search_case_sensitive_and_whole_word() {
    let dir = project(&[("a.typ", "Wort wort Wortspiel\n")]);
    let mut q = query("Wort");
    q.case_sensitive = true;
    assert_eq!(search(dir.path(), &q).unwrap().len(), 2);
    q.whole_word = true;
    let hits = search(dir.path(), &q).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].range.start, pos(0, 0));
    q.case_sensitive = false;
    assert_eq!(search(dir.path(), &q).unwrap().len(), 2);
}

#[test]
fn search_regex_and_errors() {
    let dir = project(&[("a.typ", "x = 12\ny = 345\n")]);
    let mut q = query(r"\d+");
    q.regex = true;
    let hits = search(dir.path(), &q).unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[1].range.start, pos(1, 4));
    assert_eq!(hits[1].range.end, pos(1, 7));

    // Anchors work per line.
    q.pattern = "^y".into();
    assert_eq!(search(dir.path(), &q).unwrap().len(), 1);

    q.pattern = "(unclosed".into();
    assert!(matches!(
        search(dir.path(), &q),
        Err(ProjectError::Pattern(_))
    ));
}

#[test]
fn search_include_glob() {
    let dir = project(&[
        ("main.typ", "ziel"),
        ("kapitel/a.typ", "ziel"),
        ("kapitel/b.bib", "ziel"),
    ]);
    let mut q = query("ziel");
    q.include = Some("kapitel/**/*.typ".into());
    let hits = search(dir.path(), &q).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].path, "kapitel/a.typ");
}

#[test]
fn search_utf16_columns_and_multiline_match() {
    let dir = project(&[("a.typ", "Größe 😀 Maß\r\nzweite\n")]);
    let hits = search(dir.path(), &query("maß")).unwrap();
    assert_eq!(hits.len(), 1);
    // "Größe " = 6 UTF-16 units, emoji = 2, space = 1.
    assert_eq!(hits[0].range.start, pos(0, 9));
    assert_eq!(hits[0].range.end, pos(0, 12));
    assert_eq!(hits[0].line_text, "Größe 😀 Maß");

    let mut q = query(r"Maß\s+zweite");
    q.regex = true;
    let hits = search(dir.path(), &q).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].range.end, pos(1, 6));
    assert_eq!(hits[0].line_text, "Größe 😀 Maß");
}

#[test]
fn search_skips_non_utf8() {
    let dir = project(&[("ok.txt", "treffer")]);
    fs::write(dir.path().join("bad.txt"), [0xff, 0xfe, b't', b'r']).unwrap();
    let hits = search(dir.path(), &query("tr")).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].path, "ok.txt");
}

#[test]
fn replace_literal() {
    let dir = project(&[
        ("a.typ", "foo $1 foo\n"),
        ("b.typ", "nichts\n"),
        ("c.png", "foo"),
    ]);
    let summary = replace_all(dir.path(), &query("foo"), "$1bar", None).unwrap();
    assert_eq!(summary.files_changed, 1);
    assert_eq!(summary.replacements, 2);
    assert_eq!(summary.changed_paths, vec!["a.typ".to_string()]);
    assert_eq!(read(&dir, "a.typ"), "$1bar $1 $1bar\n");
    assert_eq!(read(&dir, "c.png"), "foo");
    // No temp files are left behind.
    let names: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names.len(), 3);
}

#[test]
fn replace_regex_with_groups() {
    let dir = project(&[("a.typ", "Abb. 1 und Abb. 22\n")]);
    let mut q = query(r"Abb\. (\d+)");
    q.regex = true;
    let summary = replace_all(dir.path(), &q, "@fig$1", None).unwrap();
    assert_eq!(summary.replacements, 2);
    assert_eq!(read(&dir, "a.typ"), "@fig1 und @fig22\n");

    q.pattern = "[".into();
    assert!(matches!(
        replace_all(dir.path(), &q, "", None),
        Err(ProjectError::Pattern(_))
    ));
}

#[test]
fn replace_only_given_paths() {
    let dir = project(&[("a.typ", "alt"), ("sub/b.typ", "alt"), ("c.typ", "alt")]);
    let only = vec!["sub/b.typ".to_string(), "c.typ".to_string()];
    let summary = replace_all(dir.path(), &query("alt"), "neu", Some(&only)).unwrap();
    assert_eq!(summary.files_changed, 2);
    assert_eq!(
        summary.changed_paths,
        vec!["c.typ".to_string(), "sub/b.typ".to_string()]
    );
    assert_eq!(read(&dir, "a.typ"), "alt");
    assert_eq!(read(&dir, "sub/b.typ"), "neu");
    assert_eq!(read(&dir, "c.typ"), "neu");
}

/// Waits until `path` was reported, collecting whether any matching batch
/// had `structure_changed`.
fn wait_for(rx: &mpsc::Receiver<FilesChanged>, path: &str) -> Option<bool> {
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut structure = false;
    loop {
        let left = deadline.checked_duration_since(Instant::now())?;
        let event = rx.recv_timeout(left).ok()?;
        if event.paths.iter().any(|p| p == path) {
            structure |= event.structure_changed;
            return Some(structure);
        }
    }
}

#[test]
fn watcher_reports_created_and_modified_files() {
    let dir = project(&[("alt.typ", "a"), (".git/HEAD", "x")]);
    let (tx, rx) = mpsc::channel();
    let _watcher = ProjectWatcher::new(dir.path(), move |e| {
        let _ = tx.send(e);
    })
    .unwrap();
    // Give the OS backend (FSEvents on macOS) a moment to start.
    std::thread::sleep(Duration::from_millis(300));

    fs::write(dir.path().join("neu.typ"), "neu").unwrap();
    let structure = wait_for(&rx, "neu.typ").expect("created file not reported");
    assert!(structure, "creation must be a structure change");

    // Let the creation batch settle before modifying.
    std::thread::sleep(Duration::from_millis(300));
    while rx.try_recv().is_ok() {}
    fs::write(dir.path().join("alt.typ"), "b").unwrap();
    assert!(
        wait_for(&rx, "alt.typ").is_some(),
        "modified file not reported"
    );

    // Hidden paths are never reported.
    fs::write(dir.path().join(".git/HEAD"), "y").unwrap();
    std::thread::sleep(Duration::from_millis(500));
    while let Ok(event) = rx.try_recv() {
        assert!(
            event.paths.iter().all(|p| !p.starts_with(".git")),
            "{event:?}"
        );
    }
}
