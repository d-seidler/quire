import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkBundles, getLocale, setLocale } from "../i18n";
import type { Backend } from "../api/backend";
import { createMockBackend } from "../api/mock";
import { Bus, type BusEvents } from "../bus";
import { createSidebar, type SidebarApp, type SidebarHandle } from "./index";

const initialLocale = getLocale();
beforeEach(() => setLocale("de"));
afterEach(() => setLocale(initialLocale));

const FILES: Record<string, string> = {
  "main.typ": "= Einleitung\nHallo Welt, <b>fett</b> Welt\n",
  "kapitel/a.typ": "Noch eine Welt\n",
  "kapitel/b.typ": "nichts\n",
  "bild.png": "",
};

interface Setup {
  container: HTMLElement;
  backend: Backend;
  bus: Bus;
  app: SidebarApp & {
    saveAll: ReturnType<typeof vi.fn>;
    reloadFromDisk: ReturnType<typeof vi.fn>;
    moved: ReturnType<typeof vi.fn>;
    removed: ReturnType<typeof vi.fn>;
  };
  sidebar: SidebarHandle;
  events: { [K in keyof BusEvents]?: BusEvents[K][] };
  calls: string[];
}

async function setup(): Promise<Setup> {
  const container = document.createElement("div");
  document.body.append(container);
  const backend = createMockBackend(FILES);
  const bus = new Bus();
  const calls: string[] = [];
  const app = {
    saveAll: vi.fn(async () => void calls.push("saveAll")),
    reloadFromDisk: vi.fn(async (paths: string[]) => void calls.push(`reload:${paths.join(",")}`)),
    moved: vi.fn((from: string, to: string) => void calls.push(`moved:${from}->${to}`)),
    removed: vi.fn((path: string) => void calls.push(`removed:${path}`)),
  };
  const events: Setup["events"] = {};
  for (const name of ["open-file", "preview-file", "set-main", "status"] as const) {
    bus.on(name, (p) => ((events[name] ??= []) as unknown[]).push(p));
  }
  const sidebar = createSidebar(container, backend, bus, app);
  sidebar.setProject({ root: "/p", main: "main.typ", files: await backend.listFiles() });
  return { container, backend, bus, app, sidebar, events, calls };
}

const row = (s: Setup, path: string) =>
  s.container.querySelector<HTMLElement>(`.sb-row[data-path="${path}"]`);

function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input"));
}

const inputs = (s: Setup) => s.container.querySelectorAll<HTMLInputElement>(".sb-input");

