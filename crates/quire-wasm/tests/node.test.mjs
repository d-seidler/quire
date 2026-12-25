import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

// wasm-bindgen's nodejs target is CommonJS: load it with require.
const { Compiler } = createRequire(import.meta.url)("../../../target/wasm-node/quire_wasm.js");

test("compile, navigate, edit and load a package", t => {
  const c = new Compiler("main.typ");
  t.after(() => c.free());
  c.setText("main.typ", '#set heading(numbering: "1.")\n#include "chapter.typ"');
  c.setText("chapter.typ", "= Chapter <chapter>\nSee @chapter and $x^2$.");
  const start = performance.now();
  const first = c.compile(Date.now()).outcome;
  t.diagnostic(`Two-file compile: ${(performance.now() - start).toFixed(1)} ms`);
  assert.equal(first.ok, true, JSON.stringify(first.diagnostics));
  assert.deepEqual(first.diagnostics.filter(d => d.severity === "error"), []);
  const pdf = c.pdf();
  assert.equal(new TextDecoder().decode(pdf.subarray(0, 4)), "%PDF");
  assert.ok(c.jumpFromCursor("chapter.typ", { line: 1, character: 2 }).length);

  c.setText("chapter.typ", "#let broken = (");
  const failed = c.compile(Date.now()).outcome;
  assert.equal(failed.ok, false);
  assert.ok(failed.diagnostics.some(d => d.severity === "error" && d.path === "chapter.typ" && d.range));
  assert.equal(c.pdfVersion(), first.pdfVersion);
  assert.deepEqual(c.pdf(), pdf);
  c.setText("chapter.typ", "#ima");
  assert.ok(c.autocomplete("chapter.typ", { line: 0, character: 4 }, true).items.some(i => i.label === "image"));

  const spec = "@preview/x:0.1.0";
  c.setText("chapter.typ", `#import "${spec}": value\n#value`);
  assert.deepEqual(c.compile(Date.now()).missingPackages, [spec]);
  const enc = new TextEncoder();
  c.addPackageFile(spec, "typst.toml", enc.encode('[package]\nname = "x"\nversion = "0.1.0"\nentrypoint = "lib.typ"'));
  c.addPackageFile(spec, "lib.typ", enc.encode('#let value = "Hello"'));
  const loaded = c.compile(Date.now());
  assert.deepEqual(loaded.missingPackages, []);
  assert.equal(loaded.outcome.ok, true, JSON.stringify(loaded.outcome.diagnostics));
});
