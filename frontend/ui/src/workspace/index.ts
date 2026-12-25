// The editor screen shared by the desktop app and the hosted web app: the frame
// (@quire/ui/shell) with file tree, search, outline, editor, review margin, PDF viewer, logs,
// preview, help, history, presence, status line, keyboard shortcuts and compile wiring.
// Entries: frontend/desktop/src/main.ts (local folder or cloud project, MCP) and
// frontend/web/src/pages/project.ts (server project).
//
// Inputs (`WorkspaceOptions`):
// - `backend`: files, compile, PDF, jumps. `docs()`: documents without a server; `collab()`
//   (optional): the server connection; when it returns one, documents, presence and the main
//   file follow its project room.
// - `me()` / `role()`: identity and role, read whenever needed (they may change).
// - `history()` (optional): the history API; without one the "History" button is disabled.
// - `menu(defaults)`: the final menu from the workspace's items; `topBar`: extra elements
//   right of the presence avatars (desktop "Local/Cloud", web "Share"); `onRelabel`: re-read
//   the texts of those after a language change; `exportPdf`: replaces "Download PDF".
// - `chat` (optional): adds the "chat" rail panel with an unread badge.
// - `notify` (optional): adds the bell. Opening a notification of the open project with a
//   thread focuses that thread here; everything else goes to `notify.onOpen` (navigation).
// - `mentionCandidates()`, `overview` (factory, optional): for the review margin.
// - `trackChanges` (optional): the top bar shows the track-changes control instead of the
//   "Record suggestions" toggle, and the editor's suggest mode follows
//   `isTracking(get(), me().id, role())`.
// - `onHostRequest` (optional): requests of MCP clients (desktop).
// The workspace follows `setLocale` by itself (`onLocaleChange`).

import "./workspace.css";
import type { Backend } from "../api/backend";
import { openExternal } from "../api/opener";
import type { CompileOutcome, HostRequest, Pos, ProjectInfo, ReviewCount } from "../api/types";
import { Bus } from "../bus";
import { createChatPanel, type ChatApi, type ChatHandle } from "../chat";
import type { Collab, DocProvider } from "../collab/client";
import {
  AI_USER,
  canEdit,
  canReview,
  isTracking,
  type CollabUser,
  type HistoryApi,
  type MentionCandidate,
  type Role,
} from "../collab/types";
import { createEditor, type EditorHandle } from "../editor";
import { createHelp, type HelpHandle } from "../help";
import { createHistoryPanel, type HistoryPanelHandle } from "../history";
import { getLocale, onLocaleChange, setLocale } from "../i18n";
import { iconLabel } from "../icons";
import { createLogsPanel, type LogsHandle } from "../logs";
import { createNotificationBell, type BellHandle, type Notification, type NotifyApi } from "../notify";
import { createOutline, type OutlineHandle } from "../outline";
import { createPreview, type PreviewHandle } from "../preview";
import { countReviewItems } from "../review";
import { createReviewMargin, type ReviewMarginHandle } from "../review/margin";
import type { ReviewOverviewSource } from "../review/overview";
import { createTrackChangesControl, type TrackChangesControlOptions } from "../review/track";
import { createPresenceBar, relabelShareDialogs, type PresenceEntry } from "../share";
import { createShell, railTitle, type MenuItem, type RailPanel, type ShellHandle } from "../shell";
import { createSidebar, type SidebarHandle } from "../sidebar";
import { createViewer, type ViewerHandle } from "../viewer";
import { t } from "./i18n";
import { relabelTree } from "./relabel";

