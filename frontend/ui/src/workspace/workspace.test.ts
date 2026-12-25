import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import type { Notification } from "../api/server-types";
import type { DocProvider } from "../collab/client";
import { TRACK_CHANGES_OFF, type CollabUser, type Role, type TrackChanges } from "../collab/types";
import { checkBundles, getLocale, setLocale } from "../i18n";

import { createShareDialog, type ShareApi } from "../share";

// Heavy modules (CodeMirror, PDF.js, file tree) are replaced by small stubs: these tests are
// about how the workspace wires its options.
const stubs = vi.hoisted(() => {
  const state = { suggesting: false, opened: [] as string[], focused: [] as string[], marginOptions: null as unknown };
  const handle = () => ({
    destroy() {},
    hide() {},
    show() {},
    isOpen: () => false,
    refresh: async () => {},
    relabel() {},
    toggle: async () => {},
    reload: async () => {},
    showPoints() {},
    setReviewCounts() {},
    refreshRole() {},
    setProject() {},
    setMain() {},
    showSearch() {},
  });
  return { state, handle };
});

vi.mock("../editor", () => ({
  createEditor: () => ({
    ...stubs.handle(),
    suggesting: () => stubs.state.suggesting,
    setSuggesting: (on: boolean) => {
      stubs.state.suggesting = on;
    },
    open: async (path: string) => void stubs.state.opened.push(path),
    reconnect: async () => {},
    activePath: () => null,
    activeView: () => null,
    reviewStore: () => null,
    onActiveChange: () => () => {},
    saveAll: async () => {},
    reloadFromDisk: async () => {},
    setDiagnostics() {},
    isDirty: () => false,
  }),
}));
vi.mock("../viewer", () => ({ createViewer: () => ({ ...stubs.handle(), toolbar: document.createElement("div") }) }));
vi.mock("../sidebar", () => ({ createSidebar: () => stubs.handle() }));
vi.mock("../preview", () => ({ createPreview: () => stubs.handle() }));
vi.mock("../help", () => ({ createHelp: () => stubs.handle() }));
vi.mock("../history", () => ({ createHistoryPanel: () => stubs.handle() }));
vi.mock("../review/margin", () => ({
  createReviewMargin: (_el: HTMLElement, options: unknown) => {
    stubs.state.marginOptions = options;
    return {
      ...stubs.handle(),
      focusItem: (id: string) => void stubs.state.focused.push(id),
      openCount: () => 0,
      onCountChange: () => () => {},
    };
  },
}));

const { mountWorkspace, notificationTarget } = await import("./index");
type WorkspaceOptions = Parameters<typeof mountWorkspace>[1];
type WorkspaceHandle = ReturnType<typeof mountWorkspace>;

const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
});

const ME: CollabUser = { id: "u:me", name: "Ich", color: "#123456", kind: "human" };