describe("sidebar tree", () => {
  let s: Setup;
  beforeEach(async () => (s = await setup()));
  afterEach(() => s.sidebar.destroy());

  it("renders the tree with directories first and highlights the main file", () => {
    const names = [...s.container.querySelectorAll(".sb-row")].map((r) => (r as HTMLElement).dataset.path);
    expect(names).toEqual(["kapitel", "bild.png", "main.typ"]);
    expect(row(s, "main.typ")!.classList.contains("sb-main")).toBe(true);
  });

  it("marks files with open review items and collapsed folders containing them", () => {
    s.sidebar.setReviewCounts([
      { path: "main.typ", suggestions: 3, comments: 1, ai: 0 },
      { path: "kapitel/a.typ", suggestions: 0, comments: 1, ai: 1 },
      { path: "kapitel/b.typ", suggestions: 0, comments: 0, ai: 0 },
    ]);
    const pill = row(s, "main.typ")!.querySelector<HTMLElement>(".sb-review-pill")!;
    expect(pill.textContent).toBe("4");
    expect(pill.title).toBe("3 Vorschläge, 1 Kommentar");
    // Name first, pill before the "Haupt" badge.
    const kids = [...row(s, "main.typ")!.children].map((c) => c.className);
    expect(kids.indexOf("sb-review-pill")).toBeGreaterThan(kids.indexOf("sb-name"));
    expect(kids.indexOf("sb-review-pill")).toBeLessThan(kids.indexOf("sb-badge"));
    expect(row(s, "bild.png")!.querySelector(".sb-review-pill")).toBeNull();

    // Collapsed folder: dot; expanded: the files carry the pills instead.
    expect(row(s, "kapitel")!.querySelector(".sb-review-dot")).not.toBeNull();
    row(s, "kapitel")!.click();
    expect(row(s, "kapitel")!.querySelector(".sb-review-dot")).toBeNull();
    const aPill = row(s, "kapitel/a.typ")!.querySelector<HTMLElement>(".sb-review-pill")!;
    expect(aPill.classList.contains("sb-review-ai")).toBe(true);
    expect(aPill.title).toBe("1 Kommentar");
    expect(row(s, "kapitel/b.typ")!.querySelector(".sb-review-pill")).toBeNull();

    s.sidebar.setReviewCounts([]);
    expect(s.container.querySelector(".sb-review-pill, .sb-review-dot")).toBeNull();
  });

  it("opens text files and previews other files", () => {
    row(s, "main.typ")!.click();
    expect(s.events["open-file"]).toEqual([{ path: "main.typ" }]);
    row(s, "bild.png")!.click();
    expect(s.events["open-file"]).toHaveLength(1);
    expect(s.events["preview-file"]).toEqual([{ path: "bild.png" }]);
  });

  it("keeps expanded directories across refresh", async () => {
    row(s, "kapitel")!.click();
    expect(row(s, "kapitel/a.typ")).not.toBeNull();
    await s.backend.writeFile("kapitel/c.typ", "neu");
    await s.sidebar.refresh();
    expect(row(s, "kapitel/c.typ")).not.toBeNull();
    row(s, "kapitel")!.click();
    expect(row(s, "kapitel/a.typ")).toBeNull();
  });

  it("offers set-main only in the context menu, not as a button in the row", () => {
    row(s, "kapitel")!.click();
    expect(s.container.querySelector(".sb-tree button")).toBeNull();
    row(s, "kapitel/a.typ")!.click();
    expect(s.events["set-main"]).toBeUndefined();

    row(s, "kapitel/b.typ")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    [...s.container.querySelectorAll<HTMLButtonElement>(".sb-menu-item")]
      .find((b) => b.textContent === "Als Hauptdatei")!
      .click();
    expect(s.events["set-main"]).toEqual([{ path: "kapitel/b.typ" }]);

    s.sidebar.setMain("kapitel/b.typ");
    expect(row(s, "kapitel/b.typ")!.classList.contains("sb-main")).toBe(true);
    expect(row(s, "main.typ")!.classList.contains("sb-main")).toBe(false);
  });
});

