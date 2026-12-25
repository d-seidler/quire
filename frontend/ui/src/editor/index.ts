// Editor: one CodeMirror view per tab, each bound to a shared Yjs document
// (collab server or local fallback, see ../collab/client.ts). Changes of other
// users arrive live; the review extension records suggestions and comments.
import "./editor.css";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from "@codemirror/autocomplete";
import { defaultKeymap } from "@codemirror/commands";
import { bracketMatching, foldKeymap, indentOnInput, syntaxTree } from "@codemirror/language";
import { lintGutter, lintKeymap, setDiagnostics as setCmDiagnostics } from "@codemirror/lint";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import {
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  runScopeHandlers,
  ViewPlugin,
} from "@codemirror/view";
import {
  typst_lezer,
  typstLezerFoldService,
  typstLezerIndentService,
  typstLezerListKeymap,
} from "codemirror-lang-typst/lezer";
import { t } from "./i18n";
import * as Y from "yjs";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import type { Backend } from "../api/backend";
import type { Diagnostic, Pos } from "../api/types";
import type { Bus } from "../bus";
import { createLocalDocs, minimalChange, type DocProvider, type SharedDoc } from "../collab/client";
import { AI_USER, canEdit, canReview, type CollabUser, type Role } from "../collab/types";
import { forceSuggest, reviewAuthor, reviewExtension, type ReviewStore } from "../review";
import { backendCompletionSource } from "./completion";
import { toCmDiagnostics } from "./diagnostics";
import { offsetToPos, posToOffset } from "./positions";
import { editorTheme } from "./theme";
import { createFormatBar } from "./toolbar";
import { scrollDebug } from "./scrolldebug";

export { offsetToPos, posToOffset } from "./positions";
export { toCmSnippet } from "./snippet";
export { toCmDiagnostics } from "./diagnostics";

export interface EditorHandle {
  relabel(): void;
  /** Opens (or activates) a tab, moves the cursor to `pos`, scrolls there and focuses. */
  open(path: string, pos?: Pos): Promise<void>;
  /** Like open, with a UTF-16 offset (review panel). */
  openAt(path: string, offset: number): Promise<void>;
  /** Persists pending local changes (only without a server; with a server everything is saved live). */
  saveAll(): Promise<void>;
  /** Files changed on disk: tabs without a server follow (with a server the server applies it). */
  reloadFromDisk(paths: string[]): Promise<void>;
  /** All diagnostics of the last compilation; the editor shows those of open files. */
  setDiagnostics(diagnostics: Diagnostic[]): void;
  activePath(): string | null;
  /** Unsaved local changes (only without a server). */
  isDirty(path?: string): boolean;
  /** A file or folder was renamed/moved: its tabs reopen under the new path. */
  moved(from: string, to: string): void;
  /** A file or folder was deleted: its tabs close without asking. */
  removed(path: string): void;
  /**
   * Exact-text replacement (MCP edit_file) by the AI: opens the file if needed,
   * replaces `oldString` (must be unique unless `replaceAll`) as one undoable
   * change, recorded as suggestion of AI_USER (unless turned off), returns the
   * number of replacements. Throws an Error with a German message.
   */
  applyEdit(path: string, oldString: string, newString: string, replaceAll: boolean): Promise<number>;
  /** Replaces the whole text of a file by the AI (creates it if missing). */
  writeText(path: string, text: string): Promise<void>;
  /** Review data of a tab (active one without `path`), null without review module. */
  reviewStore(path?: string): ReviewStore | null;
  suggesting(): boolean;
  setSuggesting(on: boolean): void;
  /** CodeMirror view of the active tab (review margin aligns its cards with it). */
  activeView(): EditorView | null;
  /** Called after the active tab, the role or suggest mode changed. */
  onActiveChange(cb: () => void): () => void;
  /** Starts a comment on the selection of the active tab (same as ⌘⌥M). */
  addComment(): void;
  /** Shows the cursor position of the active tab in the PDF (same as ⌘J). */
  syncToPdf(): void;
  /** Document provider or role changed (mode switch): reopen all tabs with the new provider. */
  reconnect(): Promise<void>;
  destroy(): void;
}

export interface EditorOptions {
  /** Where documents come from (collab server or local fallback). */
  docs: () => DocProvider;
  me: () => CollabUser;
  role: () => Role;
  /** AI edits become suggestions (default true). */
  aiAsSuggestion: () => boolean;
  /** After an AI edit was applied (history note, status). */
  onAiEdit?: (path: string, summary: string) => void;
}

