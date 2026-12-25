import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { typst_lezer } from "codemirror-lang-typst/lezer";
import {
  formatState, insertEquation, insertFigure, insertLink, insertReference, insertTable,
  setHeading, toggleInline, toggleList,
} from "./format";

if (!("getClientRects" in Range.prototype)) {
  Object.assign(Range.prototype, {
    getClientRects: () => Object.assign([], { item: () => null }),
    getBoundingClientRect: () => new DOMRect(),
  });
}

let view: EditorView | null = null;
afterEach(() => { view?.destroy(); view = null; });

/** `«…»` marks the selection, `‸` the cursor. */
function open(text: string, readOnly = false): EditorView {
  const cursor = text.indexOf("‸");
  const from = cursor >= 0 ? cursor : text.indexOf("«");
  const to = cursor >= 0 ? cursor : text.indexOf("»") - 1;
  view?.destroy();
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: text.replace(/[«»‸]/g, ""),
      selection: EditorSelection.single(from, to),
      extensions: [typst_lezer(), EditorState.readOnly.of(readOnly)],
    }),
  });
  return view;
}
function show(v: EditorView): string {
  const { from, to } = v.state.selection.main;
  const s = v.state.doc.toString();
  return from === to ? `${s.slice(0, from)}‸${s.slice(from)}` : `${s.slice(0, from)}«${s.slice(from, to)}»${s.slice(to)}`;
}
const run = (text: string, cmd: (v: EditorView) => unknown) => { const v = open(text); cmd(v); return show(v); };

describe("inline markup", () => {
  it.each([
    ["bold", "Ein «Wort» hier", "Ein *«Wort»* hier"],
    ["italic", "Ein «Wort» hier", "Ein _«Wort»_ hier"],
    ["code", "Ein «Wort» hier", "Ein `«Wort»` hier"],
    ["math", "Ein «x» hier", "Ein $«x»$ hier"],
  ] as const)("%s goes on and off again", (kind, before, after) => {
    const v = open(before);
    expect(formatState(v.state)[kind]).toBe(false);
    toggleInline(v, kind);
    expect(show(v)).toBe(after);
    expect(formatState(v.state)[kind]).toBe(true);
    toggleInline(v, kind);
    expect(show(v)).toBe(before);
  });
  it("takes the word at the cursor and keeps the cursor in it", () => {
    expect(run("Ein Wo‸rt hier", (v) => toggleInline(v, "bold"))).toBe("Ein *Wo‸rt* hier");
    expect(run("Ein *Wo‸rt* hier", (v) => toggleInline(v, "bold"))).toBe("Ein Wo‸rt hier");
  });
  it("opens an empty pair where there is no word", () => {
    expect(run("Ein ‸ ", (v) => toggleInline(v, "bold"))).toBe("Ein *‸* ");
  });
  it("leaves spaces at the edges outside", () => {
    expect(run("Ein« Wort »hier", (v) => toggleInline(v, "bold"))).toBe("Ein *«Wort»* hier");
  });
  it("uses the function inside words and across paragraphs, and removes it", () => {
    expect(run("Schall«druck»pegel", (v) => toggleInline(v, "bold"))).toBe("Schall#strong[«druck»]pegel");
    expect(run("Schall#strong[«druck»]pegel", (v) => toggleInline(v, "bold"))).toBe("Schall«druck»pegel");
    expect(run("«eins\n\nzwei»", (v) => toggleInline(v, "italic"))).toBe("#emph[«eins\n\nzwei»]");
    expect(run("a«b»(c)", (v) => toggleInline(v, "bold"))).toBe("a#strong[«b»];(c)");
    expect(run("a#strong[«b»];(c)", (v) => toggleInline(v, "bold"))).toBe("a«b»(c)");
  });
  it("combines bold and italic", () => {
    const v = open("*Ein «Wort» hier*");
    toggleInline(v, "italic");
    expect(show(v)).toBe("*Ein _«Wort»_ hier*");
    expect(formatState(v.state)).toMatchObject({ bold: true, italic: true });
  });
  it("refuses in code, comments, raw text and read-only files", () => {
    for (const text of ["#let a‸bc = 3", "// ein Wo‸rt", "```py\nx_‸y\n```", "#image(\"a‸b.png\")"]) {
      const v = open(text);
      expect(formatState(v.state).inline, text).toBe(false);
      expect(toggleInline(v, "bold"), text).toBe(false);
      expect(show(v)).toBe(text);
    }
    const v = open("Ein «Wort»", true);
    expect(toggleInline(v, "bold")).toBe(false);
    expect(show(v)).toBe("Ein «Wort»");
  });
  it("works inside content blocks of functions", () => {
    expect(run("#figure(table([«a»], [b]))", (v) => toggleInline(v, "bold"))).toBe("#figure(table([*«a»*], [b]))");
  });
});