describe("sidebar search", () => {
  let s: Setup;
  beforeEach(async () => {
    vi.useFakeTimers();
    s = await setup();
  });
  afterEach(() => {
    s.sidebar.destroy();
    vi.useRealTimers();
  });

  it("puts the search into its own panel when one is given", () => {
    const files = document.createElement("div");
    const search = document.createElement("div");
    document.body.append(files, search);
    const sidebar = createSidebar(files, s.backend, s.bus, s.app, search);
    expect(files.querySelector(".sb-tabs, .sb-search")).toBeNull();
    sidebar.showSearch();
    expect(search.contains(document.activeElement)).toBe(true);
    expect(files.querySelector<HTMLElement>(".sb-files")!.hidden).toBe(false);
    setLocale("en");
    sidebar.relabel();
    expect(search.querySelector(".qs-head-title")!.textContent).toBe("Search");
    setLocale("de");
    sidebar.destroy();
    expect(search.childElementCount).toBe(0);
    files.remove();
    search.remove();
  });

  it("relabels search results and an open confirmation in place", async () => {
    s.sidebar.showSearch();
    type(inputs(s)[0], "welt");
    type(inputs(s)[2], "world");
    s.container.querySelector<HTMLButtonElement>(".sb-replace-btn")!.click();
    await vi.advanceTimersByTimeAsync(300);
    const confirm = s.container.querySelector<HTMLButtonElement>(".sb-confirm-ok")!;
    expect(document.activeElement).toBe(confirm);

    setLocale("en");
    s.sidebar.relabel();

    expect(inputs(s)[0].placeholder).toBe("Search");
    expect(inputs(s)[2].value).toBe("world");
    expect(s.container.querySelector(".sb-confirm-text")?.textContent).toContain("Replace 3 matches in 2 files");
    expect(confirm.textContent).toBe("Replace");
    expect(document.activeElement).toBe(confirm);
    expect(checkBundles()).toEqual([]);
  });

  it("debounces, groups hits by file and opens a hit at its position", async () => {
    s.sidebar.showSearch();
    type(inputs(s)[0], "welt");
    expect(s.container.querySelectorAll(".sb-hit")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);

    const groups = [...s.container.querySelectorAll<HTMLElement>(".sb-group")];
    expect(groups.map((g) => [g.dataset.path, g.querySelector(".sb-count")!.textContent])).toEqual([
      ["main.typ", "2"],
      ["kapitel/a.typ", "1"],
    ]);
    const hit = s.container.querySelector<HTMLElement>(".sb-hit")!;
    expect(hit.querySelector(".sb-match")!.textContent).toBe("Welt");
    // Line text is shown as text, not parsed as HTML.
    expect(hit.querySelector("b")).toBeNull();
    expect(hit.textContent).toContain("<b>fett</b>");

    s.container.querySelectorAll<HTMLElement>(".sb-hit")[1].click();
    expect(s.events["open-file"]).toEqual([{ path: "main.typ", pos: { line: 1, character: 24 } }]);
  });

  it("passes the toggles and shows pattern errors inline", async () => {
    const search = vi.spyOn(s.backend, "search");
    type(inputs(s)[0], "(");
    s.container.querySelector<HTMLButtonElement>('.sb-toggle[title="Regulärer Ausdruck"]')!.click();
    await vi.advanceTimersByTimeAsync(300);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][0]).toMatchObject({ pattern: "(", regex: true, caseSensitive: false });
    const error = s.container.querySelector<HTMLElement>(".sb-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).not.toBe("");
  });

  it("replace-all saves first, then replaces, then reloads", async () => {
    const replaceAll = vi.spyOn(s.backend, "replaceAll");
    replaceAll.mockImplementation(async (...args) => {
      s.calls.push("replaceAll");
      return createMockBackend(FILES).replaceAll(...args);
    });
    type(inputs(s)[0], "Welt");
    type(inputs(s)[2], "Erde");
    s.container.querySelector<HTMLButtonElement>(".sb-replace-btn")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(replaceAll).not.toHaveBeenCalled();
    s.container.querySelector<HTMLButtonElement>(".sb-confirm-ok")!.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(s.calls).toEqual(["saveAll", "replaceAll", "reload:main.typ,kapitel/a.typ"]);
    expect(replaceAll.mock.calls[0].slice(0, 2)).toEqual([
      { pattern: "Welt", regex: false, caseSensitive: false, wholeWord: false, include: null },
      "Erde",
    ]);
    expect(s.events.status?.at(-1)?.text).toBe("3 Ersetzungen in 2 Dateien");
  });

  it("re-runs the search after replace-all", async () => {
    type(inputs(s)[0], "Welt");
    type(inputs(s)[2], "Erde");
    s.container.querySelector<HTMLButtonElement>(".sb-replace-btn")!.click();
    await vi.advanceTimersByTimeAsync(0);
    s.container.querySelector<HTMLButtonElement>(".sb-confirm-ok")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.container.querySelectorAll(".sb-hit")).toHaveLength(0);
    expect(await s.backend.readFile("kapitel/a.typ")).toBe("Noch eine Erde\n");
  });
});

const menuItem = (s: Setup, label: string) =>
  [...s.container.querySelectorAll<HTMLButtonElement>(".sb-menu-item")].find((b) => b.textContent === label)!;
const contextMenu = (el: Element) =>
  el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
const flush = () => new Promise((r) => setTimeout(r, 0));
const edit = (s: Setup) => s.container.querySelector<HTMLInputElement>(".sb-edit")!;
const enter = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
};

