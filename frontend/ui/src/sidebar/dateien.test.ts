import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getLocale, setLocale } from "../i18n";
import { dateiArt, istAusgeblendet, nameFehler, verschoben } from "./dateien";

describe("dateiArt", () => {
  it("maps extensions and folders", () => {
    expect(dateiArt({ path: "kapitel", isDir: true })).toBe("ordner");
    expect(dateiArt({ path: "main.typ", isDir: false })).toBe("typ");
    expect(dateiArt({ path: "literatur.bib", isDir: false })).toBe("bib");
    expect(dateiArt({ path: "bilder/a.PNG", isDir: false })).toBe("bild");
    expect(dateiArt({ path: "plots/x.pdf", isDir: false })).toBe("pdf");
    expect(dateiArt({ path: "fonts/lm.otf", isDir: false })).toBe("schrift");
    expect(dateiArt({ path: "LICENSE", isDir: false })).toBe("sonst");
  });
});

describe("istAusgeblendet", () => {
  const alle = new Set(["main.typ", "main.pdf", "plots/tikz_plots.pdf", "kapitel/a.typ", "_werkzeuge/x.py"]);
  it("hides build output next to its source and _/. names", () => {
    expect(istAusgeblendet("main.pdf", alle)).toBe(true);
    expect(istAusgeblendet("plots/tikz_plots.pdf", alle)).toBe(false);
    expect(istAusgeblendet("_werkzeuge", alle)).toBe(true);
    expect(istAusgeblendet("_werkzeuge/x.py", alle)).toBe(true);
    expect(istAusgeblendet(".git", alle)).toBe(true);
    expect(istAusgeblendet("kapitel/a.typ", alle)).toBe(false);
  });
});

describe("nameFehler", () => {
  const initialLocale = getLocale();
  beforeEach(() => setLocale("de"));
  afterEach(() => setLocale(initialLocale));
  const da = new Set(["kapitel/a.typ"]);
  it("rejects empty, slashes, reserved characters and duplicates", () => {
    expect(nameFehler("  ", da, "kapitel/")).toMatch(/Namen/);
    expect(nameFehler("a/b.typ", da, "kapitel/a/b.typ")).toMatch(/Schrägstrich/);
    expect(nameFehler("..", da, "..")).toMatch(/Ungültig/);
    expect(nameFehler("a?.typ", da, "kapitel/a?.typ")).toMatch(/unzulässige/);
    expect(nameFehler("a.typ", da, "kapitel/a.typ")).toMatch(/gibt es hier schon/);
    expect(nameFehler("b.typ", da, "kapitel/b.typ")).toBeNull();
  });
});

describe("verschoben", () => {
  it("maps the path itself and paths below it", () => {
    expect(verschoben("kapitel", "kapitel", "teile")).toBe("teile");
    expect(verschoben("kapitel/a.typ", "kapitel", "teile")).toBe("teile/a.typ");
    expect(verschoben("kapitel2/a.typ", "kapitel", "teile")).toBeNull();
  });
});
