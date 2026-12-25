//! Incremental compilation of a project into a PDF.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use typst::WorldExt;
use typst::diag::{SourceDiagnostic, Warned};
use typst_layout::PagedDocument;
use typst_pdf::PdfOptions;

#[cfg(not(feature = "native"))]
use crate::MemoryWorld as DefaultWorld;
#[cfg(feature = "native")]
use crate::ProjectWorld as DefaultWorld;
use crate::QuireWorld;
use crate::error::{CoreError, CoreResult};
use crate::text::byte_range_to_range;
use crate::types::{CompileOutcome, Diagnostic, Severity};

/// PDF versions are unique per process, so the viewer never mistakes the
/// first PDF of a newly opened project for an old one.
static NEXT_PDF_VERSION: AtomicU64 = AtomicU64::new(1);

/// Owns a project world and the last good compilation result.
///
/// On a failed compilation the previous document and PDF are kept, so the
/// viewer and the jump functions keep working while the user types.
pub struct Compiler<W: QuireWorld = DefaultWorld> {
    world: W,
    document: Option<Arc<PagedDocument>>,
    pdf: Option<Arc<Vec<u8>>>,
    pdf_version: u64,
}

impl<W: QuireWorld> Compiler<W> {
    pub fn new(world: W) -> Self {
        Self {
            world,
            document: None,
            pdf: None,
            pdf_version: 0,
        }
    }

    pub fn world(&self) -> &W {
        &self.world
    }

    /// Mutable access, e.g. to change buffers or the main file. Call
    /// [`compile`](Self::compile) afterwards to see the effect.
    pub fn world_mut(&mut self) -> &mut W {
        &mut self.world
    }

    /// Last successfully compiled document.
    pub fn document(&self) -> Option<&Arc<PagedDocument>> {
        self.document.as_ref()
    }

    /// PDF bytes of the last successful compilation.
    pub fn pdf(&self) -> Option<&Arc<Vec<u8>>> {
        self.pdf.as_ref()
    }

    pub fn pdf_version(&self) -> u64 {
        self.pdf_version
    }

    /// Compiles the main file and exports the PDF.
    pub fn compile(&mut self) -> CompileOutcome {
        #[cfg(not(target_arch = "wasm32"))]
        let elapsed = {
            let start = std::time::Instant::now();
            move || start.elapsed().as_millis() as u64
        };
        #[cfg(target_arch = "wasm32")]
        let elapsed = || 0;
        self.world.reset();

        // A bug inside Typst must not take the app down: report it as a
        // diagnostic and keep the last good document.
        let world = &self.world;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let warned = typst::compile::<PagedDocument>(world);
            let pdf = warned
                .output
                .as_ref()
                .ok()
                .map(|doc| typst_pdf::pdf(doc, &PdfOptions::default()));
            (warned, pdf)
        }));
        let (Warned { output, warnings }, pdf) = match result {
            Ok(r) => r,
            Err(panic) => {
                let detail = panic
                    .downcast_ref::<&str>()
                    .map(|s| s.to_string())
                    .or_else(|| panic.downcast_ref::<String>().cloned())
                    .unwrap_or_default();
                return CompileOutcome {
                    ok: false,
                    diagnostics: vec![Diagnostic {
                        severity: Severity::Error,
                        message: format!("interner Fehler im Typst-Compiler: {detail}"),
                        path: None,
                        range: None,
                        hints: vec![
                            "Bitte die letzte Änderung prüfen; das letzte PDF bleibt sichtbar."
                                .into(),
                        ],
                    }],
                    pdf_version: self.pdf_version,
                    page_count: self.document.as_ref().map_or(0, |d| d.pages().len() as u32),
                    duration_ms: elapsed(),
                };
            }
        };
        let mut diagnostics: Vec<Diagnostic> = Vec::new();
        let ok = match output {
            Ok(document) => match pdf.expect("PDF wird für jedes Dokument erzeugt") {
                Ok(bytes) => {
                    self.document = Some(Arc::new(document));
                    self.pdf = Some(Arc::new(bytes));
                    self.pdf_version = NEXT_PDF_VERSION.fetch_add(1, Ordering::Relaxed);
                    true
                }
                Err(errors) => {
                    diagnostics.extend(errors.iter().map(|d| self.convert(d)));
                    false
                }
            },
            Err(errors) => {
                diagnostics.extend(errors.iter().map(|d| self.convert(d)));
                false
            }
        };
        diagnostics.extend(warnings.iter().map(|d| self.convert(d)));

        CompileOutcome {
            ok,
            diagnostics,
            pdf_version: self.pdf_version,
            page_count: self.document.as_ref().map_or(0, |d| d.pages().len() as u32),
            duration_ms: elapsed(),
        }
    }

    /// PNG of page `page` (0-based) of the last good document at `ppi` pixels
    /// per inch (clamped to 10..=300).
    pub fn render_page_png(&self, page: usize, ppi: f32) -> CoreResult<Vec<u8>> {
        let document = self.document.as_ref().ok_or(CoreError::NoDocument)?;
        let pages = document.pages();
        let page_ref = pages.get(page).ok_or(CoreError::PageOutOfRange {
            page,
            count: pages.len(),
        })?;
        let ppi = if ppi.is_finite() {
            ppi.clamp(10.0, 300.0)
        } else {
            100.0
        };
        let options = typst_render::RenderOptions {
            pixel_per_pt: typst::utils::Scalar::new(f64::from(ppi) / 72.0),
            render_bleed: false,
        };
        let pixmap = typst_render::render(page_ref, &options);
        pixmap
            .encode_png()
            .map_err(|e| CoreError::Render(e.to_string()))
    }

    /// Resolves a Typst diagnostic to file path and text range.
    fn convert(&self, diag: &SourceDiagnostic) -> Diagnostic {
        let severity = match diag.severity {
            typst::diag::Severity::Error => Severity::Error,
            typst::diag::Severity::Warning => Severity::Warning,
        };
        let id = diag.span.id();
        let path = id.map(|id| self.world.display_path(id));
        let range = id.and_then(|id| {
            let bytes = self.world.range(diag.span)?;
            let source = self.world.source(id).ok()?;
            Some(byte_range_to_range(&source, bytes))
        });
        let hints = diag.hints.iter().map(|h| h.v.to_string()).collect();
        Diagnostic {
            severity,
            message: diag.message.to_string(),
            path,
            range,
            hints,
        }
    }
}