/** Debounce between a change and backend.updateBuffer. */
export const UPDATE_DELAY_MS = 300;
/** Debounce of the "editor-state" bus event. */
export const STATE_DELAY_MS = 200;
/** Longest wait for the first sync of a document. */
export const READY_TIMEOUT_MS = 8000;
const FLASH_MS = 1000;
const MAX_SELECTION = 10_000;
const MAX_QUOTE = 60;
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

const quote = (s: string) => t("quote", { text: s.length > MAX_QUOTE ? s.slice(0, MAX_QUOTE - 1) + "…" : s });

function occurrences(hay: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) out.push(i);
  return out;
}

interface Tab {
  path: string;
  shared: SharedDoc;
  view: EditorView;
  undo: Y.UndoManager;
  el: HTMLElement;
  scrollTop: number;
  scrollLeft: number;
}

function setViewVisible(view: EditorView, visible: boolean) {
  view.dom.hidden = !visible;
  if (visible) view.dom.style.removeProperty("display");
  else view.dom.style.setProperty("display", "none", "important");
}

const setFilePath = StateEffect.define<string>();
const filePath = StateField.define<string | null>({
  create: () => null,
  update: (v, tr) => {
    for (const e of tr.effects) if (e.is(setFilePath)) return e.value;
    return v;
  },
});

function movedPath(path: string, from: string, to: string): string | null {
  if (path === from) return to;
  if (path.startsWith(`${from}/`)) return to + path.slice(from.length);
  return null;
}

const flashEffect = StateEffect.define<number | null>();
const flashLine = Decoration.line({ class: "cm-flash-line" });
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(flashEffect)) deco = e.value === null ? Decoration.none : Decoration.set([flashLine.range(e.value)]);
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/**
 * Clicking or dragging the scrollbar must not take the focus from the text.
 * In WebKit a mousedown on the scrollbar focuses the scroller (CodeMirror gives
 * it tabindex -1); the next click into the text then focuses the content again
 * and WebKit scrolls back to the old cursor before the click is placed. So a
 * mousedown directly on the scroller (scrollbar or empty area, not text or
 * gutter) keeps the focus where it is.
 */