describe("file operations", () => {
  let s: Setup;
  beforeEach(async () => (s = await setup()));
  afterEach(() => {
    s.sidebar.destroy();
    vi.restoreAllMocks();
  });

  it("shows file-type icons", () => {
    expect(row(s, "main.typ")!.querySelector(".sb-icon-typ")).not.toBeNull();
    expect(row(s, "bild.png")!.querySelector(".sb-icon-bild")).not.toBeNull();
    expect(row(s, "kapitel")!.querySelector(".sb-icon-ordner")).not.toBeNull();
  });

  it("hides build output until toggled", async () => {
    await s.backend.writeFile("main.pdf", "");
    await s.sidebar.refresh();
    expect(row(s, "main.pdf")).toBeNull();
    s.container.querySelector<HTMLButtonElement>(".sb-tool-toggle")!.click();
    expect(row(s, "main.pdf")).not.toBeNull();
    s.container.querySelector<HTMLButtonElement>(".sb-tool-toggle")!.click();
  });

  it("creates a file in a folder via the context menu and opens it", async () => {
    const create = vi.spyOn(s.backend, "createFile");
    contextMenu(row(s, "kapitel")!);
    menuItem(s, "Neue Datei hier").click();
    enter(edit(s), "c.typ");
    await flush();
    await flush();
    expect(create).toHaveBeenCalledWith("kapitel/c.typ");
    expect(row(s, "kapitel/c.typ")).not.toBeNull();
    expect(s.events["open-file"]).toEqual([{ path: "kapitel/c.typ" }]);
  });

  it("refuses an existing name and keeps the input open", async () => {
    row(s, "kapitel")!.click();
    contextMenu(row(s, "kapitel/a.typ")!);
    menuItem(s, "Neue Datei daneben").click();
    enter(edit(s), "b.typ");
    await flush();
    expect(s.container.querySelector(".sb-edit-error")!.textContent).toMatch(/gibt es hier schon/);
    expect(edit(s)).not.toBeNull();
  });

  it("renames a folder: saves first, tabs follow, main file follows", async () => {
    s.sidebar.setMain("kapitel/a.typ");
    contextMenu(row(s, "kapitel")!);
    menuItem(s, "Umbenennen").click();
    enter(edit(s), "teile");
    await flush();
    await flush();
    expect(s.calls).toEqual(["saveAll", "moved:kapitel->teile"]);
    expect(row(s, "teile")).not.toBeNull();
    expect(s.events["set-main"]).toEqual([{ path: "teile/a.typ" }]);
  });

  it("moves to the trash after confirmation, but never the main file", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const trash = vi.spyOn(s.backend, "trashPath");
    contextMenu(row(s, "main.typ")!);
    menuItem(s, "In den Papierkorb").click();
    await flush();
    expect(trash).not.toHaveBeenCalled();
    expect(s.events.status!.at(-1)!.kind).toBe("error");

    contextMenu(row(s, "kapitel")!);
    menuItem(s, "In den Papierkorb").click();
    await flush();
    await flush();
    expect(trash).toHaveBeenCalledWith("kapitel");
    expect(s.calls).toContain("removed:kapitel");
    expect(row(s, "kapitel")).toBeNull();
  });

  it("F2 renames the selected file", async () => {
    row(s, "bild.png")!.click();
    s.container.querySelector<HTMLElement>(".sb-tree")!.dispatchEvent(new KeyboardEvent("keydown", { key: "F2" }));
    expect(edit(s).value).toBe("bild.png");
  });
});

