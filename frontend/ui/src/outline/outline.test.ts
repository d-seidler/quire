import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkBundles, setLocale } from "../i18n";
import { collectHeadings, createOutline, resolvePath, scan } from "./index";

const files = (map: Record<string, string>) => async (path: string) => {
  if (!(path in map)) throw new Error(`missing ${path}`);
  return map[path];
};

describe("scan", () => {
  it("finds headings with level, text and position", () => {
    const items = scan("= Intro\ntext\n== Sub <sub>\n  === Deep // note\n=not a heading\n");
    expect(items).toEqual([
      { kind: "heading", level: 1, text: "Intro", line: 0, character: 0 },
      { kind: "heading", level: 2, text: "Sub", line: 2, character: 0 },
      { kind: "heading", level: 3, text: "Deep", line: 3, character: 2 },
    ]);
  });

  it("skips headings in comments and raw blocks", () => {
    const text = [
      "// = commented",
      "/* = block",
      "= still comment /* nested */",
      "*/",
      "= Real",
      "```typ",
      "= in raw",
      "```",
      "`= inline` text",
      "= After raw",
      "#include \"a.typ\" // = no",
    ].join("\n");
    expect(scan(text)).toEqual([
      { kind: "heading", level: 1, text: "Real", line: 4, character: 0 },
      { kind: "heading", level: 1, text: "After raw", line: 9, character: 0 },
      { kind: "include", target: "a.typ", line: 10 },
    ]);
  });

  it("resolves include paths relative to the including file", () => {
    expect(resolvePath("main.typ", "kapitel/a.typ")).toBe("kapitel/a.typ");
    expect(resolvePath("kapitel/a.typ", "b.typ")).toBe("kapitel/b.typ");
    expect(resolvePath("kapitel/a.typ", "../c.typ")).toBe("c.typ");
    expect(resolvePath("kapitel/a.typ", "./x/../d.typ")).toBe("kapitel/d.typ");
    expect(resolvePath("kapitel/a.typ", "/root.typ")).toBe("root.typ");
  });
});

describe("collectHeadings", () => {
  it("follows includes in document order", async () => {
    const read = files({
      "main.typ": '= Einleitung\n#include "kap/a.typ"\n= Schluss\n',
      "kap/a.typ": '== A\n#include "b.typ"\n== A2\n',
      "kap/b.typ": "=== B\n",
    });
    const h = await collectHeadings("main.typ", read);
    expect(h.map((x) => `${x.level}:${x.text}:${x.path}:${x.pos.line}`)).toEqual([
      "1:Einleitung:main.typ:0",
      "2:A:kap/a.typ:0",
      "3:B:kap/b.typ:0",
      "2:A2:kap/a.typ:2",
      "1:Schluss:main.typ:2",
    ]);
  });

  it("is cycle-safe and skips missing files", async () => {
    const read = vi.fn(
      files({
        "main.typ": '= M\n#include "a.typ"\n#include "missing.typ"\n',
        "a.typ": '= A\n#include "main.typ"\n#include "a.typ"\n',
      }),
    );
    const h = await collectHeadings("main.typ", read);
    expect(h.map((x) => x.text)).toEqual(["M", "A"]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("includes a file twice when the document does", async () => {
    const read = files({ "main.typ": '#include "x.typ"\n#include "x.typ"\n', "x.typ": "= X\n" });
    expect((await collectHeadings("main.typ", read)).map((x) => x.text)).toEqual(["X", "X"]);
  });
});

describe("outline panel", () => {
  let container: HTMLElement;
  beforeEach(() => {
    setLocale("de");
    container = document.createElement("div");
    document.body.append(container);
  });
  afterEach(() => container.remove());

  it("renders an indented tree and jumps on click", async () => {
    const onJump = vi.fn();
    const outline = createOutline(container, {
      readFile: files({ "main.typ": "= Eins\n== Zwei\n" }),
      main: () => "main.typ",
      onJump,
    });
    await outline.refresh();
    const items = [...container.querySelectorAll<HTMLButtonElement>(".ol-item")];
    expect(items.map((b) => b.textContent)).toEqual(["Eins", "Zwei"]);
    expect(items[0].style.paddingLeft).toBe("14px");
    expect(items[1].style.paddingLeft).toBe("28px");
    items[1].click();
    expect(onJump).toHaveBeenCalledWith("main.typ", { line: 1, character: 0 });
  });

  it("folds to its header and remembers it", async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) });
    const readFile = vi.fn(files({ "main.typ": "= Eins\n" }));
    const make = () => createOutline(container, { readFile, main: () => "main.typ", onJump: () => {}, collapseKey: "k" });
    let outline = make();
    const title = () => container.querySelector<HTMLButtonElement>(".ol-title")!;
    expect(outline.collapsed()).toBe(false);
    title().click();
    expect(outline.collapsed()).toBe(true);
    expect(title().getAttribute("aria-expanded")).toBe("false");
    outline.destroy();
    outline = make();
    expect(outline.collapsed()).toBe(true);
    expect(readFile).not.toHaveBeenCalled();
    title().click(); // unfolding reads the headings
    await vi.waitFor(() => expect(container.querySelector(".ol-item")?.textContent).toBe("Eins"));
    vi.unstubAllGlobals();
  });

  it("shows empty states and relabels", async () => {
    let main: string | null = null;
    const outline = createOutline(container, { readFile: files({ "main.typ": "text" }), main: () => main, onJump: () => {} });
    await outline.refresh();
    expect(container.querySelector(".ol-empty")?.textContent).toBe("Keine Hauptdatei");
    main = "main.typ";
    await outline.refresh();
    expect(container.querySelector(".ol-empty")?.textContent).toBe("Keine Überschriften");
    expect(container.querySelector(".ol-title")?.textContent).toBe("Gliederung");
    setLocale("en");
    outline.relabel();
    expect(container.querySelector(".ol-title")?.textContent).toBe("Outline");
    expect(container.querySelector(".ol-empty")?.textContent).toBe("No headings");
    outline.destroy();
    expect(container.children.length).toBe(0);
  });

  it("has the same keys in both languages", () => {
    expect(checkBundles().filter((p) => p.startsWith("outline."))).toEqual([]);
  });
});
