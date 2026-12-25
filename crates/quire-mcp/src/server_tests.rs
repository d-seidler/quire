//! Tests of the tool bodies against a fake host.

use std::sync::Mutex;

use quire_core::types::{Pos, TextRange};

use super::*;
use crate::host::{EditOutcome, EditorState, OpenFile};

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfake";

/// Records calls and returns canned data; with `fail` every call errs.
#[derive(Default)]
struct Fake {
    fail: bool,
    file: String,
    hits: usize,
    calls: Mutex<Vec<String>>,
}

impl Fake {
    fn log(&self, call: String) -> HostResult<()> {
        self.calls.lock().unwrap().push(call);
        if self.fail {
            Err("Kein Projekt geöffnet.".into())
        } else {
            Ok(())
        }
    }
}

fn pos(line: u32, character: u32) -> Pos {
    Pos { line, character }
}

fn diagnostics() -> Vec<Diagnostic> {
    vec![
        Diagnostic {
            severity: Severity::Error,
            message: "unknown variable: x".into(),
            path: Some("kap/a.typ".into()),
            range: Some(TextRange {
                start: pos(2, 4),
                end: pos(2, 5),
            }),
            hints: vec!["mit #let definieren".into()],
        },
        Diagnostic {
            severity: Severity::Warning,
            message: "ohne Ort".into(),
            path: None,
            range: None,
            hints: vec![],
        },
    ]
}

impl QuireHost for Fake {
    fn status(&self) -> HostResult<Status> {
        self.log("status".into())?;
        Ok(Status {
            root: "/home/u/buch".into(),
            main: "main.typ".into(),
            editor: EditorState {
                path: Some("kap/a.typ".into()),
                cursor: Some(pos(9, 0)),
                selection: Some("x".repeat(2500)),
                open: vec![
                    OpenFile {
                        path: "main.typ".into(),
                        dirty: false,
                    },
                    OpenFile {
                        path: "kap/a.typ".into(),
                        dirty: true,
                    },
                ],
            },
            page_count: 3,
            compile_ok: false,
            errors: 1,
            warnings: 2,
        })
    }
    fn list_files(&self) -> HostResult<Vec<FileEntry>> {
        self.log("list_files".into())?;
        Ok(vec![
            FileEntry {
                path: "kap".into(),
                is_dir: true,
            },
            FileEntry {
                path: "kap/a.typ".into(),
                is_dir: false,
            },
            FileEntry {
                path: "main.typ".into(),
                is_dir: false,
            },
        ])
    }
    fn read_file(&self, path: &str) -> HostResult<String> {
        self.log(format!("read_file {path}"))?;
        Ok(self.file.clone())
    }
    fn diagnostics(&self) -> HostResult<Vec<Diagnostic>> {
        self.log("diagnostics".into())?;
        Ok(diagnostics())
    }
    fn compile(&self) -> HostResult<CompileOutcome> {
        self.log("compile".into())?;
        Ok(CompileOutcome {
            ok: true,
            diagnostics: vec![],
            pdf_version: 7,
            page_count: 3,
            duration_ms: 42,
        })
    }
    fn search(&self, query: &SearchQuery) -> HostResult<Vec<SearchHit>> {
        self.log(format!("search {query:?}"))?;
        Ok((0..self.hits as u32)
            .map(|i| SearchHit {
                path: "main.typ".into(),
                range: TextRange {
                    start: pos(i, 0),
                    end: pos(i, 3),
                },
                line_text: format!("Treffer {i}"),
            })
            .collect())
    }
    fn render_page(&self, page: u32, ppi: f32) -> HostResult<Vec<u8>> {
        self.log(format!("render_page {page} {ppi}"))?;
        Ok(PNG.to_vec())
    }
    fn edit(&self, request: EditRequest) -> HostResult<EditOutcome> {
        self.log(format!("edit {request:?}"))?;
        Ok(EditOutcome {
            replacements: if request.replace_all { 3 } else { 1 },
        })
    }
    fn write_file(&self, path: &str, text: &str) -> HostResult<()> {
        self.log(format!("write_file {path} {}", text.len()))
    }
    fn reveal(&self, path: &str, line: u32, show_pdf: bool) -> HostResult<()> {
        self.log(format!("reveal {path} {line} {show_pdf}"))
    }
}