function backend(): Backend {
  const noop = () => () => {};
  return {
    onCompiled: noop,
    onFilesChanged: noop,
    onHostRequest: noop,
    reviewSummary: async () => [],
    updateEditorState: async () => {},
  } as unknown as Backend;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function note(over: Partial<Notification> & Pick<Notification, "projectId">): Notification {
  return {
    kind: "mention",
    path: "kapitel/a.typ",
    threadId: "t-1",
    excerpt: "Bitte prüfen",
    id: "n-1",
    projectName: "Paper",
    actor: null,
    createdAt: Date.now(),
    readAt: null,
    ...over,
  } as Notification;
}

let root: HTMLElement;
let ws: WorkspaceHandle | null = null;
let role: Role = "edit";

function mount(extra: Partial<WorkspaceOptions> = {}): WorkspaceHandle {
  ws = mountWorkspace(root, {
    backend: backend(),
    docs: () => ({}) as DocProvider,
    me: () => ME,
    role: () => role,
    mentionCandidates: () => [],
    storageKey: "quire.ws.test",
    ...extra,
  });
  return ws;
}

function trackChanges(initial: TrackChanges = TRACK_CHANGES_OFF) {
  let value = initial;
  const cbs = new Set<() => void>();
  return {
    get: () => value,
    set(next: TrackChanges) {
      value = next;
      cbs.forEach((cb) => cb());
    },
    onChange(cb: () => void) {
      cbs.add(cb);
      return () => void cbs.delete(cb);
    },
    members: () => [{ id: ME.id, name: ME.name, color: ME.color }],
  };
}

beforeEach(() => {
  store.clear();
  stubs.state.suggesting = false;
  stubs.state.opened = [];
  stubs.state.focused = [];
  role = "edit";
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  ws?.destroy();
  ws = null;
  root.remove();
});

describe("workspace options", () => {
  it("shows chat, bell and track changes only when given", () => {
    mount();
    expect(root.querySelector(".qs-rail-btn[data-rail=chat]")).toBeNull();
    expect(root.querySelector(".nb-button")).toBeNull();
    expect(root.querySelector(".review-track")).toBeNull();
    expect(root.querySelector(".suggest-toggle")).not.toBeNull();
    ws!.destroy();

    mount({
      chat: { list: async () => [], post: async () => ({}) as never, onMessage: () => () => {} },
      notify: { api: { list: async () => [], markRead: async () => {}, onNotification: () => () => {} }, projectId: () => "p1", onOpen() {} },
      trackChanges: trackChanges(),
    });
    expect(root.querySelector(".qs-rail-btn[data-rail=chat]")).not.toBeNull();
    expect(root.querySelector(".nb-button")).not.toBeNull();
    expect(root.querySelector(".qs-top-left .review-track")).not.toBeNull();
    expect(root.querySelector(".suggest-toggle")).toBeNull();
  });

  it("puts extra top-bar elements and menu items in place", () => {
    const share = document.createElement("button");
    share.className = "extra";
    mount({ topBar: [share], menu: (defaults) => [{ id: "first", section: "file", label: "Erst", run() {} }, ...defaults] });
    expect(root.querySelector(".qs-top-end .extra")).toBe(share);
    root.querySelector<HTMLButtonElement>(".qs-menu-btn")!.click();
    const ids = [...root.querySelectorAll<HTMLElement>(".qs-menu-item")].map((b) => b.dataset.menu);
    expect(ids.slice(0, 2)).toEqual(["first", "export-pdf"]);
  });

  it("shows the way back to the projects only when given", () => {
    mount();
    expect(root.querySelector(".home-btn")).toBeNull();
    ws!.destroy();
    const run = vi.fn();
    mount({ home: { label: () => "Zu den Projekten", run } });
    root.querySelector<HTMLButtonElement>(".home-btn")!.click();
    expect(run).toHaveBeenCalledOnce();
    expect(root.querySelector(".home-btn")!.textContent).toBe("Zu den Projekten");
  });

  it("puts the outline below the files and the viewer's toolbar into the PDF bar", () => {
    const w = mount();
    expect(root.querySelector('.qs-panel[data-panel="files"] .ol')).not.toBeNull();
    expect(root.querySelector('[data-rail="outline"]')).toBeNull();
    expect(root.querySelector(".pdf-bar")!.contains(w.viewer.toolbar)).toBe(true);
    expect(root.querySelector(".pdf-bar .download-btn")).not.toBeNull();
  });

  it("passes mention candidates and the overview to the margin", () => {
    const candidates = [{ id: "u:a", name: "A", color: "#000" }];
    const source = { list: async () => [], onChange: () => () => {}, open() {} };
    const overview = vi.fn(() => source);
    mount({ mentionCandidates: () => candidates, overview });
    const options = stubs.state.marginOptions as { mentionCandidates: () => unknown; overview: unknown; trackChanges?: unknown };
    expect(options.mentionCandidates()).toBe(candidates);
    expect(options.overview).toBe(source);
    expect(options.trackChanges).toBeUndefined();
  });

  it("lets the editor's suggest mode follow track changes", () => {
    const tc = trackChanges();
    mount({ trackChanges: tc });
    expect(stubs.state.suggesting).toBe(false);
    tc.set({ everyone: true, users: {} });
    expect(stubs.state.suggesting).toBe(true);
    tc.set({ everyone: true, users: { [ME.id]: false } });
    expect(stubs.state.suggesting).toBe(false);
    // The review role always records suggestions.
    role = "review";
    ws!.refreshRole();
    expect(stubs.state.suggesting).toBe(true);
  });

  it("records the editor's own suggest toggle as my track-changes setting", () => {
    const tc = trackChanges();
    const w = mount({ trackChanges: tc });
    stubs.state.suggesting = true;
    w.bus.emit("suggest-mode", { on: true });
    expect(tc.get().users[ME.id]).toBe(true);
  });

  it("toggles suggest mode with the old button without track changes", () => {
    mount();
    root.querySelector<HTMLButtonElement>(".suggest-toggle")!.click();
    expect(stubs.state.suggesting).toBe(true);
  });
});

describe("notifications", () => {
  it("opens threads of the open project here", () => {
    expect(notificationTarget(note({ projectId: "p1" }), "p1")).toEqual({ kind: "here", path: "kapitel/a.typ", threadId: "t-1" });
    expect(notificationTarget(note({ projectId: "p2" }), "p1")).toEqual({ kind: "elsewhere" });
    expect(notificationTarget(note({ projectId: "p1" }), null)).toEqual({ kind: "elsewhere" });
    const shared = { ...note({ projectId: "p1" }), kind: "shared", role: "edit" } as Notification;
    expect(notificationTarget(shared, "p1")).toEqual({ kind: "elsewhere" });
  });

  it("focuses the thread or hands the notification to the app", async () => {
    const items = [note({ id: "n-1", projectId: "p1" }), note({ id: "n-2", projectId: "p2", threadId: "t-9" })];
    const onOpen = vi.fn();
    const w = mount({
      notify: { api: { list: async () => items, markRead: async () => {}, onNotification: () => () => {} }, projectId: () => "p1", onOpen },
    });
    await flush();
    root.querySelector<HTMLButtonElement>(".nb-item[data-id='n-1']")!.click();
    await flush();
    await flush();
    expect(stubs.state.opened).toEqual(["kapitel/a.typ"]);
    expect(stubs.state.focused).toEqual(["t-1"]);
    expect(w.shell.reviewVisible()).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();

    root.querySelector<HTMLButtonElement>(".nb-item[data-id='n-2']")!.click();
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "n-2" }));
  });
});