export interface WorkspaceOptions {
  backend: Backend;
  /** Documents without a server (local files, browser mock). */
  docs: () => DocProvider;
  /** Server connection of the open project (null/absent: local). */
  collab?: () => Collab | null;
  me: () => CollabUser;
  role: () => Role;
  history?: () => HistoryApi | null;
  /** Whether the history panel may snapshot/label/restore (default: `canEdit(role())`). */
  canEditHistory?: () => boolean;
  /** The menu from the workspace's default items (default: the defaults). */
  menu?: (defaults: MenuItem[]) => MenuItem[];
  /** Extra elements at the right end of the top bar (Share, account). */
  topBar?: HTMLElement[];
  /** Way back to the project list: a button next to the menu. */
  home?: { label: () => string; run: () => void };
  /** After a language change (texts of `topBar` elements and own menu items). */
  onRelabel?: () => void;
  /** Replaces the menu entry and ⌘E "Download PDF" (desktop: save dialog). */
  exportPdf?: { label: () => string; run: () => Promise<void> };
  /** Project chat: adds the "chat" rail panel. */
  chat?: ChatApi;
  /** Id compared with `ChatMessage.author.id` (default: `me().id` without "u:"). */
  chatUserId?: () => string;
  /** Notification bell in the top bar. */
  notify?: {
    api: NotifyApi;
    /** Id of the open project (notifications of it with a thread are opened here). */
    projectId: () => string | null;
    /** Everything not opened here (other projects, "shared"). */
    onOpen(n: Notification): void;
  };
  mentionCandidates: () => MentionCandidate[];
  overview?: (open: (path: string, id: string) => void) => ReviewOverviewSource;
  trackChanges?: Omit<TrackChangesControlOptions, "me" | "role">;
  /** Requests of MCP clients (desktop only). */
  onHostRequest?: (request: HostRequest) => void;
  /** localStorage prefix of the frame (default "quire.shell"). */
  storageKey?: string;
  bus?: Bus;
}

export interface WorkspaceHandle {
  readonly bus: Bus;
  readonly shell: ShellHandle;
  readonly editor: EditorHandle;
  readonly sidebar: SidebarHandle;
  readonly viewer: ViewerHandle;
  readonly preview: PreviewHandle;
  readonly help: HelpHandle;
  readonly outline: OutlineHandle;
  readonly logs: LogsHandle;
  readonly margin: ReviewMarginHandle | null;
  readonly history: HistoryPanelHandle | null;
  /** The open project (null: none). */
  project(): ProjectInfo | null;
  /** Current document provider (the server's while connected). */
  docs(): DocProvider;
  /**
   * Shows a project: file tree, title, documents, main file in the editor. `compile`: compile
   * once afterwards unless a result already arrived (the backend may have compiled before the
   * workspace listened).
   */
  attach(info: ProjectInfo, view?: { name?: string; title?: string; tooltip?: string; compile?: boolean }): Promise<void>;
  /** Forgets the open project (documents stay connected as they are). */
  detach(): void;
  setProjectName(name: string, tooltip?: string): void;
  /** Reconnects editor, presence and history after `collab()` changed. */
  reconnect(): Promise<void>;
  /** Re-reads `role()` (editor suggest mode, track changes, buttons). */
  refreshRole(): void;
  setStatus(text: string, kind?: "info" | "error"): void;
  reportError(err: unknown): void;
  /** Opens the file and focuses a review thread in the margin. */
  focusThread(path: string, id: string): Promise<void>;
  /** The current PDF as a browser download. */
  downloadPdf(): Promise<void>;
  /** Whether the last compilation had no errors (the PDF is current). */
  compileOk(): boolean;
  refreshMenu(): void;
  relabel(): void;
  destroy(): void;
}

/** Where a notification is opened: in this workspace (thread of the open project) or elsewhere. */
export function notificationTarget(
  n: Notification,
  openProject: string | null,
): { kind: "here"; path: string; threadId: string } | { kind: "elsewhere" } {
  if (n.kind !== "shared" && openProject !== null && n.projectId === openProject && n.threadId) {
    return { kind: "here", path: n.path, threadId: n.threadId };
  }
  return { kind: "elsewhere" };
}

/** Calls a module factory that may still be a stub (throws "not implemented"). */
function optional<T>(name: string, make: () => T): T | null {
  try {
    return make();
  } catch (err) {
    console.warn(`${name} unavailable:`, err);
    return null;
  }
}

function describe(outcome: CompileOutcome): [() => string, "info" | "error"] {
  const errors = outcome.diagnostics.filter((d) => d.severity === "error").length;
  const warnings = outcome.diagnostics.length - errors;
  if (!outcome.ok) {
    const first = outcome.diagnostics.find((d) => d.severity === "error");
    const where = first?.path && first.range ? ` (${first.path}:${first.range.start.line + 1})` : "";
    return [() => t("compileErrors", { count: errors, where, message: first?.message ?? "" }), "error"];
  }
  return [() => {
    const w = warnings ? t("compileWarnings", { count: warnings }) : "";
    const pages = t("compilePages", { count: outcome.pageCount });
    return `${pages}, ${outcome.durationMs} ms${w}`;
  }, "info"];
}

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}) {
  return Object.assign(document.createElement(tag), props);
}