fn server(fake: Fake) -> (QuireServer, Arc<Fake>) {
    let fake = Arc::new(fake);
    (QuireServer::new(fake.clone()), fake)
}

fn calls(fake: &Fake) -> Vec<String> {
    fake.calls.lock().unwrap().clone()
}

/// Text of the only (or last) text block; asserts the error flag.
fn out(result: Result<CallToolResult, ErrorData>, is_error: bool) -> String {
    let result = result.unwrap();
    assert_eq!(result.is_error.unwrap_or(false), is_error, "{result:?}");
    result
        .content
        .iter()
        .rev()
        .find_map(|c| c.as_text())
        .unwrap()
        .text
        .clone()
}

fn read_args(offset: Option<u32>, limit: Option<u32>) -> Parameters<ReadFileArgs> {
    Parameters(ReadFileArgs {
        path: "kap/a.typ".into(),
        offset,
        limit,
    })
}

#[tokio::test]
async fn status_lists_everything() {
    let (s, _) = server(Fake::default());
    let text = out(s.status().await, false);
    assert!(
        text.starts_with("Projekt: /home/u/buch\nHauptdatei: main.typ\n"),
        "{text}"
    );
    assert!(
        text.contains("Aktive Datei: kap/a.typ, Zeile 10, Spalte 1\n"),
        "{text}"
    );
    assert!(
        text.contains("Auswahl (2500 Zeichen, gekürzt auf die ersten 2000):\n"),
        "{text}"
    );
    assert!(text.contains(&format!("{}\n", "x".repeat(2000))));
    assert!(!text.contains(&"x".repeat(2001)));
    assert!(
        text.contains("Offene Tabs: main.typ, kap/a.typ (ungespeichert)\n"),
        "{text}"
    );
    assert!(text.contains("PDF: 3 Seiten\n"), "{text}");
    assert!(
        text.ends_with("Letzte Kompilierung: fehlgeschlagen, 1 Fehler, 2 Warnungen"),
        "{text}"
    );
}

#[test]
fn status_without_editor() {
    let text = format_status(Status {
        root: "/r".into(),
        main: "main.typ".into(),
        editor: EditorState::default(),
        page_count: 1,
        compile_ok: true,
        errors: 0,
        warnings: 1,
    });
    assert!(
        text.contains("Aktive Datei: keine\nAuswahl: keine\nOffene Tabs: keine\nPDF: 1 Seite\n"),
        "{text}"
    );
    assert!(text.ends_with("erfolgreich, 0 Fehler, 1 Warnung"), "{text}");
}

#[tokio::test]
async fn host_errors_are_tool_errors() {
    let (s, fake) = server(Fake {
        fail: true,
        ..Fake::default()
    });
    assert_eq!(out(s.status().await, true), "Kein Projekt geöffnet.");
    assert_eq!(out(s.list_files().await, true), "Kein Projekt geöffnet.");
    assert_eq!(
        out(s.read_file(read_args(None, None)).await, true),
        "Kein Projekt geöffnet."
    );
    assert_eq!(
        out(s.get_diagnostics().await, true),
        "Kein Projekt geöffnet."
    );
    assert_eq!(out(s.compile().await, true), "Kein Projekt geöffnet.");
    let edit = EditFileArgs {
        path: "a".into(),
        old_string: "x".into(),
        new_string: "y".into(),
        replace_all: None,
    };
    assert_eq!(
        out(s.edit_file(Parameters(edit)).await, true),
        "Kein Projekt geöffnet."
    );
    let write = WriteFileArgs {
        path: "a".into(),
        content: "x".into(),
    };
    assert_eq!(
        out(s.write_file(Parameters(write)).await, true),
        "Kein Projekt geöffnet."
    );
    let reveal = RevealArgs {
        path: "a".into(),
        line: 1,
        show_pdf: None,
    };
    assert_eq!(
        out(s.reveal(Parameters(reveal)).await, true),
        "Kein Projekt geöffnet."
    );
    let render = RenderPageArgs { page: 1, ppi: None };
    assert_eq!(
        out(s.render_page(Parameters(render)).await, true),
        "Kein Projekt geöffnet."
    );
    assert_eq!(calls(&fake).len(), 9);
}

#[tokio::test]
async fn list_files_marks_folders() {
    let (s, _) = server(Fake::default());
    assert_eq!(
        out(s.list_files().await, false),
        "kap/\nkap/a.typ\nmain.typ"
    );
}

