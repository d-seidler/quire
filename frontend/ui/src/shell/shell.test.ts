import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Bus } from "../bus";
import { checkBundles, setLocale } from "../i18n";
import { createShell, railTitle, type MenuItem, type ShellHandle, type ShellOptions } from "./index";

const KEY = "quire.shell.test";

// Node's own (disabled) localStorage shadows jsdom's: use an in-memory one.
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
});

let root: HTMLElement;
let shell: ShellHandle | null = null;

function create(opts: Partial<ShellOptions> = {}): ShellHandle {
  shell?.destroy();
  shell = createShell(root, {
    bus: new Bus(),
    rail: (["help", "files", "search", "outline"] as const).map((name) => ({ name, title: railTitle(name) })),
    storageKey: KEY,
    ...opts,
  });
  return shell;
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
const col = (name: string) => $(`.qs-${name}-col`);
const key = (k: string, init: KeyboardEventInit = {}) =>
  window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...init }));

beforeEach(() => {
  store.clear();
  setLocale("de");
  root = document.createElement("div");
  root.append(document.createElement("p")); // replaced by the frame
  document.body.append(root);
});

afterEach(() => {
  shell?.destroy();
  shell = null;
  root.remove();
});

describe("shell frame", () => {
  it("builds top bar, rail (help last), columns and bottom bar with slots", () => {
    const s = create();
    expect(root.querySelector("p")).toBeNull();
    const rail = [...root.querySelectorAll<HTMLElement>(".qs-rail-btn")].map((b) => b.dataset.rail);
    expect(rail).toEqual(["files", "search", "outline", "help"]);
    expect($(".qs-top").contains(s.slots.topLeft)).toBe(true);
    expect($(".qs-top").contains(s.slots.topCenter)).toBe(true);
    expect($(".qs-top").contains(s.slots.topRight)).toBe(true);
    expect($(".qs-top").contains(s.slots.topEnd)).toBe(true);
    expect($(".qs-top .qs-modes")).not.toBeNull();
    expect(col("editor").contains(s.slots.editor)).toBe(true);
    expect(col("review").contains(s.slots.review)).toBe(true);
    expect(col("pdf").contains(s.slots.pdf)).toBe(true);
    expect(col("pdf").contains(s.slots.logs)).toBe(true);
    expect($(".qs-bottom").contains(s.slots.status)).toBe(true);
    expect(s.slots.panel("outline").dataset.panel).toBe("outline");
    expect(() => s.slots.panel("chat")).toThrow();
  });

  it("opens one panel at a time; clicking the open entry closes it", () => {
    const s = create();
    expect(s.activePanel()).toBe("files");
    expect(s.slots.panel("files").hidden).toBe(false);
    $('[data-rail="outline"]').click();
    expect(s.activePanel()).toBe("outline");
    expect(s.slots.panel("files").hidden).toBe(true);
    expect(s.slots.panel("outline").hidden).toBe(false);
    expect($('[data-rail="outline"]').getAttribute("aria-pressed")).toBe("true");
    expect($('[data-rail="files"]').getAttribute("aria-pressed")).toBe("false");
    $('[data-rail="outline"]').click();
    expect(s.activePanel()).toBeNull();
    expect(col("panel").hidden).toBe(true);
  });

  it("respects initialPanel and remembers the open panel", () => {
    let s = create({ initialPanel: null });
    expect(s.activePanel()).toBeNull();
    s.openPanel("search");
    s = create();
    expect(s.activePanel()).toBe("search");
  });

  it("toggles the last panel with ⌘B / Ctrl+B, not while typing in a field", () => {
    const s = create();
    s.openPanel("outline");
    key("b", { metaKey: true });
    expect(s.activePanel()).toBeNull();
    key("b", { ctrlKey: true });
    expect(s.activePanel()).toBe("outline");
    const input = document.createElement("input");
    root.append(input);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "b", metaKey: true, bubbles: true }));
    expect(s.activePanel()).toBe("outline");
  });

  it("shows rail badges", () => {
    const s = create();
    s.setRailBadge("search", 3);
    const badge = $('[data-rail="search"] .qs-badge');
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe("3");
    s.setRailBadge("search", null);
    expect(badge.hidden).toBe(true);
  });

  it("switches view modes and stores the mode", () => {
    const s = create();
    expect(s.viewMode()).toBe("both");
    $('.qs-mode[data-mode="editor"]').click();
    expect(s.viewMode()).toBe("editor");
    expect(col("pdf").hidden).toBe(true);
    expect(col("editor").hidden).toBe(false);
    s.setViewMode("pdf");
    expect(col("pdf").hidden).toBe(false);
    expect(col("editor").hidden).toBe(true);
    expect(col("panel").hidden).toBe(true);
    expect($('.qs-mode[data-mode="pdf"]').getAttribute("aria-pressed")).toBe("true");
    expect(create().viewMode()).toBe("pdf");
  });

  it("opening a panel in PDF mode brings the editor side back", () => {
    const s = create();
    s.setViewMode("pdf");
    s.openPanel("outline");
    expect(s.viewMode()).toBe("both");
    expect(col("panel").hidden).toBe(false);
  });

  it("shows and hides review and logs without moving slotted nodes", () => {
    const s = create();
    const content = document.createElement("div");
    s.slots.review.append(content);
    const editorContent = document.createElement("div");
    s.slots.editor.append(editorContent);
    const changes = vi.fn();
    s.onLayoutChange(changes);
    expect(s.reviewVisible()).toBe(false);
    expect(col("review").hidden).toBe(true);
    s.setReviewVisible(true);
    expect(col("review").hidden).toBe(false);
    expect(s.logsVisible()).toBe(false);
    s.setLogsVisible(true);
    expect($(".qs-logs-wrap").hidden).toBe(false);
    s.setViewMode("pdf");
    s.setViewMode("both");
    s.openPanel(null);
    expect(changes).toHaveBeenCalledTimes(5);
    expect(content.parentElement).toBe(s.slots.review);
    expect(editorContent.parentElement).toBe(s.slots.editor);
    expect(s.slots.editor.isConnected).toBe(true);
    s.setLogsVisible(false);
    expect($(".qs-logs-wrap").hidden).toBe(true);
  });

  it("drags a splitter, stores the width and resets it on double-click", () => {
    const s = create();
    s.setReviewVisible(true);
    const rect = (width: number) => () => ({ width, height: 600 }) as DOMRect;
    col("review").getBoundingClientRect = rect(280);
    col("editor").getBoundingClientRect = rect(600);
    const split = $('[data-split="review"]');
    split.dispatchEvent(new MouseEvent("mousedown", { clientX: 700, button: 0, bubbles: true }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 650 }));
    window.dispatchEvent(new MouseEvent("mouseup", {}));
    expect(col("review").style.width).toBe("330px");
    expect(JSON.parse(store.get(`${KEY}.widths`)!)).toEqual({ review: 330 });
    // Never narrower than the minimum, never wider than the editor allows.
    split.dispatchEvent(new MouseEvent("mousedown", { clientX: 700, button: 0, bubbles: true }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 2000 }));
    window.dispatchEvent(new MouseEvent("mouseup", {}));
    expect(col("review").style.width).toBe("200px");
    split.dispatchEvent(new MouseEvent("mousedown", { clientX: 700, button: 0, bubbles: true }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: -2000 }));
    window.dispatchEvent(new MouseEvent("mouseup", {}));
    expect(col("review").style.width).toBe(`${280 + 600 - 240}px`);

    // A new frame starts with the review hidden but keeps the stored width.
    expect(create().reviewVisible()).toBe(false);
    shell!.setReviewVisible(true);
    expect(col("review").style.width).toBe("640px");
    $('[data-split="review"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(col("review").style.width).toBe("280px");
    expect(store.has(`${KEY}.widths`)).toBe(false);
  });

  it("keeps a panel width per panel and resets the layout", () => {
    store.set(`${KEY}.widths`, JSON.stringify({ "panel:files": 300, pdf: 500 }));
    store.set(`${KEY}.mode`, "editor");
    const s = create();
    expect(col("panel").style.width).toBe("300px");
    expect(col("pdf").style.flex).toBe("0 1 500px");
    s.openPanel("help");
    expect(col("panel").style.width).toBe("440px");
    s.resetLayout?.();
    expect(s.viewMode()).toBe("both");
    expect(col("pdf").style.flex).toBe("");
    s.openPanel("files");
    expect(col("panel").style.width).toBe("260px");
  });
});