function button(cls: string): HTMLButtonElement {
  return el("button", { type: "button", className: cls });
}

/** Builds the workspace inside `container` (replaces its children). */
export function mountWorkspace(container: HTMLElement, options: WorkspaceOptions): WorkspaceHandle {
  const { backend, me, role } = options;
  const bus = options.bus ?? new Bus();
  const collab = () => options.collab?.() ?? null;
  const docs = () => collab()?.docs ?? options.docs();
  const historyApi = () => options.history?.() ?? null;
  const cleanups: (() => void)[] = [];
  const listen = <K extends keyof WindowEventMap>(type: K, fn: (e: WindowEventMap[K]) => void) => {
    window.addEventListener(type, fn);
    cleanups.push(() => window.removeEventListener(type, fn));
  };
  const on: Bus["on"] = (event, handler) => {
    const off = bus.on(event, handler);
    cleanups.push(off);
    return off;
  };

  const rail: RailPanel[] = ["files", "search", ...(options.chat ? (["chat"] as const) : []), "help"];
  const shell = createShell(container, {
    bus,
    rail: rail.map((name) => ({ name, title: railTitle(name) })),
    storageKey: options.storageKey ?? "quire.shell",
  });
  const { slots } = shell;

  // ---- Top bar, PDF header, status line ----
  const projectName = el("span", { className: "project-name" });
  slots.topCenter.append(projectName);
  const homeBtn = options.home ? button("home-btn") : null;
  const homeLabel = homeBtn && iconLabel(homeBtn, "home", { iconOnly: true, size: 18 });
  if (homeBtn) {
    homeBtn.addEventListener("click", () => options.home!.run());
    slots.topLeft.append(homeBtn);
  }

  const tc = options.trackChanges;
  const suggest = tc ? null : button("suggest-toggle");
  if (suggest) {
    suggest.setAttribute("aria-pressed", "false");
    slots.topLeft.append(suggest);
  }
  const trackHost = tc ? el("span", { className: "workspace-track" }) : null;
  if (trackHost) slots.topLeft.append(trackHost);

  const presenceHost = el("span", { id: "presence" });
  const historyBtn = button("history-btn");
  const historyLabel = iconLabel(historyBtn, "history");
  const reviewBtn = button("review-btn");
  const reviewLabel = iconLabel(reviewBtn, "review");
  slots.topRight.append(presenceHost, historyBtn, reviewBtn);
  const bellHost = options.notify ? el("span", { className: "workspace-bell" }) : null;
  if (bellHost) slots.topEnd.append(bellHost);
  slots.topEnd.append(...(options.topBar ?? []));

  const pdfBar = el("div", { className: "pdf-bar" });
  const logsBtn = button("logs-btn");
  const logsLabel = iconLabel(logsBtn, "logs", { iconOnly: true });
  const logsCount = el("span", { className: "logs-count", hidden: true });
  logsBtn.append(logsCount);
  const downloadBtn = button("download-btn");
  const downloadLabel = iconLabel(downloadBtn, "download", { iconOnly: true });
  pdfBar.append(logsBtn, downloadBtn);
  const viewerHost = el("section", { id: "viewer" });
  slots.pdf.append(pdfBar, viewerHost);

  const status = el("span", { id: "status" });
  status.dataset.kind = "info";
  slots.status.append(status);

  let readStatus: (() => string) | null = null;
  function setStatus(text: string | (() => string), kind: "info" | "error" = "info") {
    readStatus = typeof text === "function" ? text : null;
    status.textContent = typeof text === "function" ? text() : text;
    status.dataset.kind = kind;
  }
  const reportError = (err: unknown) => setStatus(String(err instanceof Error ? err.message : err), "error");

  // ---- Modules ----
  let project: ProjectInfo | null = null;
  /** A project name was set (otherwise the top bar says "No project"). */
  let named = false;
  let destroyed = false;
  const viewer = createViewer(viewerHost, backend, bus);
  pdfBar.append(viewer.toolbar);
  slots.editor.id = "editor";
  const editor = createEditor(slots.editor, backend, bus, {
    docs,
    me,
    role,
    aiAsSuggestion: () => load("quire.kiAlsVorschlag") !== "nein",
    onAiEdit: (_path, summary) => void historyApi()?.note(AI_USER.name, summary).catch(() => {}),
  });
  const sidebarHost = el("div", { id: "sidebar" });
  slots.panel("files").append(sidebarHost);
  const sidebar = createSidebar(sidebarHost, backend, bus, {
    saveAll: () => editor.saveAll(),
    reloadFromDisk: (paths) => editor.reloadFromDisk(paths),
    moved: (from, to) => editor.moved(from, to),
    removed: (path) => editor.removed(path),
    canUpload: () => canEdit(role()),
  }, slots.panel("search"));
  let history: HistoryPanelHandle | null = null;
  let preview: PreviewHandle;
  const jump = (path: string, pos: Pos) => {
    preview.hide();
    history?.hide();
    void editor.open(path, pos);
  };
  // The outline follows every compilation: included files are read again only after a change on
  // the server/disk or when the copy is old, so typing does not fetch all chapters each time.
  const outlineTexts = new Map<string, { text: string; at: number }>();
  const outlineHost = el("div", { className: "ol-section" });
  slots.panel("files").append(outlineHost);
  const outline = createOutline(outlineHost, {
    async readFile(path) {
      const cached = outlineTexts.get(path);
      if (cached && path !== editor.activePath() && Date.now() - cached.at < 15_000) return cached.text;
      const text = await backend.readFile(path);
      outlineTexts.set(path, { text, at: Date.now() });
      return text;
    },
    main: () => project?.main ?? null,
    onJump: jump,
    collapseKey: "quire.outline.collapsed",
  });
  const refreshOutline = () => {
    if (shell.activePanel() === "files" && !outline.collapsed()) void outline.refresh();
  };
  const logs = createLogsPanel(slots.logs, { onJump: jump, onClose: () => shell.setLogsVisible(false) });
  // Preview lies over the editor area (created after the editor, which clears its container).
  const previewHost = el("div", { id: "preview" });
  slots.editor.append(previewHost);
  preview = createPreview(previewHost, backend, bus);
  // The Typst help fills the rail's help panel; its ✕ and Esc close the panel.
  const helpHost = el("div", { id: "hilfe" });
  slots.panel("help").append(helpHost);
  const help = createHelp(helpHost, bus);
  const helpObserver = new MutationObserver(() => {
    if (helpHost.hidden && shell.activePanel() === "help") shell.openPanel(null);
  });
  helpObserver.observe(helpHost, { attributes: true, attributeFilter: ["hidden"] });
  const historyHost = el("div", { id: "verlauf", hidden: true });
  slots.editor.append(historyHost);
  history = optional("History", () =>
    createHistoryPanel(historyHost, {
      api: {
        list: (limit, before) => need().list(limit, before),
        version: (rev) => need().version(rev),
        diff: (from, to, path) => need().diff(from, to, path),
        fileAt: (rev, path) => need().fileAt(rev, path),
        snapshot: (message) => need().snapshot(message),
        label: (rev, name) => need().label(rev, name),
        unlabel: (rev, name) => need().unlabel(rev, name),
        restore: (rev, path) => need().restore(rev, path),
        note: (author, text) => need().note(author, text),
      },
      bus,
      me: () => me().name,
      canEdit: () => options.canEditHistory?.() ?? canEdit(role()),
    }),
  );
  function need(): HistoryApi {
    const h = historyApi();
    if (!h) throw new Error(t("noHistory"));
    return h;
  }

  const margin = optional("Review", () =>
    createReviewMargin(slots.review, {
      editor,
      me,
      canResolve: () => canEdit(role()),
      canComment: () => canReview(role()),
      mentionCandidates: options.mentionCandidates,
      overview: options.overview?.((path, id) => void focusThread(path, id).catch(reportError)),
    }),
  );
  const presence = optional("Presence", () => createPresenceBar(presenceHost, bus));

  const track = tc
    ? createTrackChangesControl(trackHost!, { ...tc, me, role })
    : null;

  let chat: ChatHandle | null = null;
  const chatTitle = el("span", { className: "qs-head-title" });
  if (options.chat) {
    const chatHost = el("div", { className: "workspace-chat" });
    const head = el("div", { className: "qs-head" });
    head.append(chatTitle);
    slots.panel("chat").append(head, chatHost);
    const chatUser = options.chatUserId ?? (() => me().id.replace(/^u:/, ""));
    chat = createChatPanel(chatHost, {
      api: options.chat,
      me: () => ({ id: chatUser() }),
      onUnread: (count) => shell.setRailBadge("chat", count > 0 ? count : null),
    });
    chat.setVisible(shell.activePanel() === "chat");
  }

  let bell: BellHandle | null = null;
  if (options.notify && bellHost) {
    const notify = options.notify;
    bell = createNotificationBell(bellHost, {
      api: notify.api,
      onOpen(n) {
        const target = notificationTarget(n, notify.projectId());
        if (target.kind === "here") void focusThread(target.path, target.threadId).catch(reportError);
        else notify.onOpen(n);
      },
    });
  }

  // ---- Compilation ----
  let lastCompileOk = true;
  /** A compilation result arrived since mounting. */
  let compiled = false;
  function showOutcome(outcome: CompileOutcome) {
    if (destroyed) return;
    compiled = true;
    lastCompileOk = outcome.ok;
    editor.setDiagnostics(outcome.diagnostics);
    logs.setDiagnostics(outcome.diagnostics);
    const errors = outcome.diagnostics.filter((d) => d.severity === "error").length;
    const warnings = outcome.diagnostics.length - errors;
    logsCount.textContent = errors ? String(errors) : warnings ? String(warnings) : "";
    logsCount.dataset.kind = errors ? "error" : warnings ? "warning" : "";
    logsCount.hidden = !errors && !warnings;
    if (outcome.ok) void viewer.reload(outcome.pdfVersion);
    setStatus(...describe(outcome));
    refreshOutline();
  }

  // ---- Hints on open review items of other files ----
  /** Last summary from the backend (stored states, the active file's entry may be stale). */
  let storedReviewCounts: ReviewCount[] = [];
  let reviewSummaryGen = 0;
  let reviewSummaryTimer: ReturnType<typeof setTimeout> | null = null;

  /** Feeds the file tree and the Review button; the active file counts from its live store. */
  function applyReviewSummary() {
    const active = editor.activePath();
    const store = active ? editor.reviewStore(active) : null;
    const entries = storedReviewCounts.filter((c) => c.path !== active);
    if (active && store) {
      const live = countReviewItems(active, store.items().map((p) => p.item));
      if (live.suggestions + live.comments > 0) entries.push(live);
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    sidebar.setReviewCounts(entries);
    reviewBtn.classList.toggle("has-others", entries.some((c) => c.path !== active));
  }

  /** Fetches the summary again (server projects have no `.quire/`: empty for now). */
  async function refreshReviewSummary() {
    if (reviewSummaryTimer) clearTimeout(reviewSummaryTimer);
    reviewSummaryTimer = null;
    const gen = ++reviewSummaryGen;
    const summary = collab()
      ? []
      : await backend.reviewSummary().catch((err) => {
          console.warn("Review summary unavailable:", err);
          return [];
        });
    if (gen !== reviewSummaryGen || destroyed) return;
    storedReviewCounts = summary;
    applyReviewSummary();
  }

  /** After an edit: the stored state follows ~0.5 s after the last change, so wait a bit longer. */
  function scheduleReviewSummary(delay = 1500) {
    if (reviewSummaryTimer) clearTimeout(reviewSummaryTimer);
    reviewSummaryTimer = setTimeout(() => void refreshReviewSummary(), delay);
  }

  /** Open items of the active file on the "Review" button. */
  function labelReview() {
    const store = editor.activePath() ? editor.reviewStore() : null;
    const n = store ? store.items().length : 0;
    reviewLabel.textContent = n ? t("reviewCount", { count: n }) : t("review");
    // The number stays when a narrow top bar shows icons only.
    reviewBtn.dataset.count = n ? String(n) : "";
    reviewBtn.classList.toggle("active", shell.reviewVisible());
    reviewBtn.setAttribute("aria-pressed", String(shell.reviewVisible()));
  }

  // ---- Project room: presence and main file ----
  let unwatch = () => {};
  function watchProject() {
    unwatch();
    const room = collab()?.project;
    if (!room) {
      presence?.set([]);
      unwatch = () => {};
      return;
    }
    const { awareness, meta } = room;
    const update = () => {
      const entries: PresenceEntry[] = [];
      awareness.getStates().forEach((state, clientId) => {
        const user = state.user as CollabUser | undefined;
        // Only the others: my own avatar is the account menu.
        if (!user?.name || clientId === awareness.clientID) return;
        entries.push({ clientId, user, file: (state.file as string | undefined) ?? null, self: false });
      });
      presence?.set(entries);
    };
    awareness.setLocalStateField("file", editor.activePath());
    awareness.on("change", update);
    update();
    const offActive = bus.on("active-doc", ({ path }) => awareness.setLocalStateField("file", path));
    const onMeta = () => {
      const main = meta.get("main");
      if (typeof main === "string" && project && main !== project.main) bus.emit("set-main", { path: main });
    };
    meta.observe(onMeta);
    unwatch = () => {
      awareness.off("change", update);
      offActive();
      meta.unobserve(onMeta);
    };
  }

  async function reconnect() {
    historyBtn.disabled = !historyApi();
    await editor.reconnect();
    watchProject();
    syncTracking();
  }

  // ---- Track changes ----
  /** The editor's suggest mode follows the project's track-changes setting. */
  function syncTracking() {
    if (!tc) return;
    const want = isTracking(tc.get(), me().id, role());
    if (editor.suggesting() !== want) editor.setSuggesting(want);
  }
  if (tc) cleanups.push(tc.onChange(syncTracking));

  // ---- Wiring ----
  cleanups.push(backend.onCompiled(showOutcome));
  cleanups.push(
    backend.onFilesChanged((e) => {
      if (e.structureChanged) void sidebar.refresh();
      for (const path of e.paths) outlineTexts.delete(path);
      void editor.reloadFromDisk(e.paths);
      void refreshReviewSummary();
    }),
  );

  on("open-file", ({ path, pos }) => {
    preview.hide();
    history?.hide();
    void editor.open(path, pos);
  });
  on("preview-file", ({ path }) => void preview.show(path));
  on("forward-sync", async ({ path, pos }) => {
    const points = await backend.jumpFromCursor(path, pos);
    if (points.length) viewer.showPoints(points);
    else setStatus(() => t("noPdfLocation"));
  });
  on("pdf-click", async ({ point }) => {
    const target = await backend.jumpFromClick(point);
    if (!target) return;
    if (target.kind === "source") await editor.open(target.location.path, target.location.pos);
    else if (target.kind === "position") viewer.showPoints([target.point]);
    else await openExternal(target.url);
  });
  on("set-main", async ({ path }) => {
    const c = collab();
    if (project?.main === path && c?.status.mode === "remote") return;
    const outcome = await backend.setMainFile(path);
    if (project) project.main = path;
    if (c && canEdit(role()) && c.project.meta.get("main") !== path) c.project.meta.set("main", path);
    sidebar.setMain(path);
    showOutcome(outcome);
  });
  on("status", ({ text, kind }) => setStatus(text, kind));

  // ---- Review margin ----
  let offCount = () => {};
  const syncReview = () => {
    const path = editor.activePath();
    const store = path ? editor.reviewStore(path) : null;
    margin?.refresh();
    offCount();
    // The stored state of the active file is written with a delay: refresh the hints debounced.
    offCount = store
      ? store.onChange(() => {
          labelReview();
          scheduleReviewSummary();
        })
      : () => {};
    labelReview();
    applyReviewSummary();
  };
  cleanups.push(() => offCount());
  let reviewShown: boolean | null = null;
  const followLayout = () => {
    labelReview();
    const visible = shell.reviewVisible();
    if (visible === reviewShown) return;
    reviewShown = visible;
    syncReview();
  };
  on("active-doc", () => {
    syncReview();
    // Switching files: save pending review data first, then read the project-wide hints again.
    void editor
      .saveAll()
      .catch(() => {})
      .then(() => refreshReviewSummary());
  });
  const toggleReview = () => {
    if (!margin) return setStatus(() => t("reviewUnavailable"), "error");
    shell.setReviewVisible(!shell.reviewVisible());
  };
  on("toggle-review", toggleReview);
  reviewBtn.addEventListener("click", toggleReview);
  cleanups.push(shell.onLayoutChange(followLayout));
  followLayout();

  on("suggest-mode", ({ on: active }) => {
    setStatus(() => t(active ? "suggestOn" : "suggestOff"));
    // The editor's own shortcut toggled it: record that as my track-changes setting.
    if (tc && canEdit(role()) && active !== isTracking(tc.get(), me().id, role())) {
      const current = tc.get();
      tc.set({ everyone: current.everyone, users: { ...current.users, [me().id]: active } });
    }
  });
  const syncSuggest = () => suggest?.setAttribute("aria-pressed", String(editor.suggesting()));
  suggest?.addEventListener("click", () => {
    editor.setSuggesting(!editor.suggesting());
    syncSuggest();
  });
  cleanups.push(editor.onActiveChange(syncSuggest));
  syncSuggest();

  historyBtn.disabled = !historyApi();
  historyBtn.addEventListener("click", () => {
    if (!history) return setStatus(() => t("historyUnavailable"), "error");
    preview.hide();
    void history.toggle().catch(reportError);
  });
  logsBtn.addEventListener("click", () => shell.setLogsVisible(!shell.logsVisible()));
  downloadBtn.addEventListener("click", () => void exportPdf().catch(reportError));

  // ---- Rail: "help" is the Typst help ----
  let shownPanel = shell.activePanel();
  cleanups.push(
    shell.onLayoutChange(() => {
      const panel = shell.activePanel();
      // Also called for every width change: only a newly opened panel takes the focus.
      const opened = panel !== shownPanel;
      shownPanel = panel;
      if (opened && panel === "search") sidebar.showSearch();
      if (opened) refreshOutline();
      if (panel === "help" && !help.isOpen()) help.show();
      else if (panel !== "help" && help.isOpen()) help.hide();
      chat?.setVisible(panel === "chat");
      logsBtn.classList.toggle("active", shell.logsVisible());
      logsBtn.setAttribute("aria-pressed", String(shell.logsVisible()));
    }),
  );

  // ---- MCP ----
  on("editor-state", (s) => void backend.updateEditorState(s).catch(() => {}));
  if (options.onHostRequest) cleanups.push(backend.onHostRequest(options.onHostRequest));

  // ---- Keys ----
  const toggleHelp = () => shell.openPanel(shell.activePanel() === "help" ? null : "help");
  const exportPdf = () => (options.exportPdf ? options.exportPdf.run() : downloadPdf());
  listen("keydown", (e) => {
    if (e.key === "F1") {
      e.preventDefault();
      toggleHelp();
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.shiftKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      shell.openPanel("search");
      sidebar.showSearch();
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
      // Every edit compiles by itself; this repeats it, e.g. after a failed package download.
      e.preventDefault();
      if (project && !e.repeat) void editor.saveAll().then(() => backend.compile()).then(showOutcome).catch(reportError);
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === "e") {
      e.preventDefault();
      void exportPdf().catch(reportError);
    }
  });
  listen("beforeunload", (e) => {
    if (editor.isDirty()) e.preventDefault();
  });

  /** Saves the current PDF as a browser download. */
  async function downloadPdf() {
    if (!project) return setStatus(() => t("openFirst"), "error");
    const name = (project.main.split("/").pop() ?? "dokument.typ").replace(/\.typ$/i, "") + ".pdf";
    const bytes = await backend.pdf();
    if (!bytes) return setStatus(() => t("noPdf"), "error");
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
    el("a", { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const usedLastGood = !lastCompileOk;
    setStatus(() => t("pdfDownloaded", { name, hint: usedLastGood ? t("lastGoodHint") : "" }));
  }

  async function focusThread(path: string, id: string) {
    preview.hide();
    history?.hide();
    await editor.open(path);
    shell.setReviewVisible(true);
    margin?.refresh();
    // Cards are placed after the next layout pass.
    await new Promise((resolve) => setTimeout(resolve, 0));
    margin?.focusItem(id);
  }

  // ---- Menu and texts ----
  function buildMenu(): MenuItem[] {
    const defaults: MenuItem[] = [
      {
        id: "export-pdf",
        section: "file",
        label: options.exportPdf?.label() ?? t("downloadPdf"),
        shortcut: "⌘E",
        run: () => void exportPdf().catch(reportError),
        disabled: () => !project,
      },
      { id: "toggle-review", section: "view", label: t("showReview"), run: () => bus.emit("toggle-review", {}), disabled: () => !margin },
      { id: "toggle-logs", section: "view", label: t("showLogs"), run: () => shell.setLogsVisible(!shell.logsVisible()) },
      { id: "reset-layout", section: "view", label: t("resetLayout"), run: () => shell.resetLayout?.() },
      { id: "lang-de", section: "settings", label: t("langDe"), run: () => setLocale("de"), disabled: () => getLocale() === "de" },
      { id: "lang-en", section: "settings", label: t("langEn"), run: () => setLocale("en"), disabled: () => getLocale() === "en" },
      { id: "typst-help", section: "help", label: t("typstHelp"), shortcut: "F1", run: toggleHelp },
    ];
    return options.menu ? options.menu(defaults) : defaults;
  }

  function relabel() {
    shell.relabel();
    outline.relabel();
    margin?.relabel();
    relabelTree(slots.review);
    logs.relabel();
    track?.relabel();
    chat?.relabel();
    chatTitle.textContent = railTitle("chat");
    bell?.relabel();
    editor.relabel();
    sidebar.relabel();
    viewer.relabel();
    preview.relabel();
    help.relabel();
    history?.relabel();
    presence?.relabel();
    relabelShareDialogs(bus);
    if (readStatus) status.textContent = readStatus();
    if (homeBtn) {
      homeLabel!.textContent = options.home!.label();
      homeBtn.title = options.home!.label();
    }
    downloadLabel.textContent = options.exportPdf?.label() ?? t("downloadPdf");
    downloadBtn.title = `${downloadLabel.textContent} (⌘E)`;
    if (!project && !named) projectName.textContent = t("noProject");
    if (suggest) {
      suggest.textContent = t("suggesting");
      suggest.title = t("suggestingTitle");
    }
    reviewBtn.title = t("reviewTitle");
    historyLabel.textContent = t("history");
    historyBtn.title = t("historyTitle");
    logsBtn.title = t("logsTitle");
    logsLabel.textContent = t("logs");
    labelReview();
    options.onRelabel?.();
    shell.setMenu(buildMenu());
  }
  cleanups.push(onLocaleChange(() => relabel()));
  relabel();
  // The open panel from the last session: start what it needs (help).
  if (shell.activePanel() === "help") help.show();

  const handle: WorkspaceHandle = {
    bus,
    shell,
    editor,
    sidebar,
    viewer,
    preview,
    help,
    outline,
    logs,
    margin,
    history,
    project: () => project,
    docs,
    async attach(info, view = {}) {
      project = info;
      sidebar.setProject(info);
      sidebar.setMain(info.main);
      outlineTexts.clear();
      const name = view.name ?? info.root.split(/[\\/]/).pop() ?? "";
      handle.setProjectName(name, view.tooltip ?? info.root);
      document.title = view.title ?? `${name} – Quire`;
      await reconnect();
      await editor.open(info.main);
      if (view.compile && !compiled) void backend.compile().then(showOutcome).catch(reportError);
      void refreshReviewSummary();
      refreshOutline();
    },
    detach() {
      project = null;
    },
    setProjectName(name, tooltip) {
      named = true;
      projectName.textContent = name;
      projectName.title = tooltip ?? name;
    },
    reconnect,
    refreshRole() {
      sidebar.refreshRole();
      syncTracking();
      track?.relabel();
      historyBtn.disabled = !historyApi();
      margin?.refresh();
    },
    setStatus,
    reportError,
    focusThread,
    downloadPdf,
    compileOk: () => lastCompileOk,
    refreshMenu: () => shell.setMenu(buildMenu()),
    relabel,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (reviewSummaryTimer) clearTimeout(reviewSummaryTimer);
      unwatch();
      for (const fn of cleanups.splice(0)) fn();
      helpObserver.disconnect();
      for (const m of [bell, chat, track, presence, margin, history, help, preview, logs, outline, sidebar, editor, viewer]) {
        try {
          m?.destroy();
        } catch (err) {
          console.warn("destroy:", err);
        }
      }
      shell.destroy();
    },
  };
  return handle;
}