const keepFocusOnScrollbar = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {
      view.scrollDOM.addEventListener("mousedown", this.onDown);
    }
    onDown = (event: MouseEvent) => {
      if (event.target !== this.view.scrollDOM || !this.view.hasFocus) return;
      // Default action of this mousedown = focusing the scroller; the scrollbar drag itself is native.
      event.preventDefault();
    };
    destroy() {
      this.view.scrollDOM.removeEventListener("mousedown", this.onDown);
    }
  },
);

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const DEFAULT_USER: CollabUser = { id: "local", get name() { return t("me"); }, color: "#2f7ed8", kind: "human" };

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export function createEditor(
  container: HTMLElement,
  backend: Backend,
  bus: Bus,
  options?: Partial<EditorOptions>,
): EditorHandle {
  const localDocs = options?.docs ? null : createLocalDocs(backend, () => DEFAULT_USER);
  const opts: EditorOptions = {
    docs: options?.docs ?? (() => localDocs!),
    me: options?.me ?? (() => DEFAULT_USER),
    role: options?.role ?? (() => "owner"),
    aiAsSuggestion: options?.aiAsSuggestion ?? (() => true),
    onAiEdit: options?.onAiEdit,
  };

  const tabs = new Map<string, Tab>();
  const pendingOpens = new Map<string, Promise<Tab>>();
  const updateTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let active: Tab | null = null;
  let diagnostics: Diagnostic[] = [];
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let stateTimer: ReturnType<typeof setTimeout> | null = null;
  let suggestMode = false;
  /** The provider tabs were opened with (release goes back to it). */
  let provider: DocProvider = opts.docs();

  const readOnly = new Compartment();

  const tabBar = document.createElement("div");
  tabBar.className = "editor-tabs";
  tabBar.setAttribute("role", "tablist");

  const body = document.createElement("div");
  body.className = "editor-body empty";
  const empty = document.createElement("div");
  empty.className = "editor-empty";
  empty.textContent = t("empty");
  body.append(empty);
  // Formatting buttons for Typst files that may be changed (reviewers' changes are suggestions).
  const formatBar = createFormatBar(() => {
    const tab = active;
    if (!tab || !tab.path.toLowerCase().endsWith(".typ") || !canReview(opts.role())) return null;
    return {
      view: tab.view,
      canUndo: tab.undo.undoStack.length > 0,
      canRedo: tab.undo.redoStack.length > 0,
      undo: () => void tab.undo.undo(),
      redo: () => void tab.undo.redo(),
    };
  });
  container.replaceChildren(tabBar, formatBar.dom, body);

  const effectiveSuggesting = () => suggestMode || opts.role() === "review";
  const dirty = (tab: Tab) => tab.shared.pending();
  const report = (err: unknown) =>
    bus.emit("status", { text: String(err instanceof Error ? err.message : err), kind: "error" });

  /** Listeners of `onActiveChange` (active tab, role or suggest mode changed). */
  const activeListeners = new Set<() => void>();
  function renderActions() {
    formatBar.update();
    for (const cb of [...activeListeners]) cb();
  }

  // --- editor state for MCP clients ------------------------------------------

  const emitState = () => {
    stateTimer = null;
    const open = [...tabs.values()].map((tab) => ({ path: tab.path, dirty: dirty(tab) }));
    if (!active) {
      bus.emit("editor-state", { path: null, cursor: null, selection: null, open });
      return;
    }
    const { state } = active.view;
    const { from, to, head } = state.selection.main;
    bus.emit("editor-state", {
      path: active.path,
      cursor: offsetToPos(state.doc, head),
      selection: from === to ? null : state.sliceDoc(from, Math.min(to, from + MAX_SELECTION)),
      open,
    });
  };

  const scheduleState = () => {
    if (stateTimer) clearTimeout(stateTimer);
    stateTimer = setTimeout(emitState, STATE_DELAY_MS);
  };

  // --- backend buffer (compiler input) ------------------------------------------

  const sendBuffer = (path: string) => {
    updateTimers.delete(path);
    const tab = tabs.get(path);
    if (!tab) return Promise.resolve();
    return backend.updateBuffer(path, tab.view.state.doc.toString()).catch(report);
  };

  const scheduleUpdate = (path: string) => {
    const old = updateTimers.get(path);
    if (old !== undefined) clearTimeout(old);
    updateTimers.set(path, setTimeout(() => void sendBuffer(path), UPDATE_DELAY_MS));
  };

  const cancelUpdate = (path: string) => {
    const timer = updateTimers.get(path);
    if (timer !== undefined) clearTimeout(timer);
    updateTimers.delete(path);
  };

  const flush = async (path: string) => {
    if (updateTimers.has(path)) {
      cancelUpdate(path);
      await sendBuffer(path);
    }
  };

  const flash = (tab: Tab, lineFrom: number) => {
    tab.view.dispatch({ effects: flashEffect.of(lineFrom) });
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashTimer = null;
      if (tabs.get(tab.path) === tab) tab.view.dispatch({ effects: flashEffect.of(null) });
    }, FLASH_MS);
  };

  const forwardSync = (v: EditorView) => {
    const path = v.state.field(filePath, false);
    if (!path) return false;
    bus.emit("forward-sync", { path, pos: offsetToPos(v.state.doc, v.state.selection.main.head) });
    return true;
  };

  const toggleSuggest = () => {
    if (opts.role() === "review") return true;
    handle.setSuggesting(!suggestMode);
    return true;
  };

  // --- extensions shared by all tabs -----------------------------------------

  const typst = typst_lezer();
  const sharedExtensions: Extension[] = [
    Prec.highest(
      keymap.of([
        { key: "Mod-s", preventDefault: true, run: () => (void handle.saveAll(), true) },
        { key: "Mod-j", preventDefault: true, run: forwardSync },
        { key: "Mod-Shift-e", preventDefault: true, run: toggleSuggest },
      ]),
    ),
    lineNumbers(),
    highlightActiveLineGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: false }),
    EditorView.lineWrapping,
    typst.language,
    typstLezerIndentService,
    typstLezerListKeymap,
    typstLezerFoldService,
    lintGutter(),
    autocompletion({
      override: [
        backendCompletionSource({
          pathOf: (state) => state.field(filePath, false) ?? null,
          flush,
          autocomplete: (path, pos, explicit) => backend.autocomplete(path, pos, explicit),
          readBinary: (path) => backend.readBinary(path),
        }),
      ],
    }),
    keymap.of([
      ...yUndoManagerKeymap,
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...foldKeymap,
      ...completionKeymap,
      ...lintKeymap,
    ]),
    flashField,
    keepFocusOnScrollbar,
    scrollDebug,
    editorTheme,
  ];

  const readOnlyExt = () => {
    const ro = !canReview(opts.role());
    return [EditorState.readOnly.of(ro), EditorView.editable.of(!ro)];
  };

  function createView(path: string, sharedDoc: SharedDoc): { view: EditorView; undo: Y.UndoManager } {
    const store = sharedDoc.review;
    const undo = new Y.UndoManager([sharedDoc.ytext, ...(store?.undoScope ?? [])], {
      trackedOrigins: new Set<unknown>(store ? [store.localOrigin] : []),
    });
    let review: Extension = [];
    if (store) {
      try {
        review = reviewExtension({
          store,
          me: opts.me,
          suggesting: effectiveSuggesting,
          canResolve: () => canEdit(opts.role()),
        });
      } catch {
        review = [];
      }
    }
    const state = EditorState.create({
      doc: sharedDoc.ytext.toString(),
      extensions: [
        sharedExtensions,
        filePath.init(() => path),
        readOnly.of(readOnlyExt()),
        yCollab(sharedDoc.ytext, sharedDoc.awareness, { undoManager: undo }),
        review,
        EditorView.updateListener.of((u) => {
          const tab = [...tabs.values()].find((t) => t.view === u.view);
          if (!tab) return;
          if (u.docChanged) {
            scheduleUpdate(tab.path);
            renderTab(tab);
          } else if (u.selectionSet && tab === active) {
            scheduleState();
          }
          // The parser may finish after the change itself.
          const parsed = syntaxTree(u.startState) !== syntaxTree(u.state);
          if (tab === active && (u.docChanged || u.selectionSet || parsed)) formatBar.update();
        }),
      ],
    });
    const view = new EditorView({ parent: body, state });
    setViewVisible(view, false);
    return { view, undo };
  }

  // --- tabs --------------------------------------------------------------------

  function tabTitle(tab: Tab) {
    return tab.shared.live ? tab.path : t("offline", { path: tab.path });
  }

  function renderTab(tab: Tab) {
    tab.el.classList.toggle("active", tab === active);
    tab.el.classList.toggle("dirty", dirty(tab));
    tab.el.setAttribute("aria-selected", String(tab === active));
    tab.el.title = tabTitle(tab);
    scheduleState();
  }

  function createTabElement(path: string): HTMLElement {
    const el = document.createElement("div");
    el.className = "editor-tab";
    el.setAttribute("role", "tab");
    el.dataset.path = path;
    const name = document.createElement("span");
    name.className = "editor-tab-name";
    name.textContent = basename(path);
    const close = document.createElement("button");
    close.className = "editor-tab-close";
    close.title = t("close");
    close.setAttribute("aria-label", t("close"));
    el.append(name, close);
    el.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });
    el.addEventListener("click", (e) => {
      if (e.target === close) void closeTab(el.dataset.path!);
      else activate(el.dataset.path!);
    });
    el.addEventListener("auxclick", (e) => {
      if (e.button === 1) void closeTab(el.dataset.path!);
    });
    return el;
  }

  function applyDiagnostics(tab: Tab) {
    const state = tab.view.state;
    tab.view.dispatch(setCmDiagnostics(state, toCmDiagnostics(state.doc, tab.path, diagnostics)));
  }

  function activate(path: string) {
    const tab = tabs.get(path);
    if (!tab || tab === active) return;
    const prev = active;
    if (prev) {
      prev.scrollTop = prev.view.scrollDOM.scrollTop;
      prev.scrollLeft = prev.view.scrollDOM.scrollLeft;
      setViewVisible(prev.view, false);
    }
    active = tab;
    setViewVisible(tab.view, true);
    tab.view.scrollDOM.scrollTop = tab.scrollTop;
    tab.view.scrollDOM.scrollLeft = tab.scrollLeft;
    tab.view.requestMeasure();
    body.classList.remove("empty");
    if (prev) renderTab(prev);
    renderTab(tab);
    applyDiagnostics(tab);
    renderActions();
    tab.el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    bus.emit("active-doc", { path: tab.path });
  }

  function disposeTab(tab: Tab) {
    cancelUpdate(tab.path);
    void tab.shared.flush().catch(report);
    tab.undo.destroy();
    tab.view.destroy();
    provider.release(tab.path);
    void backend.clearBuffer(tab.path).catch(() => {});
  }

  async function closeTab(path: string) {
    const tab = tabs.get(path);
    if (!tab) return;
    const order = [...tabs.keys()];
    tabs.delete(path);
    tab.el.remove();
    disposeTab(tab);
    scheduleState();
    if (tab !== active) return;
    active = null;
    const idx = order.indexOf(path);
    const next = order[idx + 1] ?? order[idx - 1];
    if (next && tabs.has(next)) {
      activate(next);
      tabs.get(next)!.view.focus();
    } else {
      body.classList.add("empty");
      renderActions();
      bus.emit("active-doc", { path: null });
    }
  }

  /** Opens a tab without activating it; rejects if the file cannot be read. */
  function loadTab(path: string): Promise<Tab> {
    const existing = tabs.get(path);
    if (existing) return Promise.resolve(existing);
    let pending = pendingOpens.get(path);
    if (!pending) {
      const from = provider;
      const sharedDoc = from.open(path);
      pending = withTimeout(sharedDoc.ready, READY_TIMEOUT_MS, t("timeout", { path }))
        .then(() => {
          if (from !== provider) throw new Error(t("switched", { path }));
          const { view, undo } = createView(path, sharedDoc);
          const tab: Tab = {
            path,
            shared: sharedDoc,
            view,
            undo,
            el: createTabElement(path),
            scrollTop: 0,
            scrollLeft: 0,
          };
          tabs.set(path, tab);
          tabBar.append(tab.el);
          renderTab(tab);
          return tab;
        })
        .catch((err) => {
          from.release(path);
          throw err;
        })
        .finally(() => pendingOpens.delete(path));
      pendingOpens.set(path, pending);
    }
    return pending;
  }

  function ensureTab(path: string): Promise<Tab | null> {
    return loadTab(path).catch((err) => {
      report(err);
      return null;
    });
  }

  async function loadForMcp(path: string): Promise<Tab> {
    try {
      return await loadTab(path);
    } catch {
      throw new Error(t("notFound", { path }));
    }
  }

  /** AI changes: one undo step, recorded as AI suggestion, shown and persisted. */
  async function applyAiChanges(tab: Tab, changes: { from: number; to: number; insert: string }[], summary: string) {
    if (!canReview(opts.role())) throw new Error(t("readOnly"));
    activate(tab.path);
    if (changes.length) {
      tab.undo.stopCapturing();
      const first = changes[0].from;
      tab.view.dispatch({
        changes: tab.view.state.changes(changes),
        userEvent: "input.mcp",
        annotations: [reviewAuthor.of(AI_USER), forceSuggest.of(opts.aiAsSuggestion())],
        effects: EditorView.scrollIntoView(first, { y: "center" }),
      });
      tab.undo.stopCapturing();
      flash(tab, tab.view.state.doc.lineAt(first).from);
    }
    try {
      await tab.shared.flush();
    } catch {
      throw new Error(t("saveError", { path: tab.path }));
    }
    opts.onAiEdit?.(tab.path, summary);
  }

  // --- handle ------------------------------------------------------------------

  const handle: EditorHandle = {
    relabel() {
      empty.textContent = t("empty");
      formatBar.relabel();
      for (const tab of tabs.values()) {
        tab.el.title = tabTitle(tab);
        const close = tab.el.querySelector<HTMLButtonElement>(".editor-tab-close")!;
        close.title = t("close");
        close.setAttribute("aria-label", t("close"));
      }
    },
    async open(path, pos) {
      const tab = await ensureTab(path);
      if (!tab) return;
      activate(path);
      if (pos) {
        const offset = posToOffset(tab.view.state.doc, pos);
        const line = tab.view.state.doc.lineAt(offset);
        tab.view.dispatch({ selection: { anchor: offset }, effects: EditorView.scrollIntoView(offset, { y: "center" }) });
        flash(tab, line.from);
      }
      tab.view.focus();
    },

    async openAt(path, offset) {
      const tab = await ensureTab(path);
      if (!tab) return;
      await handle.open(path, offsetToPos(tab.view.state.doc, Math.min(offset, tab.view.state.doc.length)));
    },

    async saveAll() {
      await Promise.all([...tabs.values()].map((t) => t.shared.flush().catch(report)));
      for (const tab of tabs.values()) renderTab(tab);
    },

    async reloadFromDisk(paths) {
      await Promise.all(
        paths.map(async (path) => {
          const tab = tabs.get(path);
          if (!tab || tab.shared.live) return;
          let disk: string;
          try {
            disk = await backend.readFile(path);
          } catch {
            return;
          }
          if (tabs.get(path) !== tab) return;
          tab.shared.applyExternal(disk);
          renderTab(tab);
        }),
      );
    },

    setDiagnostics(all) {
      diagnostics = all;
      for (const tab of tabs.values()) applyDiagnostics(tab);
    },

    activePath: () => active?.path ?? null,

    isDirty(path) {
      if (path === undefined) return [...tabs.values()].some(dirty);
      const tab = tabs.get(path);
      return tab ? dirty(tab) : false;
    },

    moved(from, to) {
      const affected = [...tabs.values()].filter((t) => movedPath(t.path, from, to) !== null);
      if (!affected.length) return;
      const wasActive = active?.path;
      for (const tab of affected) {
        const target = movedPath(tab.path, from, to)!;
        const head = tab.view.state.selection.main.head;
        void closeTab(tab.path).then(async () => {
          await ensureTab(target);
          if (wasActive === tab.path) await handle.openAt(target, head);
        });
      }
    },

    async applyEdit(path, oldString, newString, replaceAll) {
      if (!oldString) throw new Error(t("emptySearch"));
      const tab = await loadForMcp(path);
      const hits = occurrences(tab.view.state.doc.toString(), oldString);
      if (!hits.length) throw new Error(t("missing", { text: quote(oldString), path }));
      if (hits.length > 1 && !replaceAll) {
        throw new Error(t("matches", { text: quote(oldString), count: hits.length }));
      }
      await applyAiChanges(
        tab,
        hits.map((from) => ({ from, to: from + oldString.length, insert: newString })),
        `edit_file ${path} (${hits.length}×)`,
      );
      return hits.length;
    },

    async writeText(path, text) {
      let tab = tabs.get(path) ?? (await pendingOpens.get(path)?.catch(() => null)) ?? null;
      if (!tab) {
        try {
          await backend.readFile(path);
        } catch {
          try {
            await backend.createFile(path);
          } catch (err) {
            throw new Error(t("createError", { path, error: err instanceof Error ? err.message : String(err) }));
          }
        }
        tab = await loadForMcp(path);
      }
      const current = tab.view.state.doc.toString();
      await applyAiChanges(tab, current === text ? [] : [minimalChange(current, text)], `write_file ${path}`);
    },

    reviewStore(path) {
      const tab = path ? tabs.get(path) : active;
      return tab?.shared.review ?? null;
    },

    suggesting: effectiveSuggesting,

    activeView() {
      return active?.view ?? null;
    },

    onActiveChange(cb) {
      activeListeners.add(cb);
      return () => activeListeners.delete(cb);
    },

    addComment() {
      if (!active) return;
      active.view.focus();
      runScopeHandlers(
        active.view,
        new KeyboardEvent("keydown", { key: "m", code: "KeyM", metaKey: IS_MAC, ctrlKey: !IS_MAC, altKey: true }),
        "editor",
      );
    },

    syncToPdf() {
      if (active) forwardSync(active.view);
    },

    setSuggesting(on) {
      suggestMode = on;
      renderActions();
      bus.emit("suggest-mode", { on: effectiveSuggesting() });
    },

    async reconnect() {
      const open = [...tabs.values()].map((t) => ({ path: t.path, head: t.view.state.selection.main.head }));
      const activePath = active?.path ?? null;
      for (const tab of [...tabs.values()]) {
        tabs.delete(tab.path);
        tab.el.remove();
        disposeTab(tab);
      }
      active = null;
      provider = opts.docs();
      body.classList.add("empty");
      for (const t of tabs.values()) t.view.dispatch({ effects: readOnly.reconfigure(readOnlyExt()) });
      renderActions();
      for (const { path } of open) await ensureTab(path);
      const a = open.find((o) => o.path === activePath);
      if (a) await handle.openAt(a.path, a.head);
      else bus.emit("active-doc", { path: null });
    },

    removed(path) {
      for (const tab of [...tabs.values()]) {
        if (movedPath(tab.path, path, path) !== null) void closeTab(tab.path);
      }
    },

    destroy() {
      for (const timer of updateTimers.values()) clearTimeout(timer);
      updateTimers.clear();
      if (flashTimer) clearTimeout(flashTimer);
      if (stateTimer) clearTimeout(stateTimer);
      for (const tab of tabs.values()) disposeTab(tab);
      tabs.clear();
      active = null;
      localDocs?.destroy();
      container.replaceChildren();
    },
  };

  renderActions();
  return handle;
}