describe("lines", () => {
  it("sets, changes and removes headings", () => {
    expect(run("Ti‸tel", (v) => setHeading(v, 2))).toBe("== Ti‸tel");
    expect(run("== Ti‸tel", (v) => setHeading(v, 1))).toBe("= Ti‸tel");
    expect(run("== Ti‸tel", (v) => setHeading(v, 0))).toBe("Ti‸tel");
    expect(run("- Pu‸nkt", (v) => setHeading(v, 1))).toBe("= Pu‸nkt");
    expect(formatState(open("=== Ti‸tel").state).heading).toBe(3);
  });
  it("turns lines into lists, switches and removes them", () => {
    const v = open("«eins\n\n  zwei\ndrei»");
    toggleList(v, "bullet");
    expect(v.state.doc.toString()).toBe("- eins\n\n  - zwei\n- drei");
    toggleList(v, "numbered");
    expect(v.state.doc.toString()).toBe("+ eins\n\n  + zwei\n+ drei");
    toggleList(v, "numbered");
    expect(v.state.doc.toString()).toBe("eins\n\n  zwei\ndrei");
  });
  it("does not take the line a selection only touches", () => {
    const v = open("«eins\n»zwei");
    toggleList(v, "bullet");
    expect(v.state.doc.toString()).toBe("- eins\nzwei");
  });
  it("starts a list on an empty line, not in code", () => {
    expect(run("‸", (v) => toggleList(v, "bullet"))).toBe("- ‸");
    expect(run("#table(\n  colu‸mns: 3,\n)", (v) => toggleList(v, "bullet"))).toBe("#table(\n  colu‸mns: 3,\n)");
  });
});

describe("inserts", () => {
  const texts = { caption: "Beschriftung", label: "name", column: "Spalte" };
  it("link around the selection or an address", () => {
    expect(run("Siehe «hier»", (v) => insertLink(v, { linkText: "Text" }))).toBe('Siehe #link("«https://»")[hier]');
    expect(run("«https://typst.app»", (v) => insertLink(v, { linkText: "Text" }))).toBe('#link("https://typst.app")[«Text»]');
  });
  it("keeps braces and backslashes of a linked text", () => {
    const v = open("«a {b} \\# c»");
    insertLink(v, { linkText: "Text" });
    expect(v.state.doc.toString()).toBe('#link("https://")[a {b} \\# c]');
  });
  it("reference with a space after a word", () => {
    expect(run("siehe ‸", insertReference)).toBe("siehe @‸");
    expect(run("siehe‸", insertReference)).toBe("siehe @‸");
  });
  it("equation, figure and table on lines of their own", () => {
    expect(run("Text‸\nmehr", insertEquation)).toBe("Text\n\n$ ‸ $\n\nmehr");
    expect(run("‸", (v) => insertFigure(v, texts))).toBe('#figure(\n  image("‸", width: 80%),\n  caption: [Beschriftung],\n) <fig:name>');
    const v = open("‸");
    insertTable(v, texts);
    const doc = v.state.doc.toString();
    expect(doc).toContain("[*Spalte 1*], [*Spalte 2*], [*Spalte 3*],");
    expect(doc).toContain(") <tab:name>");
  });
  it("does not insert blocks into code", () => {
    for (const text of ["#let f(\n  a‸b,\n) = 3", "#figu‸re(\n  [x],\n)", "$\n  x‸ + 1\n$", "```\nx‸\n```"]) {
      const v = open(text);
      expect(formatState(v.state).insert, text).toBe(false);
      expect(insertEquation(v), text).toBe(false);
      expect(show(v)).toBe(text);
    }
    expect(run("#let a‸bc = 3", insertEquation)).toBe("#let abc = 3\n\n$ ‸ $");
  });
  it("does not make headings inside a formula", () => {
    expect(setHeading(open("$\n  x‸ + 1\n$"), 1)).toBe(false);
  });
});
