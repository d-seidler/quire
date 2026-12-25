use quire_core::types::{CompletionKind, Completions, Pos};
use quire_core::{Compiler, ProjectWorld};
use quire_ide::autocomplete;

/// Smallest valid SVG, enough for path completion and compilation.
const SVG: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>"#;

fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for (path, text) in files {
        let full = dir.path().join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, text).unwrap();
    }
    dir
}

/// Position at the end of `text` (the cursor) in UTF-16 units.
fn end_pos(text: &str) -> Pos {
    let last = text.rsplit('\n').next().unwrap_or("");
    Pos {
        line: text.matches('\n').count() as u32,
        character: last.encode_utf16().count() as u32,
    }
}

fn complete_main(text: &str, explicit: bool) -> Option<Completions> {
    let dir = project(&[("main.typ", text), ("bilder/a.svg", SVG)]);
    let world = ProjectWorld::new(dir.path(), "main.typ").unwrap();
    autocomplete(&world, None, "main.typ", end_pos(text), explicit).unwrap()
}

#[test]
fn completes_function_name() {
    let text = "Hallo\n#ima";
    let result = complete_main(text, false).unwrap();
    let image = result.items.iter().find(|c| c.label == "image").unwrap();
    assert_eq!(image.kind, CompletionKind::Func);
    assert_eq!(
        result.from,
        Pos {
            line: 1,
            character: 1
        }
    );
}

#[test]
fn completes_project_image_path() {
    // Cursor between the quotes (the editor closes them automatically).
    let dir = project(&[("main.typ", "#image(\"\")"), ("bilder/a.svg", SVG)]);
    let world = ProjectWorld::new(dir.path(), "main.typ").unwrap();
    let pos = Pos {
        line: 0,
        character: 8,
    };
    let result = autocomplete(&world, None, "main.typ", pos, false)
        .unwrap()
        .unwrap();
    assert!(
        result
            .items
            .iter()
            .any(|c| c.kind == CompletionKind::Path && c.label.contains("bilder/a.svg")),
        "{:?}",
        result.items
    );
}

#[test]
fn completes_label_from_document() {
    let text = "#figure(rect(), caption: [Messung]) <fig:mess>\n\nSiehe @";
    let dir = project(&[("main.typ", text)]);
    let mut compiler = Compiler::new(ProjectWorld::new(dir.path(), "main.typ").unwrap());
    let outcome = compiler.compile();
    assert!(outcome.ok, "{:?}", outcome.diagnostics);
    let document = compiler.document().cloned();

    let result = autocomplete(
        compiler.world(),
        document.as_deref(),
        "main.typ",
        end_pos(text),
        false,
    )
    .unwrap()
    .unwrap();
    assert!(
        result
            .items
            .iter()
            .any(|c| c.kind == CompletionKind::Label && c.label == "fig:mess"),
        "{:?}",
        result.items
    );
}

#[test]
fn from_counts_utf16_after_umlauts() {
    let text = "Größe äöü 𝔸 #ima";
    let result = complete_main(text, false).unwrap();
    // "Größe äöü 𝔸 #" is 14 UTF-16 units (𝔸 counts twice), 21 bytes.
    assert_eq!(
        result.from,
        Pos {
            line: 0,
            character: 14
        }
    );
    assert!(result.items.iter().any(|c| c.label == "image"));
}

#[test]
fn symbol_completion_carries_character() {
    let text = "#sym.arr";
    let result = complete_main(text, true).unwrap();
    assert!(
        result
            .items
            .iter()
            .any(|c| c.kind == CompletionKind::Symbol && c.detail.is_some()),
        "{:?}",
        result.items
    );
}

#[test]
fn prose_without_explicit_request_returns_none() {
    assert!(complete_main("Ein ganz normaler Satz", false).is_none());
}

#[test]
fn position_beyond_file_returns_none() {
    let dir = project(&[("main.typ", "Hallo\n")]);
    let world = ProjectWorld::new(dir.path(), "main.typ").unwrap();
    let pos = Pos {
        line: 10,
        character: 0,
    };
    assert!(
        autocomplete(&world, None, "main.typ", pos, true)
            .unwrap()
            .is_none()
    );
}

#[test]
fn unknown_path_is_an_error() {
    let dir = project(&[("main.typ", "Hallo\n")]);
    let world = ProjectWorld::new(dir.path(), "main.typ").unwrap();
    let pos = Pos {
        line: 0,
        character: 0,
    };
    assert!(autocomplete(&world, None, "fehlt.typ", pos, true).is_err());
}