#[cfg(all(test, feature = "native"))]
mod tests {
    use super::*;
    use crate::ProjectWorld;
    use crate::types::Pos;

    fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (path, text) in files {
            let full = dir.path().join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, text).unwrap();
        }
        dir
    }

    #[test]
    fn compiles_multi_file_project_to_pdf() {
        let dir = project(&[
            ("main.typ", "= Titel\n#include \"kap/eins.typ\"\n"),
            ("kap/eins.typ", "Hallo Welt, äöü.\n"),
        ]);
        let mut c = Compiler::new(ProjectWorld::new(dir.path(), "main.typ").unwrap());
        let out = c.compile();
        assert!(out.ok, "{:?}", out.diagnostics);
        assert!(out.pdf_version > 0);
        assert_eq!(out.page_count, 1);
        assert!(c.pdf().unwrap().starts_with(b"%PDF"));
    }

    #[test]
    fn error_keeps_last_good_pdf_and_points_to_file() {
        let dir = project(&[("main.typ", "#include \"b.typ\"\n"), ("b.typ", "ok\n")]);
        let mut c = Compiler::new(ProjectWorld::new(dir.path(), "main.typ").unwrap());
        let first = c.compile();
        assert!(first.ok);

        c.world_mut()
            .set_buffer("b.typ", "ok\n#unbekannt\n".into())
            .unwrap();
        let out = c.compile();
        assert!(!out.ok);
        assert_eq!(out.pdf_version, first.pdf_version);
        assert!(c.pdf().is_some());
        let err = out
            .diagnostics
            .iter()
            .find(|d| d.severity == Severity::Error)
            .unwrap();
        assert_eq!(err.path.as_deref(), Some("b.typ"));
        assert_eq!(
            err.range.unwrap().start,
            Pos {
                line: 1,
                character: 1
            }
        );

        c.world_mut().clear_buffer("b.typ").unwrap();
        let out = c.compile();
        assert!(out.ok);
        assert!(out.pdf_version > first.pdf_version);
    }

    #[test]
    fn versions_keep_increasing_across_projects() {
        let a = project(&[("main.typ", "a\n")]);
        let b = project(&[("main.typ", "b\n")]);
        let mut ca = Compiler::new(ProjectWorld::new(a.path(), "main.typ").unwrap());
        let va = ca.compile().pdf_version;
        let mut cb = Compiler::new(ProjectWorld::new(b.path(), "main.typ").unwrap());
        assert!(cb.compile().pdf_version > va);
    }

    #[test]
    fn renders_page_to_png() {
        let dir = project(&[("main.typ", "Eins\n#pagebreak()\nZwei\n")]);
        let mut c = Compiler::new(ProjectWorld::new(dir.path(), "main.typ").unwrap());
        assert!(matches!(
            c.render_page_png(0, 72.0),
            Err(CoreError::NoDocument)
        ));
        let out = c.compile();
        assert!(out.ok, "{:?}", out.diagnostics);
        assert_eq!(out.page_count, 2);

        let png = c.render_page_png(0, 72.0).unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        // IHDR: width and height big-endian at bytes 16..24. A4 = 595.28 x 841.89 pt.
        let width = u32::from_be_bytes(png[16..20].try_into().unwrap());
        let height = u32::from_be_bytes(png[20..24].try_into().unwrap());
        assert_eq!((width, height), (595, 842));

        assert!(matches!(
            c.render_page_png(5, 72.0),
            Err(CoreError::PageOutOfRange { page: 5, count: 2 })
        ));
    }

    #[test]
    fn clear_buffers_under_only_hits_the_subtree() {
        let dir = project(&[
            ("main.typ", "x\n"),
            ("kap/a.typ", "a\n"),
            ("kapitel.typ", "k\n"),
        ]);
        let mut w = ProjectWorld::new(dir.path(), "main.typ").unwrap();
        w.set_buffer("kap/a.typ", "A neu\n".into()).unwrap();
        w.set_buffer("kapitel.typ", "K neu\n".into()).unwrap();
        w.clear_buffers_under("kap");
        w.reset();
        assert_eq!(w.source_at("kap/a.typ").unwrap().text(), "a\n");
        assert_eq!(w.source_at("kapitel.typ").unwrap().text(), "K neu\n");
    }

    /// A one-page PDF (100 x 100 pt) that fills the page with a tiling
    /// pattern, like MATLAB draws spectrograms. `ext_g_state` is the graphics
    /// state set before filling, `page_extra` goes into the page dictionary.
    fn pattern_pdf(ext_g_state: &str, page_extra: &str) -> String {
        let content = "/G1 gs /Pattern cs /P1 scn 0 0 100 100 re f";
        let cell = "0 0 1 rg 0 0 10 10 re f";
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] \
                 /Resources 4 0 R /Contents 5 0 R {page_extra} >>"
            ),
            "<< /Pattern << /P1 6 0 R >> /ExtGState << /G1 7 0 R >> >>".to_string(),
            format!(
                "<< /Length {} >>\nstream\n{content}\nendstream",
                content.len()
            ),
            format!(
                "<< /Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 \
                 /BBox [0 0 10 10] /XStep 10 /YStep 10 /Resources << >> /Length {} >>\n\
                 stream\n{cell}\nendstream",
                cell.len()
            ),
            ext_g_state.to_string(),
        ];
        let mut pdf = String::from("%PDF-1.7\n");
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf += &format!("{} 0 obj\n{body}\nendobj\n", i + 1);
        }
        let xref = pdf.len();
        pdf += &format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1);
        for offset in offsets {
            pdf += &format!("{offset:010} 00000 n \n");
        }
        pdf += &format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        );
        pdf
    }

    /// Embeds `figure` in a Typst document and reports whether the form
    /// XObject of the embedded page carries a transparency group.
    fn embedded_form_has_group(figure: &str) -> bool {
        let dir = project(&[
            ("main.typ", "#image(\"bild.pdf\", width: 5cm)\n"),
            ("bild.pdf", figure),
        ]);
        let mut c = Compiler::new(ProjectWorld::new(dir.path(), "main.typ").unwrap());
        let out = c.compile();
        assert!(out.ok, "{:?}", out.diagnostics);
        let pdf = String::from_utf8_lossy(c.pdf().unwrap()).into_owned();
        let forms: Vec<&str> = pdf
            .split(" obj")
            .filter(|o| o.contains("/Subtype/Form") && o.contains("/BBox[0 0 100 100]"))
            .map(|o| o.split("stream").next().unwrap())
            .collect();
        assert_eq!(forms.len(), 1, "expected one embedded page form");
        forms[0].contains("/Group")
    }

    #[test]
    fn pdf_einbettung_ohne_transparenzgruppe_bei_deckendem_inhalt() {
        // Apple PDFKit shifts tiling patterns inside transparency groups;
        // opaque content and constant opacity must not get one.
        let opaque = pattern_pdf("<< /Type /ExtGState /SMask /None /BM /Normal >>", "");
        assert!(!embedded_form_has_group(&opaque));
        let translucent = pattern_pdf("<< /Type /ExtGState /ca 0.15 /CA 0.15 >>", "");
        assert!(!embedded_form_has_group(&translucent));
        let normal_list = pattern_pdf("<< /Type /ExtGState /BM [/Normal /Compatible] >>", "");
        assert!(!embedded_form_has_group(&normal_list));
    }

    #[test]
    fn pdf_einbettung_behaelt_transparenzgruppe_wo_sie_wirkt() {
        let multiply = pattern_pdf("<< /Type /ExtGState /BM /Multiply >>", "");
        assert!(embedded_form_has_group(&multiply), "blend mode");
        let preferred = pattern_pdf("<< /Type /ExtGState /BM [/Screen /Normal] >>", "");
        assert!(embedded_form_has_group(&preferred), "blend mode list");
        let page_group = pattern_pdf(
            "<< /Type /ExtGState >>",
            "/Group << /Type /Group /S /Transparency /CS /DeviceRGB >>",
        );
        assert!(embedded_form_has_group(&page_group), "page group");
    }
}