describe("shell menu", () => {
  const items = (run = vi.fn()): MenuItem[] => [
    { id: "lang", section: "settings", label: "Sprache", run },
    { id: "open", section: "file", label: "Ordner öffnen", shortcut: "⌘O", run },
    { id: "help", section: "help", label: "Hilfe", shortcut: "F1", run },
    { id: "export", section: "file", label: "PDF exportieren", shortcut: "⌘E", run, disabled: () => true },
  ];

  it("groups items by section with separators and shortcuts", () => {
    const s = create();
    s.setMenu(items());
    $(".qs-menu-btn").click();
    const menu = $(".qs-menu");
    expect(menu.hidden).toBe(false);
    const kids = [...menu.children].map((c) =>
      c.classList.contains("qs-menu-sep") ? "|" : (c as HTMLElement).dataset.menu,
    );
    expect(kids).toEqual(["open", "export", "|", "lang", "|", "help"]);
    expect($('[data-menu="open"] .qs-menu-key').textContent).toBe("⌘O");
    expect($<HTMLButtonElement>('[data-menu="export"]').disabled).toBe(true);
  });

  it("runs an item and closes; keyboard navigation; Escape closes", () => {
    const run = vi.fn();
    const s = create();
    s.setMenu(items(run));
    const btn = $<HTMLButtonElement>(".qs-menu-btn");
    btn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const menu = $(".qs-menu");
    expect(menu.hidden).toBe(false);
    expect(document.activeElement).toBe($('[data-menu="open"]'));
    // The disabled "export" is skipped.
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe($('[data-menu="lang"]'));
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(document.activeElement).toBe($('[data-menu="help"]'));
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(menu.hidden).toBe(true);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(btn);

    btn.click();
    $('[data-menu="lang"]').click();
    expect(run).toHaveBeenCalledTimes(1);
    expect(menu.hidden).toBe(true);
  });

  it("closes on a click outside", () => {
    const s = create();
    s.setMenu(items());
    $(".qs-menu-btn").click();
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect($(".qs-menu").hidden).toBe(true);
  });
});

describe("shell texts", () => {
  it("relabels after setLocale", () => {
    const s = create();
    expect($(".qs-menu-btn").textContent).toBe("Menü");
    expect($('.qs-mode[data-mode="both"]').textContent).toBe("Beides");
    expect($('[data-rail="outline"]').getAttribute("aria-label")).toBe("Gliederung");
    setLocale("en");
    s.relabel();
    expect($(".qs-menu-btn").textContent).toBe("Menu");
    expect($('.qs-mode[data-mode="both"]').textContent).toBe("Both");
    expect($('[data-rail="outline"]').getAttribute("aria-label")).toBe("Outline");
    expect($('[data-rail="outline"]').title).toContain("⌘B");
  });

  it("has the same keys in both languages", () => {
    expect(checkBundles().filter((p) => p.startsWith("shell."))).toEqual([]);
  });
});