#[tokio::test]
async fn read_file_numbers_lines() {
    let (s, fake) = server(Fake {
        file: "= Titel\n\nText äöü\n".into(),
        ..Fake::default()
    });
    assert_eq!(
        out(s.read_file(read_args(None, None)).await, false),
        "     1\t= Titel\n     2\t\n     3\tText äöü"
    );
    assert_eq!(calls(&fake), ["read_file kap/a.typ"]);
}

#[tokio::test]
async fn read_file_offset_and_limit() {
    let file: String = (1..=10).map(|i| format!("z{i}\n")).collect();
    let (s, _) = server(Fake {
        file,
        ..Fake::default()
    });

    let text = out(s.read_file(read_args(Some(3), Some(2))).await, false);
    assert_eq!(
        text,
        "     3\tz3\n     4\tz4\n\n(Zeilen 3–4 von 10. Weiter mit offset=5.)"
    );

    let text = out(s.read_file(read_args(Some(9), None)).await, false);
    assert_eq!(text, "     9\tz9\n    10\tz10\n\n(Zeilen 9–10 von 10.)");

    let text = out(s.read_file(read_args(Some(11), None)).await, true);
    assert!(
        text.contains("offset=11") && text.contains("10 Zeilen"),
        "{text}"
    );
}

#[tokio::test]
async fn read_file_truncates_by_default() {
    let file: String = (1..=2500).map(|i| format!("{i}\n")).collect();
    let (s, _) = server(Fake {
        file,
        ..Fake::default()
    });
    let text = out(s.read_file(read_args(None, None)).await, false);
    assert!(text.contains("  2000\t2000\n"));
    assert!(!text.contains("\t2001"));
    assert!(
        text.ends_with("(Zeilen 1–2000 von 2500. Weiter mit offset=2001.)"),
        "{}",
        &text[text.len() - 80..]
    );
}

#[tokio::test]
async fn read_file_cuts_long_lines() {
    let (s, _) = server(Fake {
        file: format!("{}\nkurz\n", "ä".repeat(3000)),
        ..Fake::default()
    });
    let text = out(s.read_file(read_args(None, None)).await, false);
    let first = text.lines().next().unwrap();
    assert_eq!(
        first,
        format!("     1\t{} … (Zeile gekürzt)", "ä".repeat(2000))
    );
    assert!(text.ends_with("     2\tkurz"));
}

#[tokio::test]
async fn read_empty_file() {
    let (s, _) = server(Fake::default());
    assert_eq!(
        out(s.read_file(read_args(None, None)).await, false),
        "kap/a.typ ist leer."
    );
}

#[tokio::test]
async fn diagnostics_one_per_line() {
    let (s, _) = server(Fake::default());
    assert_eq!(
        out(s.get_diagnostics().await, false),
        "kap/a.typ:3:5: Fehler: unknown variable: x\n    Hinweis: mit #let definieren\nWarnung: ohne Ort"
    );
    assert_eq!(format_diagnostics(&[]), "Keine Fehler oder Warnungen.");
}

#[tokio::test]
async fn compile_reports_outcome() {
    let (s, _) = server(Fake::default());
    assert_eq!(
        out(s.compile().await, false),
        "Kompiliert in 42 ms, 3 Seiten\n\nKeine Fehler oder Warnungen."
    );

    let failed = format_compile(CompileOutcome {
        ok: false,
        diagnostics: diagnostics(),
        pdf_version: 1,
        page_count: 1,
        duration_ms: 5,
    });
    assert!(failed.starts_with(
        "Kompilierung fehlgeschlagen (5 ms); das letzte PDF (1 Seite) bleibt sichtbar\n\n"
    ));
    assert!(failed.contains("kap/a.typ:3:5: Fehler: unknown variable: x"));
}

