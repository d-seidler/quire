//! Praxistest mit einem echten Projekt:
//! `cargo run --release -p quire-sync --example praxistest -- <projektordner> [hauptdatei] [kapiteldatei]`
//!
//! Misst erstes und inkrementelles Kompilieren und prüft Vorwärts- und
//! Rückwärtssuche an mehreren Zeilen einer Kapiteldatei.

use std::time::Instant;

use quire_core::types::{JumpTarget, Pos};
use quire_core::{Compiler, ProjectWorld};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let root = args.first().expect("Projektordner angeben");
    let main = args.get(1).map(String::as_str).unwrap_or("main.typ");
    let kapitel = args
        .get(2)
        .map(String::as_str)
        .unwrap_or("kapitel/03_grundlagen.typ");

    let t = Instant::now();
    let mut c = Compiler::new(ProjectWorld::new(root, main).expect("Projekt öffnen"));
    println!(
        "Projekt geöffnet (Fonts gescannt): {} ms",
        t.elapsed().as_millis()
    );

    let out = c.compile();
    println!(
        "Erstes Kompilieren: ok={} Seiten={} {} ms, Diagnosen={}",
        out.ok,
        out.page_count,
        out.duration_ms,
        out.diagnostics.len()
    );
    for d in out.diagnostics.iter().take(5) {
        println!("  {:?} {:?} {}", d.severity, d.path, d.message);
    }

    // Tippen simulieren: ein Wort in die Kapiteldatei einfügen.
    let quelle = c
        .world()
        .source_at(kapitel)
        .expect("Kapitel lesen")
        .text()
        .to_string();
    let geaendert = quelle.replacen("Grundlagen", "Grundlagen (Test)", 1);
    c.world_mut().set_buffer(kapitel, geaendert).unwrap();
    let out = c.compile();
    println!(
        "Nach Tippen (inkrementell): ok={} {} ms",
        out.ok, out.duration_ms
    );
    c.world_mut().clear_buffer(kapitel).unwrap();
    let out = c.compile();
    println!("Zurückgesetzt: ok={} {} ms", out.ok, out.duration_ms);

    let doc = c.document().expect("Dokument").clone();
    let source = c.world().source_at(kapitel).unwrap();
    let lines = source.lines().len_lines();
    let mut geprueft = 0;
    let mut treffer = 0;
    let mut rund = 0;
    for line in (5..lines).step_by((lines / 25).max(1)) {
        let text = source.text().lines().nth(line).unwrap_or("");
        // Nur Fließtextzeilen (keine Code-/Formelzeilen).
        if text.len() < 40 || text.starts_with(['#', '$', ' ', '=', '[', '-']) {
            continue;
        }
        geprueft += 1;
        let pos = Pos {
            line: line as u32,
            character: 10,
        };
        let t = Instant::now();
        let punkte = quire_sync::jump_from_cursor(c.world(), &doc, kapitel, pos).unwrap();
        let ms_vor = t.elapsed().as_micros();
        let Some(p) = punkte.first() else {
            println!("  Zeile {}: kein Punkt im PDF", line + 1);
            continue;
        };
        treffer += 1;
        let klick = quire_core::types::PdfPoint { y: p.y - 3.0, ..*p };
        let t = Instant::now();
        let ziel = quire_sync::jump_from_click(c.world(), &doc, klick);
        let ms_rueck = t.elapsed().as_micros();
        let ok = matches!(&ziel, Some(JumpTarget::Source { location })
            if location.path == kapitel && location.pos.line == line as u32);
        if ok {
            rund += 1;
        }
        println!(
            "  Zeile {:>4} -> Seite {:>3} ({:.0}, {:.0}) [{} µs] -> {:?} [{} µs]",
            line + 1,
            p.page + 1,
            p.x,
            p.y,
            ms_vor,
            ziel.map(|z| match z {
                JumpTarget::Source { location } =>
                    format!("{}:{}", location.path, location.pos.line + 1),
                other => format!("{other:?}"),
            }),
            ms_rueck
        );
    }
    println!(
        "Vorwärtssuche: {treffer}/{geprueft} Zeilen gefunden, Rundreise auf gleiche Zeile: {rund}/{treffer}"
    );
}
