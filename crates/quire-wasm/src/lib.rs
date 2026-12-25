//! Quire's Typst compiler for the browser, run inside a Web Worker
//! (`frontend/web/src/compile/worker.ts`). Built by `scripts/build-wasm.sh` with
//! `wasm-bindgen --target web` into `frontend/web/src/compile/pkg/` (not in Git).
//!
//! CONTRACT (wasm-bindgen exports; JS names in camelCase as written here):
//!
//! ```text
//! class Compiler
//!   constructor(main: string)                     main file path, e.g. "main.typ"
//!   setMain(path: string): void
//!   setText(path: string, text: string): void     text file (creates or replaces)
//!   setBinary(path: string, bytes: Uint8Array): void   image, PDF, font file of the project ...
//!   remove(path: string): void                    file or folder prefix ("bilder/")
//!   addFont(bytes: Uint8Array): number            faces added (extra fonts from /api/v1/fonts)
//!   addPackageFile(spec: string, path: string, bytes: Uint8Array): void
//!                                                 spec "@preview/name:1.2.3", path inside the package
//!   compile(nowMs: number): CompileResult         see below; keeps the last good document
//!   pdf(): Uint8Array | undefined                 PDF of the last good document
//!   pdfVersion(): number                          increases with every new good PDF
//!   jumpFromCursor(path: string, pos: Pos): PdfPoint[]
//!   jumpFromClick(point: PdfPoint): JumpTarget | null
//!   autocomplete(path: string, pos: Pos, explicit: boolean): Completions | null
//! ```
//!
//! `CompileResult = { outcome: CompileOutcome, missingPackages: string[] }`. `CompileOutcome`,
//! `Pos`, `PdfPoint`, `JumpTarget`, `Completions` are the serde types of `quire_core::types`
//! (TS mirror `frontend/ui/src/api/types.ts`), passed with `serde-wasm-bindgen` as plain objects
//! (`serialize_maps_as_objects`). `missingPackages` lists package specs the compile needed but
//! did not have; the worker fetches them from `/api/v1/packages/<ns>/<name>/<version>` (tar.gz),
//! unpacks them, calls `addPackageFile` for every file and compiles again.
//!
//! Fonts: Typst's embedded fonts (typst-kit `embedded-fonts`) are always there; `addFont` adds
//! more. Time for `datetime.today()` comes from `nowMs`. No file system, no network, no threads.
//!
//! Implemented in wave 1 (`wasm-compile`): this crate plus `quire-core` without default features
//! (in-memory world), `quire-sync`/`quire-ide` working on both worlds.

use quire_core::{Compiler as CoreCompiler, MemoryWorld, types::CompileOutcome};
use serde::{Deserialize, Serialize};
use typst::foundations::Bytes;
use wasm_bindgen::prelude::*;

pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

fn error(message: impl std::fmt::Display) -> JsError {
    JsError::new(&message.to_string())
}

fn encode(value: &impl Serialize) -> Result<JsValue, JsError> {
    value
        .serialize(
            &serde_wasm_bindgen::Serializer::new()
                .serialize_maps_as_objects(true)
                .serialize_missing_as_null(true),
        )
        .map_err(error)
}

fn decode<T: for<'de> Deserialize<'de>>(value: JsValue) -> Result<T, JsError> {
    serde_wasm_bindgen::from_value(value).map_err(error)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CompileResult {
    outcome: CompileOutcome,
    missing_packages: Vec<String>,
}

#[wasm_bindgen]
pub struct Compiler {
    core: CoreCompiler<MemoryWorld>,
}

#[wasm_bindgen]
impl Compiler {
    #[wasm_bindgen(constructor)]
    pub fn new(main: &str) -> Result<Compiler, JsError> {
        console_error_panic_hook::set_once();
        Ok(Self {
            core: CoreCompiler::new(MemoryWorld::new(main).map_err(error)?),
        })
    }

    #[wasm_bindgen(js_name = setMain)]
    pub fn set_main(&mut self, path: &str) -> Result<(), JsError> {
        self.core.world_mut().set_main(path).map_err(error)
    }
    #[wasm_bindgen(js_name = setText)]
    pub fn set_text(&mut self, path: &str, text: String) -> Result<(), JsError> {
        self.core
            .world_mut()
            .set_file(path, Bytes::from_string(text))
            .map_err(error)
    }
    #[wasm_bindgen(js_name = setBinary)]
    pub fn set_binary(&mut self, path: &str, bytes: Vec<u8>) -> Result<(), JsError> {
        self.core
            .world_mut()
            .set_file(path, Bytes::new(bytes))
            .map_err(error)
    }
    pub fn remove(&mut self, path: &str) -> Result<(), JsError> {
        self.core.world_mut().remove(path).map_err(error)
    }
    #[wasm_bindgen(js_name = addFont)]
    pub fn add_font(&mut self, bytes: Vec<u8>) -> usize {
        self.core.world_mut().add_font(Bytes::new(bytes))
    }
    #[wasm_bindgen(js_name = addPackageFile)]
    pub fn add_package_file(
        &mut self,
        spec: &str,
        path: &str,
        bytes: Vec<u8>,
    ) -> Result<(), JsError> {
        self.core
            .world_mut()
            .add_package_file(spec.parse().map_err(error)?, path, Bytes::new(bytes))
            .map_err(error)
    }
    pub fn compile(&mut self, now_ms: f64) -> Result<JsValue, JsError> {
        self.core.world_mut().set_now_ms(now_ms);
        encode(&CompileResult {
            outcome: self.core.compile(),
            missing_packages: self.core.world().take_missing_packages(),
        })
    }
    pub fn pdf(&self) -> Option<Vec<u8>> {
        self.core.pdf().map(|bytes| bytes.to_vec())
    }
    #[wasm_bindgen(js_name = pdfVersion)]
    pub fn pdf_version(&self) -> f64 {
        self.core.pdf_version() as f64
    }

    #[wasm_bindgen(js_name = jumpFromCursor)]
    pub fn jump_from_cursor(&self, path: &str, pos: JsValue) -> Result<JsValue, JsError> {
        let pos = decode(pos)?;
        let points = match self.core.document() {
            Some(doc) => {
                quire_sync::jump_from_cursor(self.core.world(), doc, path, pos).map_err(error)?
            }
            None => Vec::new(),
        };
        encode(&points)
    }
    #[wasm_bindgen(js_name = jumpFromClick)]
    pub fn jump_from_click(&self, point: JsValue) -> Result<JsValue, JsError> {
        let point = decode(point)?;
        encode(
            &self
                .core
                .document()
                .and_then(|doc| quire_sync::jump_from_click(self.core.world(), doc, point)),
        )
    }
    pub fn autocomplete(
        &self,
        path: &str,
        pos: JsValue,
        explicit: bool,
    ) -> Result<JsValue, JsError> {
        encode(
            &quire_ide::autocomplete(
                self.core.world(),
                self.core.document().map(|doc| doc.as_ref()),
                path,
                decode(pos)?,
                explicit,
            )
            .map_err(error)?,
        )
    }
}
