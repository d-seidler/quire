use quire_core::types::{JumpTarget, PdfPoint, Pos};
use quire_core::{Compiler, ProjectWorld};
use quire_sync::{jump_from_click, jump_from_cursor};

fn project(files: &[(&str, &str)]) -> (tempfile::TempDir, Compiler) {
    let dir = tempfile::tempdir().unwrap();
    for (path, text) in files {
        let full = dir.path().join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, text).unwrap();
    }
    let mut compiler = Compiler::new(ProjectWorld::new(dir.path(), "main.typ").unwrap());
    let out = compiler.compile();
    assert!(out.ok, "{:?}", out.diagnostics);
    (dir, compiler)
}

fn pos(line: u32, character: u32) -> Pos {
    Pos { line, character }
}

fn cursor(c: &Compiler, path: &str, p: Pos) -> PdfPoint {
    let points = jump_from_cursor(c.world(), c.document().unwrap(), path, p).unwrap();
    assert_eq!(points.len(), 1, "{path} {p:?}: {points:?}");
    points[0]
}

/// Clicks slightly above the baseline, inside the glyph box.
fn click_above(c: &Compiler, point: PdfPoint) -> Option<JumpTarget> {
    let point = PdfPoint {
        x: point.x + 1.0,
        y: point.y - 3.0,
        ..point
    };
    jump_from_click(c.world(), c.document().unwrap(), point)
}

fn source_target(target: Option<JumpTarget>) -> (String, Pos) {
    match target {
        Some(JumpTarget::Source { location }) => (location.path, location.pos),
        other => panic!("expected source target, got {other:?}"),
    }
}

#[test]
fn cursor_in_word_maps_to_its_line() {
    let (_dir, c) = project(&[(
        "main.typ",
        "Erster Absatz mit Text.\n\nZweiter Absatz weiter unten.\n",
    )]);
    let first = cursor(&c, "main.typ", pos(0, 9)); // inside "Absatz"
    let second = cursor(&c, "main.typ", pos(2, 10));
    assert_eq!(first.page, 0);
    assert_eq!(second.page, 0);
    // Default page: 2.5cm margins, 11pt text, so the first baseline sits a
    // little below the top margin.
    assert!(first.y > 70.0 && first.y < 90.0, "{first:?}");
    assert!(second.y > first.y + 5.0, "{first:?} {second:?}");
    // Inside a word: right of the line start.
    assert!(first.x > 75.0, "{first:?}");
}

#[test]
fn x_follows_the_cursor_within_a_word() {
    let (_dir, c) = project(&[("main.typ", "Wortgebilde\n")]);
    let xs: Vec<f64> = (0..=11)
        .map(|col| cursor(&c, "main.typ", pos(0, col)).x)
        .collect();
    for pair in xs.windows(2) {
        assert!(pair[1] > pair[0], "{xs:?}");
    }
}

#[test]
fn text_after_pagebreak_is_on_second_page() {
    let (_dir, c) = project(&[("main.typ", "Vorne\n#pagebreak()\nHinten\n")]);
    assert_eq!(cursor(&c, "main.typ", pos(0, 2)).page, 0);
    assert_eq!(cursor(&c, "main.typ", pos(2, 2)).page, 1);
}

#[test]
fn included_file_maps_both_ways() {
    let (_dir, c) = project(&[
        ("main.typ", "= Titel\n#include \"kap/a.typ\"\n"),
        (
            "kap/a.typ",
            "Einleitung hier.\n\nKapiteltext im Unterordner.\n",
        ),
    ]);
    let point = cursor(&c, "kap/a.typ", pos(2, 4));
    assert_eq!(point.page, 0);
    let (path, p) = source_target(click_above(&c, point));
    assert_eq!(path, "kap/a.typ");
    assert_eq!(p.line, 2);
}

#[test]
fn roundtrip_lands_on_same_line() {
    let text = "Ein kurzer Satz.\n\nNoch ein *fetter* Absatz mit Wörtern.\n\n\
                - Liste eins\n- Liste zwei\n\n== Überschrift\n\nSchluss.\n";
    let (_dir, c) = project(&[("main.typ", text)]);
    let cases = [
        (0, 5),
        (2, 2),
        (2, 12),
        (2, 30),
        (4, 4),
        (5, 9),
        (7, 5),
        (9, 3),
    ];
    for (line, col) in cases {
        let point = cursor(&c, "main.typ", pos(line, col));
        let (path, p) = source_target(click_above(&c, point));
        assert_eq!(path, "main.typ");
        assert_eq!(p.line, line, "cursor {line}:{col} -> {point:?} -> {p:?}");
        assert!(
            (p.character as i64 - col as i64).abs() <= 2,
            "cursor {line}:{col} -> {p:?}"
        );
    }
}

#[test]
fn utf16_columns_after_umlauts_and_emoji() {
    let (_dir, c) = project(&[("main.typ", "Äöü Grüße \u{1F600} weiterer Text.\n")]);
    // "Äöü Grüße " = 10 UTF-16 units, emoji = 2, space = 1 -> "weiterer" at 13.
    let point = cursor(&c, "main.typ", pos(0, 15));
    assert_eq!(point.page, 0);
    let (_, p) = source_target(click_above(&c, point));
    assert_eq!(p.line, 0);
    assert!((13..=17).contains(&p.character), "{p:?}");
}

#[test]
fn link_click_gives_url_and_margin_gives_none() {
    let (_dir, c) = project(&[("main.typ", "Text #link(\"https://example.org\")[x] mehr\n")]);
    let point = cursor(&c, "main.typ", pos(0, 34)); // the "x"
    let target = click_above(&c, point);
    assert_eq!(
        target,
        Some(JumpTarget::Url {
            url: "https://example.org".into()
        })
    );

    let doc = c.document().unwrap();
    let margin = PdfPoint {
        page: 0,
        x: 10.0,
        y: 10.0,
    };
    assert_eq!(jump_from_click(c.world(), doc, margin), None);
    let missing_page = PdfPoint { page: 7, ..point };
    assert_eq!(jump_from_click(c.world(), doc, missing_page), None);
    let nan = PdfPoint {
        x: f64::NAN,
        ..point
    };
    assert_eq!(jump_from_click(c.world(), doc, nan), None);
}

#[test]
fn errors_and_out_of_range() {
    let (_dir, c) = project(&[("main.typ", "Hallo\n")]);
    let doc = c.document().unwrap();
    assert!(jump_from_cursor(c.world(), doc, "gibtsnicht.typ", pos(0, 0)).is_err());
    assert_eq!(
        jump_from_cursor(c.world(), doc, "main.typ", pos(99, 0)).unwrap(),
        vec![]
    );
    // Columns past the line end clamp to the line end.
    assert_eq!(
        jump_from_cursor(c.world(), doc, "main.typ", pos(0, 99))
            .unwrap()
            .len(),
        1
    );
}