describe("texts", () => {
  it("has no compile button; Cmd/Ctrl+S compiles the open project again", async () => {
    const compile = vi.fn(async () => ({ ok: true, pageCount: 1, durationMs: 1, diagnostics: [] }));
    const w = mount({ backend: { ...backend(), compile } as unknown as Backend });
    expect(root.querySelector(".compile-btn")).toBeNull();
    const save = () => {
      const e = new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true });
      document.body.dispatchEvent(e);
      return e.defaultPrevented; // the browser's own "save page" stays closed
    };
    expect(save()).toBe(true);
    await flush();
    expect(compile).not.toHaveBeenCalled(); // no project yet
    await w.attach({ root: "/p", main: "main.typ", files: [] }, { name: "p" });
    expect(save()).toBe(true);
    await vi.waitFor(() => expect(compile).toHaveBeenCalledOnce());
  });

  it("relabels workspace handles and the separately created share dialog", () => {
    const original = getLocale();
    setLocale("de");
    const w = mount();
    const spies = [w.editor, w.viewer, w.preview, w.help, w.history!, w.sidebar]
      .map((handle) => vi.spyOn(handle, "relabel"));
    const dialog = createShareDialog({} as ShareApi, w.bus);
    const relabelDialog = vi.spyOn(dialog, "relabel");
    try {
      setLocale("en");

      for (const spy of spies) expect(spy).toHaveBeenCalledOnce();
      expect(relabelDialog).toHaveBeenCalledOnce();
      expect(document.querySelector(".sh-title")?.textContent).toBe("Collaborate");
      expect(root.textContent).toContain("Review");
      expect(root.querySelector<HTMLElement>(".download-btn")!.title).toContain("Download");
    } finally {
      dialog.destroy();
      setLocale(original);
    }
  });

  it("has the same keys in both languages", () => {
    expect(checkBundles().filter((p) => p.includes("workspace"))).toEqual([]);
  });
});
