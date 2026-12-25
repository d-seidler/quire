import { getLocale, setLocale } from "../i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { yUndoManagerKeymap } from "y-codemirror.next";
import { EditorView } from "@codemirror/view";
import { createMockBackend } from "../api/mock";
import type { Backend } from "../api/backend";
import { Bus } from "../bus";
import { createEditor, STATE_DELAY_MS, type EditorHandle } from "./index";

const FILES = {
  "main.typ": "= Titel\nHallo Welt\nHallo Mond\n",
  "kapitel/a.typ": "Kapitel A\nzweite Zeile\n",
};

let container: HTMLElement;
let backend: Backend;
let bus: Bus;
let editor: EditorHandle;
const undo = (v: EditorView) => yUndoManagerKeymap[0].run!(v);

const view = () => EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor:not([hidden])")!)!;
const tabEl = (path: string) => container.querySelector<HTMLElement>(`.editor-tab[data-path="${path}"]`)!;

// jsdom has no layout: CodeMirror measures text ranges when it scrolls.
if (!("getClientRects" in Range.prototype)) {
  Object.assign(Range.prototype, {
    getClientRects: () => Object.assign([], { item: () => null }),
    getBoundingClientRect: () => new DOMRect(),
  });
}

const originalLocale = getLocale();
beforeEach(() => {
  setLocale("de");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  container = document.createElement("div");
  document.body.append(container);
  backend = createMockBackend({ ...FILES });
  bus = new Bus();
  editor = createEditor(container, backend, bus);
});

afterEach(() => {
  setLocale(originalLocale);
  editor.destroy();
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("applyEdit", () => {
  it("replaces a unique match, saves, and one undo restores it", async () => {
    await editor.open("main.typ");
    view().dispatch({ changes: { from: 0, insert: "X" }, userEvent: "input.type" });
    const n = await editor.applyEdit("main.typ", "Welt", "Erde", false);
    expect(n).toBe(1);
    const expected = "X" + FILES["main.typ"].replace("Welt", "Erde");
    expect(view().state.doc.toString()).toBe(expected);
    expect(await backend.readFile("main.typ")).toBe(expected);
    expect(editor.isDirty("main.typ")).toBe(false);

    undo(view());
    expect(view().state.doc.toString()).toBe("X" + FILES["main.typ"]);
  });

  it("replaceAll replaces every match and returns the count", async () => {
    await editor.open("main.typ");
    expect(await editor.applyEdit("main.typ", "Hallo", "Servus", true)).toBe(2);
    expect(view().state.doc.toString()).toBe("= Titel\nServus Welt\nServus Mond\n");
    undo(view());
    expect(view().state.doc.toString()).toBe(FILES["main.typ"]);
  });

  it("rejects missing and ambiguous matches without changing anything", async () => {
    const write = vi.spyOn(backend, "writeFile");
    await editor.open("main.typ");
    await expect(editor.applyEdit("main.typ", "Mars", "x", false)).rejects.toThrow(
      "„Mars“ kommt in main.typ nicht vor",
    );
    await expect(editor.applyEdit("main.typ", "Hallo", "x", false)).rejects.toThrow(
      "„Hallo“ kommt 2-mal vor: mehr Kontext angeben oder replaceAll setzen",
    );
    const long = "y".repeat(100);
    await expect(editor.applyEdit("main.typ", long, "x", false)).rejects.toThrow(
      `„${"y".repeat(59)}…“ kommt in main.typ nicht vor`,
    );
    expect(view().state.doc.toString()).toBe(FILES["main.typ"]);
    expect(write).not.toHaveBeenCalled();
  });

  it("rejects unreadable files", async () => {
    await expect(editor.applyEdit("fehlt.typ", "a", "b", false)).rejects.toThrow("fehlt.typ nicht gefunden");
  });

  it("opens a file that is not open yet and activates it", async () => {
    await editor.open("main.typ");
    expect(await editor.applyEdit("kapitel/a.typ", "zweite", "dritte", false)).toBe(1);
    expect(editor.activePath()).toBe("kapitel/a.typ");
    expect(view().state.doc.toString()).toBe("Kapitel A\ndritte Zeile\n");
    expect(await backend.readFile("kapitel/a.typ")).toBe("Kapitel A\ndritte Zeile\n");
    // Our own save coming back from disk is no conflict.
    await editor.reloadFromDisk(["kapitel/a.typ"]);
    expect(tabEl("kapitel/a.typ").classList.contains("conflict")).toBe(false);
  });
});

describe("writeText", () => {
  it("replaces an open file undoably and saves", async () => {
    await editor.open("main.typ");
    await editor.writeText("main.typ", "neu\n");
    expect(view().state.doc.toString()).toBe("neu\n");
    expect(await backend.readFile("main.typ")).toBe("neu\n");
    expect(editor.isDirty("main.typ")).toBe(false);
    undo(view());
    expect(view().state.doc.toString()).toBe(FILES["main.typ"]);
  });

  it("creates a missing file and opens it", async () => {
    await editor.writeText("neu/b.typ", "Inhalt\n");
    expect(await backend.readFile("neu/b.typ")).toBe("Inhalt\n");
    expect(editor.activePath()).toBe("neu/b.typ");
    expect(view().state.doc.toString()).toBe("Inhalt\n");
    expect(editor.isDirty("neu/b.typ")).toBe(false);
  });
});

describe("editor-state", () => {
  it("is emitted once per burst with path, cursor, selection and open tabs", async () => {
    const state = vi.fn();
    bus.on("editor-state", state);
    await editor.open("kapitel/a.typ");
    await editor.open("main.typ", { line: 1, character: 2 });
    view().dispatch({ changes: { from: 0, insert: "X" } });
    view().dispatch({ selection: { anchor: 9, head: 14 } });
    vi.advanceTimersByTime(STATE_DELAY_MS - 10);
    expect(state).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    expect(state).toHaveBeenCalledTimes(1);
    expect(state).toHaveBeenCalledWith({
      path: "main.typ",
      cursor: { line: 1, character: 5 },
      selection: "Hallo",
      open: [
        { path: "kapitel/a.typ", dirty: false },
        { path: "main.typ", dirty: true },
      ],
    });
  });

  it("reports empty selection as null and follows renames", async () => {
    const state = vi.fn();
    bus.on("editor-state", state);
    await editor.open("kapitel/a.typ", { line: 0, character: 3 });
    await backend.renamePath("kapitel", "teile");
    editor.moved("kapitel", "teile");
    await vi.waitFor(() => expect(editor.activePath()).toBe("teile/a.typ"));
    vi.advanceTimersByTime(STATE_DELAY_MS);
    expect(state).toHaveBeenLastCalledWith({
      path: "teile/a.typ",
      cursor: { line: 0, character: 3 },
      selection: null,
      open: [{ path: "teile/a.typ", dirty: false }],
    });
  });
});
