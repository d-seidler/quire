import { checkBundles, getLocale, setLocale } from "../i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { forEachDiagnostic } from "@codemirror/lint";
import { createMockBackend } from "../api/mock";
import type { Backend } from "../api/backend";
import { Bus } from "../bus";
import { createEditor, UPDATE_DELAY_MS, type EditorHandle } from "./index";

const FILES = {
  "main.typ": "= Titel\nHallo Welt\n",
  "kapitel/a.typ": "Kapitel A\nzweite Zeile\n",
};

let container: HTMLElement;
let backend: Backend;
let bus: Bus;
let editor: EditorHandle;

const view = () => EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor:not([hidden])")!)!;
const tabEl = (path: string) => container.querySelector<HTMLElement>(`.editor-tab[data-path="${path}"]`)!;
const type = (text: string, at = view().state.selection.main.head) =>
  view().dispatch({
    changes: { from: at, insert: text },
    selection: { anchor: at + text.length },
    userEvent: "input.type",
  });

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

it("relabels the mounted editor", () => {
  setLocale("en");
  editor.relabel();
  expect(container.querySelector(".editor-empty")?.textContent).toBe("No file open");
  expect(checkBundles()).toEqual([]);
});

afterEach(() => {
  setLocale(originalLocale);
  editor.destroy();
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("editor", () => {
  it("open reads the file, activates it and sets the cursor", async () => {
    const read = vi.spyOn(backend, "readFile");
    await editor.open("kapitel/a.typ", { line: 1, character: 3 });
    expect(read).toHaveBeenCalledWith("kapitel/a.typ");
    expect(editor.activePath()).toBe("kapitel/a.typ");
    expect(view().state.doc.toString()).toBe(FILES["kapitel/a.typ"]);
    expect(view().state.selection.main.head).toBe(10 + 3);
    expect(tabEl("kapitel/a.typ").classList.contains("active")).toBe(true);

    // Re-opening does not read again.
    await editor.open("kapitel/a.typ");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("switching tabs keeping content and only displays the active tab's .cm-editor", async () => {
    const visibleEditors = () =>
      [...container.querySelectorAll<HTMLElement>(".editor-body > .cm-editor")].filter(
        (el) => !el.hidden && el.style.display !== "none" && getComputedStyle(el).display !== "none",
      );
    const activeText = () => {
      const vis = visibleEditors();
      expect(vis).toHaveLength(1);
      return EditorView.findFromDOM(vis[0])!.state.doc.toString();
    };

    await editor.open("main.typ");
    expect(visibleEditors()).toHaveLength(1);
    expect(activeText()).toBe(FILES["main.typ"]);
    type("X", 0);
    view().scrollDOM.scrollTop = 140;

    await editor.open("kapitel/a.typ");
    const allEditors = [...container.querySelectorAll<HTMLElement>(".editor-body > .cm-editor")];
    expect(allEditors).toHaveLength(2);
    expect(visibleEditors()).toHaveLength(1);
    expect(activeText()).toBe(FILES["kapitel/a.typ"]);
    const inactiveMain = allEditors.find((el) => el !== visibleEditors()[0])!;
    expect(inactiveMain.hidden).toBe(true);
    expect(inactiveMain.style.display).toBe("none");
    expect(getComputedStyle(inactiveMain).display).toBe("none");

    // Switch back and forth via tab clicks and verify content + scroll position.
    tabEl("main.typ").click();
    expect(editor.activePath()).toBe("main.typ");
    expect(activeText()).toBe("X" + FILES["main.typ"]);
    expect(view().scrollDOM.scrollTop).toBe(140);

    tabEl("kapitel/a.typ").click();
    expect(editor.activePath()).toBe("kapitel/a.typ");
    expect(activeText()).toBe(FILES["kapitel/a.typ"]);

    await editor.open("main.typ");
    expect(activeText()).toBe("X" + FILES["main.typ"]);
    expect(editor.isDirty("main.typ")).toBe(true);
    expect(editor.isDirty("kapitel/a.typ")).toBe(false);
  });

  it("has tabs, formatting buttons and body; .editor-tabs empty without open files", async () => {
    const tabBar = container.querySelector<HTMLElement>(".editor-tabs")!;
    const body = container.querySelector<HTMLElement>(".editor-body")!;
    const bar = container.querySelector<HTMLElement>(".format-bar")!;
    expect([...container.children]).toEqual([tabBar, bar, body]);
    expect(bar.hidden).toBe(true);

    // Empty before opening any tab, populated when open, empty again after closing.
    expect(tabBar.matches(":empty")).toBe(true);
    await editor.open("main.typ");
    expect(tabBar.matches(":empty")).toBe(false);
    expect(tabBar.contains(tabEl("main.typ"))).toBe(true);
    tabEl("main.typ").querySelector<HTMLElement>(".editor-tab-close")!.click();
    expect(tabBar.matches(":empty")).toBe(true);
    expect(bar.hidden).toBe(true);
  });

  it("formatting buttons follow the cursor, change the text and can be undone", async () => {
    const button = (key: string) => container.querySelector<HTMLButtonElement>(`[data-format="${key}"]`)!;
    const style = container.querySelector<HTMLSelectElement>(".format-style")!;
    await editor.open("main.typ", { line: 1, character: 2 });
    expect(container.querySelector<HTMLElement>(".format-bar")!.hidden).toBe(false);
    expect(style.value).toBe("0");
    expect(button("undo").disabled).toBe(true);

    button("bold").click();
    expect(view().state.doc.toString()).toBe("= Titel\n*Hallo* Welt\n");
    expect(button("bold").getAttribute("aria-pressed")).toBe("true");
    expect(button("undo").disabled).toBe(false);
    button("undo").click();
    expect(view().state.doc.toString()).toBe(FILES["main.typ"]);
    expect(button("bold").getAttribute("aria-pressed")).toBe("false");
    button("redo").click();
    expect(view().state.doc.toString()).toBe("= Titel\n*Hallo* Welt\n");

    view().dispatch({ selection: { anchor: 3 } });
    expect(style.value).toBe("1");
    style.value = "3";
    style.dispatchEvent(new Event("change"));
    expect(view().state.doc.line(1).text).toBe("=== Titel");
  });

  it("shows formatting buttons for reviewers, not for readers", async () => {
    for (const [role, hidden] of [["read", true], ["review", false], ["edit", false]] as const) {
      const box = document.createElement("div");
      document.body.append(box);
      const other = createEditor(box, createMockBackend({ ...FILES }), new Bus(), { role: () => role });
      await other.open("main.typ");
      expect(box.querySelector<HTMLElement>(".format-bar")!.hidden, role).toBe(hidden);
      other.destroy();
      box.remove();
    }
  });

  it("shows no formatting buttons for other files", async () => {
    const bar = () => container.querySelector<HTMLElement>(".format-bar")!;
    await backend.createFile("literatur.bib");
    await editor.open("literatur.bib");
    expect(bar().hidden).toBe(true);
    await editor.open("main.typ");
    expect(bar().hidden).toBe(false);
  });

  it("a click on the scrollbar keeps the focus in the text (WebKit jumped back to the cursor)", async () => {
    await editor.open("main.typ");
    const v = view();
    v.focus();
    const onScroller = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    v.scrollDOM.dispatchEvent(onScroller);
    expect(onScroller.defaultPrevented).toBe(true);
    // Clicks into the text stay CodeMirror's business.
    const onText = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    v.contentDOM.querySelector(".cm-line")!.dispatchEvent(onText);
    expect(v.hasFocus).toBe(true);
  });

  it("typing calls updateBuffer once after the debounce", async () => {
    const update = vi.spyOn(backend, "updateBuffer");
    await editor.open("main.typ");
    type("a");
    type("b");
    type("c");
    vi.advanceTimersByTime(UPDATE_DELAY_MS - 10);
    expect(update).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith("main.typ", "abc" + FILES["main.typ"]);
    expect(editor.isDirty()).toBe(true);
    expect(tabEl("main.typ").classList.contains("dirty")).toBe(true);
  });

  it("Mod-s saves the active tab and clears dirty state", async () => {
    const write = vi.spyOn(backend, "writeFile");
    await editor.open("main.typ");
    type("Neu ");
    view().contentDOM.dispatchEvent(
      // jsdom is not a Mac, so Mod = Ctrl.
      new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith("main.typ", "Neu " + FILES["main.typ"]));
    await vi.waitFor(() => expect(editor.isDirty("main.typ")).toBe(false));
    await vi.waitFor(() => expect(tabEl("main.typ").classList.contains("dirty")).toBe(false));
  });

  it("saveAll writes every dirty tab", async () => {
    const write = vi.spyOn(backend, "writeFile");
    await editor.open("main.typ");
    type("1");
    await editor.open("kapitel/a.typ");
    type("2");
    await editor.saveAll();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledWith("main.typ", "1" + FILES["main.typ"]);
    expect(write).toHaveBeenCalledWith("kapitel/a.typ", "2" + FILES["kapitel/a.typ"]);
    expect(editor.isDirty()).toBe(false);
    expect(await backend.readFile("main.typ")).toBe("1" + FILES["main.typ"]);
  });

  it("reloadFromDisk follows the disk for saved tabs and keeps unsaved local text", async () => {
    await editor.open("kapitel/a.typ", { line: 1, character: 2 });
    await editor.open("main.typ");
    type("lokal ", 0);

    // Simulate external edits.
    await backend.writeFile("kapitel/a.typ", "Neu\n" + FILES["kapitel/a.typ"]);
    await backend.writeFile("main.typ", "extern\n");
    await editor.reloadFromDisk(["main.typ", "kapitel/a.typ"]);

    expect(view().state.doc.toString()).toBe("lokal " + FILES["main.typ"]);
    expect(editor.isDirty("main.typ")).toBe(true);

    expect(editor.isDirty("kapitel/a.typ")).toBe(false);
    await editor.open("kapitel/a.typ");
    expect(view().state.doc.toString()).toBe("Neu\n" + FILES["kapitel/a.typ"]);
    // Cursor stays on the same text.
    expect(view().state.selection.main.head).toBe(4 + 10 + 2);
  });

  it("own saves coming back from disk change nothing", async () => {
    await editor.open("main.typ");
    type("A");
    await editor.saveAll();
    type("B");
    await editor.reloadFromDisk(["main.typ"]);
    expect(view().state.doc.toString()).toBe("AB" + FILES["main.typ"]);
    expect(editor.isDirty("main.typ")).toBe(true);
  });

  it("shows diagnostics of open files and re-applies them on open", async () => {
    await editor.open("main.typ");
    editor.setDiagnostics([
      {
        severity: "error",
        message: "kaputt",
        path: "main.typ",
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
        hints: ["so nicht"],
      },
      {
        severity: "warning",
        message: "hier auch",
        path: "kapitel/a.typ",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
        hints: [],
      },
    ]);
    const collect = () => {
      const out: { from: number; to: number; message: string }[] = [];
      forEachDiagnostic(view().state, (d, from, to) => out.push({ from, to, message: d.message }));
      return out;
    };
    expect(collect()).toEqual([{ from: 8, to: 13, message: "kaputt\nHinweis: so nicht" }]);
    await editor.open("kapitel/a.typ");
    expect(collect()).toEqual([{ from: 0, to: 7, message: "hier auch" }]);
  });

  it("Mod-j emits forward-sync with the cursor position", async () => {
    const sync = vi.fn();
    bus.on("forward-sync", sync);
    await editor.open("main.typ", { line: 1, character: 4 });
    view().contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true, cancelable: true }),
    );
    expect(sync).toHaveBeenCalledWith({ path: "main.typ", pos: { line: 1, character: 4 } });
  });
});

describe("renames and deletions", () => {
  it("tabs follow a renamed folder and keep their content", async () => {
    await editor.open("main.typ");
    await editor.open("kapitel/a.typ");
    type("neu ");
    await editor.saveAll();
    await backend.renamePath("kapitel", "teile");
    editor.moved("kapitel", "teile");
    await vi.waitFor(() => expect(editor.activePath()).toBe("teile/a.typ"));
    expect(tabEl("teile/a.typ").textContent).toContain("a.typ");
    expect(view().state.doc.toString()).toContain("neu ");
    // Clicking the renamed tab still works.
    tabEl("main.typ").click();
    tabEl("teile/a.typ").click();
    expect(editor.activePath()).toBe("teile/a.typ");
  });

  it("removed closes affected tabs without asking", async () => {
    const confirm = vi.spyOn(window, "confirm");
    await editor.open("main.typ");
    await editor.open("kapitel/a.typ");
    type("ungespeichert ");
    editor.removed("kapitel");
    await vi.runAllTimersAsync();
    expect(confirm).not.toHaveBeenCalled();
    expect(container.querySelector('.editor-tab[data-path="kapitel/a.typ"]')).toBeNull();
    expect(editor.activePath()).toBe("main.typ");
  });
});
