/// <reference types="node" />
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ABSCHNITTE, filtern } from "./inhalt";

const typstVorhanden = (() => {
  try {
    execFileSync("typst", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("Hilfe-Inhalt", () => {
  it("hat eindeutige Abschnitte und keine leeren Einträge", () => {
    const ids = ABSCHNITTE.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const a of ABSCHNITTE) {
      expect(a.eintraege.length).toBeGreaterThan(0);
      for (const e of a.eintraege) expect(e.typst.trim()).not.toBe("");
    }
  });

  it("filtert über LaTeX, Typst, Hinweis und Abschnittstitel", () => {
    const frac = filtern(ABSCHNITTE, "frac");
    expect(frac.flatMap((a) => a.eintraege).some((e) => e.typst.includes("frac(a, b)"))).toBe(true);
    expect(filtern(ABSCHNITTE, "tabular lcr").flatMap((a) => a.eintraege)).toHaveLength(1);
    expect(filtern(ABSCHNITTE, "Mathematik")[0].id).toBe("mathe");
    expect(filtern(ABSCHNITTE, "gibtesnicht123")).toEqual([]);
    expect(filtern(ABSCHNITTE, "  ")).toBe(ABSCHNITTE);
  });

  // Jedes als `pruefen` markierte Beispiel muss mit dem echten Typst kompilieren.
  it.skipIf(!typstVorhanden)("alle prüfbaren Typst-Beispiele kompilieren", () => {
    const dir = mkdtempSync(join(tmpdir(), "quire-hilfe-"));
    const fehler: string[] = [];
    let n = 0;
    for (const a of ABSCHNITTE) {
      for (const e of a.eintraege) {
        if (!e.pruefen) continue;
        n++;
        const datei = join(dir, `b${n}.typ`);
        writeFileSync(datei, `#set text(lang: "de")\n${e.typst}\n`);
        try {
          execFileSync("typst", ["compile", datei, join(dir, `b${n}.pdf`)], { stdio: "pipe" });
        } catch (err) {
          const msg = String((err as { stderr?: Buffer }).stderr ?? err).split("\n").slice(0, 3).join(" ");
          fehler.push(`${a.id}: ${e.typst.split("\n")[0]} → ${msg}`);
        }
      }
    }
    expect(n).toBeGreaterThan(50);
    expect(fehler).toEqual([]);
  }, 120_000);
});