#[tokio::test]
async fn search_lists_hits_and_caps() {
    let args = |pattern: &str| {
        Parameters(SearchArgs {
            pattern: pattern.into(),
            regex: Some(true),
            case_sensitive: None,
            whole_word: None,
            include: Some("kap/**".into()),
        })
    };
    let (s, fake) = server(Fake {
        hits: 2,
        ..Fake::default()
    });
    assert_eq!(
        out(s.search(args("tr")).await, false),
        "main.typ:1: Treffer 0\nmain.typ:2: Treffer 1"
    );
    let call = &calls(&fake)[0];
    assert!(
        call.contains("regex: true") && call.contains("case_sensitive: false"),
        "{call}"
    );
    assert!(call.contains("include: Some(\"kap/**\")"), "{call}");
    assert!(out(s.search(args("")).await, true).contains("leer"));

    let (s, _) = server(Fake {
        hits: 250,
        ..Fake::default()
    });
    let text = out(s.search(args("tr")).await, false);
    assert_eq!(text.lines().count(), 201);
    assert!(text.ends_with("main.typ:200: Treffer 199\n… und 50 weitere Treffer"));

    let (s, _) = server(Fake::default());
    assert_eq!(out(s.search(args("tr")).await, false), "Keine Treffer.");
}

#[tokio::test]
async fn render_page_returns_png() {
    let (s, fake) = server(Fake::default());
    let result = s
        .render_page(Parameters(RenderPageArgs { page: 2, ppi: None }))
        .await
        .unwrap();
    assert_ne!(result.is_error, Some(true));
    let image = result.content[0].as_image().expect("Bild zuerst");
    assert_eq!(image.mime_type, "image/png");
    let png = BASE64.decode(&image.data).unwrap();
    assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    assert_eq!(result.content[1].as_text().unwrap().text, "Seite 2 von 3");
    assert_eq!(calls(&fake), ["status", "render_page 1 100"]);

    s.render_page(Parameters(RenderPageArgs {
        page: 1,
        ppi: Some(1000.0),
    }))
    .await
    .unwrap();
    s.render_page(Parameters(RenderPageArgs {
        page: 1,
        ppi: Some(1.0),
    }))
    .await
    .unwrap();
    let c = calls(&fake);
    assert_eq!(c[3], "render_page 0 300");
    assert_eq!(c[5], "render_page 0 10");
}

#[tokio::test]
async fn render_page_outside_document() {
    let (s, fake) = server(Fake::default());
    let text = out(
        s.render_page(Parameters(RenderPageArgs { page: 4, ppi: None }))
            .await,
        true,
    );
    assert_eq!(text, "Seite 4 gibt es nicht; das PDF hat 3 Seiten.");
    let text = out(
        s.render_page(Parameters(RenderPageArgs { page: 0, ppi: None }))
            .await,
        true,
    );
    assert!(text.contains("1-basiert"), "{text}");
    assert_eq!(calls(&fake), ["status"]);
}

#[tokio::test]
async fn edit_file_validates_and_reports() {
    let (s, fake) = server(Fake::default());
    let edit = |old: &str, new: &str, all| {
        Parameters(EditFileArgs {
            path: "kap/a.typ".into(),
            old_string: old.into(),
            new_string: new.into(),
            replace_all: all,
        })
    };
    assert!(
        out(s.edit_file(edit("", "neu", None)).await, true)
            .contains("für neue Dateien write_file verwenden")
    );
    assert!(out(s.edit_file(edit("a", "a", None)).await, true).contains("gleich"));
    assert!(calls(&fake).is_empty());

    assert_eq!(
        out(s.edit_file(edit("a", "b", None)).await, false),
        "1 Ersetzung in kap/a.typ"
    );
    assert_eq!(
        out(s.edit_file(edit("a", "b", Some(true))).await, false),
        "3 Ersetzungen in kap/a.typ"
    );
    let c = calls(&fake);
    assert!(
        c[0].contains("replace_all: false") && c[1].contains("replace_all: true"),
        "{c:?}"
    );
}

#[tokio::test]
async fn write_file_counts_lines() {
    let (s, fake) = server(Fake::default());
    let args = WriteFileArgs {
        path: "neu.typ".into(),
        content: "a\nb\nc\n".into(),
    };
    assert_eq!(
        out(s.write_file(Parameters(args)).await, false),
        "neu.typ geschrieben (3 Zeilen)"
    );
    assert_eq!(calls(&fake), ["write_file neu.typ 6"]);
}

#[tokio::test]
async fn reveal_opens_line() {
    let (s, fake) = server(Fake::default());
    let args = |line| {
        Parameters(RevealArgs {
            path: "main.typ".into(),
            line,
            show_pdf: Some(true),
        })
    };
    assert_eq!(out(s.reveal(args(12)).await, false), "main.typ:12 geöffnet");
    assert!(out(s.reveal(args(0)).await, true).contains("1-basiert"));
    assert_eq!(calls(&fake), ["reveal main.typ 12 true"]);
}