describe("upload", () => {
  let s: Setup;
  let uploadFiles: ReturnType<typeof vi.fn<NonNullable<Backend["uploadFiles"]>>>;
  let allowed: boolean;
  const button = () => s.container.querySelector<HTMLButtonElement>(".sb-upload")!;
  const input = () => s.container.querySelector<HTMLInputElement>(".sb-upload-input")!;
  const file = (name: string, text = "x") => new File([text], name);
  const pick = (...files: File[]) => {
    Object.defineProperty(input(), "files", { configurable: true, value: files });
    input().dispatchEvent(new Event("change"));
  };
  const drag = (type: string, target: Element, dataTransfer: unknown) => {
    const e = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer });
    target.dispatchEvent(e);
    return e;
  };
  const sent = () => uploadFiles.mock.calls.map(([dir, files]) => [dir, files.map((f) => f.path)]);

  beforeEach(async () => {
    s = await setup();
    s.sidebar.destroy();
    allowed = true;
    uploadFiles = vi.fn(async (dir, files) => {
      for (const f of files) if (!(await s.backend.listFiles()).some((e) => e.path === (dir ? `${dir}/` : "") + f.path)) {
        await s.backend.createFile((dir ? `${dir}/` : "") + f.path);
      }
    });
    s.backend.uploadFiles = uploadFiles;
    s.sidebar = createSidebar(s.container, s.backend, s.bus, { ...s.app, canUpload: () => allowed });
    s.sidebar.setProject({ root: "/p", main: "main.typ", files: await s.backend.listFiles() });
    input().click = vi.fn();
  });
  afterEach(() => {
    s.sidebar.destroy();
    vi.restoreAllMocks();
  });

  it("is only offered where the backend can and the role allows it", async () => {
    expect(button().hidden).toBe(false);
    allowed = false;
    s.sidebar.refreshRole();
    expect(button().hidden).toBe(true);
    const e = drag("drop", row(s, "main.typ")!, { types: ["Files"], items: [], files: [file("a.png")] });
    await vi.waitFor(() => expect(e.defaultPrevented).toBe(true)); // still not opened by the browser
    expect(uploadFiles).not.toHaveBeenCalled();
    const local = await setup();
    expect(local.container.querySelector<HTMLElement>(".sb-upload")!.hidden).toBe(true);
    local.sidebar.destroy();
  });

  it("uploads picked files into the folder of the selection and shows them", async () => {
    row(s, "kapitel")!.click();
    button().click();
    expect(input().click).toHaveBeenCalledOnce();
    pick(file("aufbau.png"), file("Mu\u0308ller.png"));
    await vi.waitFor(() => expect(s.events.status?.at(-1)).toEqual({ text: "2 Dateien hochgeladen" }));
    expect(sent()).toEqual([["kapitel", ["aufbau.png", "M\u00fcller.png"]]]);
    expect(row(s, "kapitel/aufbau.png")!.classList.contains("sb-selected")).toBe(true);
  });

  it("asks before replacing; without consent only the new files go up", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    pick(file("bild.png"), file("neu.png"));
    await vi.waitFor(() => expect(sent()).toEqual([["", ["neu.png"]]]));
    expect(confirm.mock.calls[0][0]).toContain("„bild.png“ gibt es schon");
    pick(file("bild.png"));
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(uploadFiles).toHaveBeenCalledTimes(1);
    confirm.mockReturnValue(true);
    pick(file("bild.png"));
    await vi.waitFor(() => expect(sent().at(-1)).toEqual(["", ["bild.png"]]));
  });

  it("takes dropped folders with their paths, without system files", async () => {
    const leaf = (name: string) => ({ name, isDirectory: false, file: (ok: (f: File) => void) => ok(file(name)) });
    const folder = (name: string, list: unknown[]) => ({
      name, isDirectory: true,
      createReader: () => { const parts = [list.slice(0, 1), list.slice(1), []]; return { readEntries: (ok: (e: unknown[]) => void) => ok(parts.shift()!) }; },
    });
    const entry = folder("messung", [leaf("a.csv"), leaf(".DS_Store"), folder("roh", [leaf("b.csv")])]);
    const dt = { types: ["Files"], files: [], items: [{ kind: "file", webkitGetAsEntry: () => entry }] };
    drag("dragover", row(s, "kapitel")!, dt);
    expect(row(s, "kapitel")!.classList.contains("sb-drop")).toBe(true);
    drag("drop", row(s, "kapitel")!, dt);
    expect(row(s, "kapitel")!.classList.contains("sb-drop")).toBe(false);
    await vi.waitFor(() => expect(sent()).toEqual([["kapitel", ["messung/a.csv", "messung/roh/b.csv"]]]));
  });

  it("explains limits and bad names", async () => {
    uploadFiles.mockRejectedValueOnce(Object.assign(new Error("file larger than 104857600 bytes"), { code: "too_large" }));
    pick(file("gross.png"));
    await vi.waitFor(() => expect(s.events.status?.at(-1)).toEqual({
      text: "Hochladen fehlgeschlagen: eine Datei ist größer als 100 MB", kind: "error",
    }));
    pick(file("a:b.png"));
    await vi.waitFor(() => expect(s.events.status?.at(-1)?.text).toContain("a:b.png: Der Name enthält unzulässige Zeichen."));
    expect(uploadFiles).toHaveBeenCalledTimes(1);
  });

  it("keeps the browser from opening files dropped elsewhere, but not from the text", () => {
    const text = document.createElement("div");
    text.className = "cm-content";
    document.body.append(text);
    const dt = { types: ["Files"], items: [], files: [] };
    expect(drag("drop", document.body, dt).defaultPrevented).toBe(true);
    expect(drag("drop", text, dt).defaultPrevented).toBe(false);
    expect(drag("drop", document.body, { types: ["text/plain"] }).defaultPrevented).toBe(false);
    text.remove();
  });
});
