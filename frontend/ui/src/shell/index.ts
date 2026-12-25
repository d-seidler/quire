// CONTRACT (fixed): the app frame shared by the desktop app and the web app, Overleaf-like.
//
// ┌ top bar ──────────────────────────────────────────────────────────────────────────────┐
// │ [☰] [topLeft: home, track]  [topCenter: project name]  [topRight: History, …] [E|B|P] [topEnd] │
// ├──┬────────────┬──────────────────────────────┬──────────┬─────────────────────────────┤
// │R │ panel      │ editor                       │ review   │ pdf                         │
// │a │ (one rail  │ (tabs + CodeMirror)          │ (margin, │ (viewer with its toolbar)   │
// │i │  entry)    │                              │ optional)├─────────────────────────────┤
// │l │            │                              │          │ logs (optional)             │
// ├──┴────────────┴──────────────────────────────┴──────────┴─────────────────────────────┤
// │ status                                                                                 │
// └───────────────────────────────────────────────────────────────────────────────────────┘
//
// The shell only builds the frame: rail, splits, view modes, menu. Modules are mounted into
// `slots` by the app entry (frontend/desktop/src/main.ts, frontend/web/src/project.ts); the
// shell never imports editor, viewer, review or other feature modules.

import "./shell.css";
import type { Bus } from "../bus";
import { iconLabel, pathIcon } from "../icons";
import { railTitle, t } from "./i18n";

export { railTitle } from "./i18n";

export type RailPanel = "files" | "search" | "outline" | "chat" | "help";
export type ViewMode = "editor" | "both" | "pdf";

export interface ShellSlots {
  /** Right of the menu button: way back to the project list, track changes. */
  topLeft: HTMLElement;
  /** Middle of the top bar: project name. */
  topCenter: HTMLElement;
  /** Right of the top bar, before the view modes: presence, History, Review. */
  topRight: HTMLElement;
  /** Right end of the top bar, after the view modes: Share, notifications, account. */
  topEnd: HTMLElement;
  /** Container of one rail panel (created for every entry of `ShellOptions.rail`). */
  panel(name: RailPanel): HTMLElement;
  /** Editor column (tabs + CodeMirror). */
  editor: HTMLElement;
  /** Review margin right of the editor; hidden while `reviewVisible()` is false. */
  review: HTMLElement;
  /** PDF column, including the viewer's own toolbar. */
  pdf: HTMLElement;
  /** "Logs und Fehler" panel below the PDF; hidden while `logsVisible()` is false. */
  logs: HTMLElement;
  /** Right part of the bottom bar (compile status text). */
  status: HTMLElement;
}

export interface MenuItem {
  id: string;
  /** Already translated. */
  label: string;
  /** Display text such as "⌘E"; the shell does not bind the key. */
  shortcut?: string;
  section: "file" | "view" | "settings" | "help";
  run: () => void;
  disabled?: () => boolean;
}

export interface RailEntry {
  name: RailPanel;
  /** Already translated tooltip. */
  title: string;
}

export interface ShellOptions {
  bus: Bus;
  /** Entries of the icon rail, top to bottom; "help" is placed at the bottom. */
  rail: RailEntry[];
  /** Panel open at start (default "files"); null = all closed. */
  initialPanel?: RailPanel | null;
  /** localStorage key prefix for widths, view mode and open panel (default "quire.shell"). */
  storageKey?: string;
}

export interface ShellHandle {
  readonly slots: ShellSlots;
  /** Opens one rail panel (closes the others); null closes all. ⌘B toggles the last one. */
  openPanel(name: RailPanel | null): void;
  activePanel(): RailPanel | null;
  /** Small count on a rail icon (unread chat messages, search hits); null removes it. */
  setRailBadge(name: RailPanel, count: number | null): void;
  setViewMode(mode: ViewMode): void;
  viewMode(): ViewMode;
  setReviewVisible(visible: boolean): void;
  reviewVisible(): boolean;
  setLogsVisible(visible: boolean): void;
  logsVisible(): boolean;
  /** Replaces the menu items (called again after a language change). */
  setMenu(items: MenuItem[]): void;
  /** Re-reads all texts of the frame (after `setLocale`). */
  relabel(): void;
  /** Fires after panel, view mode, review/logs visibility or a split width changed. */
  onLayoutChange(cb: () => void): () => void;
  /** Back to the default widths, heights and view mode (menu "reset layout"). */
  resetLayout?(): void;
  destroy(): void;
}

// ---- Sizes ----------------------------------------------------------------------------

type Size = "panel" | "review" | "pdf" | "logs";

/** Smallest sizes in px; the editor column never gets narrower than EDITOR_MIN while dragging. */
const MIN: Record<Size, number> = { panel: 160, review: 200, pdf: 240, logs: 80 };
const EDITOR_MIN = 240;
const PANEL_DEFAULT: Partial<Record<RailPanel, number>> = { help: 440, chat: 320 };
const DEFAULTS = { panel: 260, review: 280, logs: 200 };
const MODES: ViewMode[] = ["editor", "both", "pdf"];

/** Stored sizes; keys "panel:<name>", "review", "pdf", "logs". Missing = default. */
type Widths = Record<string, number>;

/** 18×18 line icons, drawn with the text colour. */
const ICONS: Record<RailPanel, string> = {
  files: "M3 5.5A1.5 1.5 0 0 1 4.5 4h3l1.5 2h4.5A1.5 1.5 0 0 1 15 7.5v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 3 13.5z",
  search: "M8 3.5a4.5 4.5 0 1 1 0 9a4.5 4.5 0 0 1 0-9zM11.3 11.3L15 15",
  outline: "M3 4.5h1.5M7 4.5h8M5 9h1.5M9 9h6M5 13.5h1.5M9 13.5h6",
  chat: "M3.5 4h11a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H8l-3.5 3v-3h-1a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z",
  help: "M9 2.75a6.25 6.25 0 1 1 0 12.5a6.25 6.25 0 0 1 0-12.5zM7 7.2a2 2 0 1 1 2.8 1.8c-.5.3-.8.7-.8 1.3v.4M9 12.6v.1",
};


function div(cls: string): HTMLDivElement {
  const e = document.createElement("div");
  e.className = cls;
  return e;
}

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function save(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // no storage (privacy mode): the layout is just not remembered
  }
}

const SECTIONS: MenuItem["section"][] = ["file", "view", "settings", "help"];

/** Builds the frame inside `root` (replaces its children). */
export function createShell(root: HTMLElement, options: ShellOptions): ShellHandle {
  const prefix = options.storageKey ?? "quire.shell";
  const keys = { widths: `${prefix}.widths`, mode: `${prefix}.mode`, panel: `${prefix}.panel` };
  const entries = [
    ...options.rail.filter((e) => e.name !== "help"),
    ...options.rail.filter((e) => e.name === "help"),
  ];
  const known = (name: unknown): name is RailPanel => entries.some((e) => e.name === name);

  let widths: Widths = {};
  try {
    const parsed = JSON.parse(load(keys.widths) ?? "{}");
    if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed)) if (typeof v === "number" && v > 0) widths[k] = v;
    }
  } catch {
    widths = {};
  }
  const storedMode = load(keys.mode);
  let mode: ViewMode = MODES.includes(storedMode as ViewMode) ? (storedMode as ViewMode) : "both";
  const storedPanel = load(keys.panel);
  let active: RailPanel | null =
    storedPanel === "none" ? null : known(storedPanel) ? storedPanel : options.initialPanel === undefined ? "files" : options.initialPanel;
  if (active && !known(active)) active = null;
  let lastPanel: RailPanel | null = active ?? entries[0]?.name ?? null;
  let review = false;
  let logs = false;
  let menuItems: MenuItem[] = [];
  const listeners = new Set<() => void>();

  // ---- Top bar ----
  root.classList.add("qs");
  const top = div("qs-top");
  const menuWrap = div("qs-menu-wrap");
  const menuBtn = document.createElement("button");
  menuBtn.type = "button";
  menuBtn.className = "qs-menu-btn";
  menuBtn.setAttribute("aria-haspopup", "menu");
  menuBtn.setAttribute("aria-expanded", "false");
  const menuLabel = iconLabel(menuBtn, "menu");
  const menu = div("qs-menu");
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menuWrap.append(menuBtn, menu);
  const topLeft = div("qs-top-left");
  const topCenter = div("qs-top-center");
  const topRight = div("qs-top-right");
  const topEnd = div("qs-top-end");
  const modes = div("qs-modes");
  modes.setAttribute("role", "group");
  const start = div("qs-top-side");
  start.append(menuWrap, topLeft);
  const end = div("qs-top-side qs-top-side-end");
  end.append(topRight, modes, topEnd);
  top.append(start, topCenter, end);

  // ---- Rail and columns ----
  const body = div("qs-body");
  const rail = document.createElement("nav");
  rail.className = "qs-rail";
  const railButtons = new Map<RailPanel, { btn: HTMLButtonElement; badge: HTMLSpanElement }>();
  for (const entry of entries) {
    if (entry.name === "help") rail.append(div("qs-rail-gap"));
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "qs-rail-btn";
    btn.dataset.rail = entry.name;
    const badge = document.createElement("span");
    badge.className = "qs-badge";
    badge.hidden = true;
    btn.append(pathIcon(ICONS[entry.name]), badge);
    btn.addEventListener("click", () => openPanel(active === entry.name ? null : entry.name));
    rail.append(btn);
    railButtons.set(entry.name, { btn, badge });
  }

  const panelCol = div("qs-col qs-panel-col");
  const panels = new Map<RailPanel, HTMLElement>();
  for (const entry of entries) {
    const p = div("qs-panel");
    p.dataset.panel = entry.name;
    panelCol.append(p);
    panels.set(entry.name, p);
  }
  const editorCol = div("qs-col qs-editor-col");
  const editor = div("qs-slot qs-editor");
  editorCol.append(editor);
  const reviewCol = div("qs-col qs-review-col");
  const reviewSlot = div("qs-slot qs-review");
  reviewCol.append(reviewSlot);
  const pdfCol = div("qs-col qs-pdf-col");
  const pdf = div("qs-slot qs-pdf");
  const logsSlot = div("qs-slot qs-logs");
  const logsWrap = div("qs-logs-wrap");
  logsWrap.append(logsSlot);

  const splitters: { el: HTMLElement; size: Size; row?: boolean }[] = [];
  const splitter = (size: Size, row = false): HTMLElement => {
    const el = div(row ? "qs-split qs-split-row" : "qs-split");
    el.dataset.split = size;
    el.setAttribute("role", "separator");
    el.setAttribute("aria-orientation", row ? "horizontal" : "vertical");
    splitters.push({ el, size, row });
    return el;
  };
  const panelSplit = splitter("panel");
  const reviewSplit = splitter("review");
  const pdfSplit = splitter("pdf");
  const logsSplit = splitter("logs", true);
  pdfCol.append(pdf, logsSplit, logsWrap);
  body.append(rail, panelCol, panelSplit, editorCol, reviewSplit, reviewCol, pdfSplit, pdfCol);

  // ---- Bottom bar ----
  const bottom = div("qs-bottom");
  const modeButtons = new Map<ViewMode, HTMLButtonElement>();
  const modeLabels = new Map<ViewMode, HTMLElement>();
  for (const m of MODES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "qs-mode";
    b.dataset.mode = m;
    b.addEventListener("click", () => setViewMode(m));
    modeLabels.set(m, iconLabel(b, `mode-${m}`, { iconOnly: true }));
    modes.append(b);
    modeButtons.set(m, b);
  }
  const status = div("qs-status");
  bottom.append(status);

  root.replaceChildren(top, body, bottom);

  // ---- Layout ----
  const sizeKey = (size: Size) => (size === "panel" ? `panel:${active ?? "files"}` : size);
  const defaultSize = (size: Size): number | null =>
    size === "panel" ? (PANEL_DEFAULT[active ?? "files"] ?? DEFAULTS.panel) : size === "pdf" ? null : DEFAULTS[size];
  const sizeOf = (size: Size) => widths[sizeKey(size)] ?? defaultSize(size);

  /** Shows and hides columns with CSS only: slotted modules stay where they are. */
  function apply() {
    const showSide = mode !== "pdf";
    root.dataset.mode = mode;
    panelCol.hidden = !showSide || active === null;
    for (const [name, p] of panels) p.hidden = name !== active;
    editorCol.hidden = !showSide;
    reviewCol.hidden = !showSide || !review;
    pdfCol.hidden = mode === "editor";
    logsWrap.hidden = !logs;
    panelSplit.hidden = panelCol.hidden;
    reviewSplit.hidden = reviewCol.hidden;
    pdfSplit.hidden = mode !== "both";
    logsSplit.hidden = !logs;

    panelCol.style.width = `${sizeOf("panel")}px`;
    reviewCol.style.width = `${sizeOf("review")}px`;
    const pdfWidth = sizeOf("pdf");
    // Without a stored width, editor and PDF share the room equally (CSS).
    pdfCol.style.flex = pdfWidth === null ? "" : `0 1 ${pdfWidth}px`;
    pdfCol.dataset.auto = String(pdfWidth === null);
    logsWrap.style.height = `${sizeOf("logs")}px`;

    for (const [name, { btn }] of railButtons) {
      btn.setAttribute("aria-pressed", String(name === active));
      btn.classList.toggle("active", name === active);
    }
    for (const [m, b] of modeButtons) {
      b.setAttribute("aria-pressed", String(m === mode));
      b.classList.toggle("active", m === mode);
    }
  }

  function changed() {
    apply();
    for (const cb of [...listeners]) cb();
  }

  function storeWidths() {
    save(keys.widths, Object.keys(widths).length ? JSON.stringify(widths) : null);
  }

  function openPanel(name: RailPanel | null) {
    if (name !== null && !known(name)) return;
    let modeChanged = false;
    if (name !== null) {
      lastPanel = name;
      // A panel is hidden in "PDF" mode: opening one brings the editor side back.
      if (mode === "pdf") {
        mode = "both";
        save(keys.mode, mode);
        modeChanged = true;
      }
    }
    if (name === active && !modeChanged) return;
    active = name;
    save(keys.panel, name ?? "none");
    changed();
  }

  function setViewMode(next: ViewMode) {
    if (!MODES.includes(next) || next === mode) return;
    mode = next;
    save(keys.mode, mode);
    changed();
  }

  // ---- Splitters ----
  for (const { el, size, row } of splitters) {
    el.addEventListener("dblclick", () => {
      delete widths[sizeKey(size)];
      storeWidths();
      changed();
    });
    el.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const target = size === "panel" ? panelCol : size === "review" ? reviewCol : size === "pdf" ? pdfCol : logsWrap;
      const rect = target.getBoundingClientRect();
      const start = row ? e.clientY : e.clientX;
      const startSize = row ? rect.height : rect.width;
      // Room the neighbour can give: the editor (columns) or the PDF (logs).
      const spare = row
        ? pdf.getBoundingClientRect().height - MIN.pdf / 2
        : editorCol.getBoundingClientRect().width - EDITOR_MIN;
      const max = Math.max(MIN[size], startSize + Math.max(0, spare));
      // The panel grows to the right, everything else towards the left/top.
      const sign = size === "panel" ? 1 : -1;
      root.classList.add(row ? "qs-resizing-row" : "qs-resizing");
      const move = (ev: MouseEvent) => {
        const delta = ((row ? ev.clientY : ev.clientX) - start) * sign;
        widths[sizeKey(size)] = Math.round(Math.min(max, Math.max(MIN[size], startSize + delta)));
        apply();
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        root.classList.remove("qs-resizing", "qs-resizing-row");
        storeWidths();
        changed();
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
  }

  // ---- Menu ----
  const menuButtons = () => [...menu.querySelectorAll<HTMLButtonElement>(".qs-menu-item:not(:disabled)")];

  function renderMenu() {
    const groups = SECTIONS.map((s) => menuItems.filter((i) => i.section === s)).filter((g) => g.length);
    const children: HTMLElement[] = [];
    groups.forEach((group, gi) => {
      if (gi > 0) {
        const sep = div("qs-menu-sep");
        sep.setAttribute("role", "separator");
        children.push(sep);
      }
      for (const item of group) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "qs-menu-item";
        b.setAttribute("role", "menuitem");
        b.dataset.menu = item.id;
        b.dataset.section = item.section;
        b.tabIndex = -1;
        b.disabled = item.disabled?.() ?? false;
        const label = document.createElement("span");
        label.className = "qs-menu-label";
        label.textContent = item.label;
        b.append(label);
        if (item.shortcut) {
          const key = document.createElement("span");
          key.className = "qs-menu-key";
          key.textContent = item.shortcut;
          b.append(key);
        }
        b.addEventListener("click", () => {
          closeMenu(true);
          item.run();
        });
        children.push(b);
      }
    });
    menu.replaceChildren(...children);
  }

  function openMenu(focusFirst: boolean) {
    renderMenu();
    menu.hidden = false;
    menuBtn.setAttribute("aria-expanded", "true");
    if (focusFirst) menuButtons()[0]?.focus();
    else menu.focus();
  }

  function closeMenu(focusButton: boolean) {
    if (menu.hidden) return;
    menu.hidden = true;
    menuBtn.setAttribute("aria-expanded", "false");
    if (focusButton) menuBtn.focus();
  }

  menu.tabIndex = -1;
  menuBtn.addEventListener("click", () => (menu.hidden ? openMenu(false) : closeMenu(false)));
  menuBtn.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openMenu(true);
    }
  });
  menu.addEventListener("keydown", (e) => {
    const items = menuButtons();
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const focus = (i: number) => items[(i + items.length) % items.length]?.focus();
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      focus(at + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focus(at < 0 ? -1 : at - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focus(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focus(-1);
    } else if (e.key === "Tab") {
      closeMenu(false);
    }
  });
  const outside = (e: MouseEvent) => {
    if (!menuWrap.contains(e.target as Node)) closeMenu(false);
  };
  document.addEventListener("mousedown", outside);

  // ---- ⌘B ----
  const keydown = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "b") return;
    // Not while typing in a form field (CodeMirror is fine).
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest("input, textarea, select, [contenteditable]") && !target.closest(".cm-editor")) return;
    e.preventDefault();
    openPanel(active ? null : lastPanel);
  };
  window.addEventListener("keydown", keydown);

  // ---- Texts ----
  function relabel() {
    menuLabel.textContent = t("menu");
    menuBtn.title = t("menuTitle");
    rail.setAttribute("aria-label", t("rail"));
    for (const entry of entries) {
      const { btn } = railButtons.get(entry.name)!;
      const title = relabelled ? railTitle(entry.name) : entry.title;
      btn.title = t("railToggle", { title });
      btn.setAttribute("aria-label", title);
    }
    modes.setAttribute("aria-label", t("modes"));
    for (const [m, b] of modeButtons) {
      modeLabels.get(m)!.textContent = t(`mode_${m}`);
      b.title = t(`modeTitle_${m}`);
    }
    for (const { el, row } of splitters) el.title = t(row ? "splitterRow" : "splitter");
    if (!menu.hidden) renderMenu();
  }
  // The app's titles are used until the first language change; then the shell's own texts.
  let relabelled = false;
  relabel();
  relabelled = true;
  apply();

  const slots: ShellSlots = {
    topLeft,
    topCenter,
    topRight,
    topEnd,
    panel(name) {
      const p = panels.get(name);
      if (!p) throw new Error(`no rail entry "${name}"`);
      return p;
    },
    editor,
    review: reviewSlot,
    pdf,
    logs: logsSlot,
    status,
  };

  return {
    slots,
    openPanel,
    activePanel: () => active,
    setRailBadge(name, count) {
      const b = railButtons.get(name);
      if (!b) return;
      b.badge.hidden = count === null;
      b.badge.textContent = count === null ? "" : count > 99 ? "99+" : String(count);
    },
    setViewMode,
    viewMode: () => mode,
    setReviewVisible(visible) {
      if (visible === review) return;
      review = visible;
      changed();
    },
    reviewVisible: () => review,
    setLogsVisible(visible) {
      if (visible === logs) return;
      logs = visible;
      changed();
    },
    logsVisible: () => logs,
    setMenu(items) {
      menuItems = items;
      if (!menu.hidden) renderMenu();
    },
    relabel,
    onLayoutChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    resetLayout() {
      widths = {};
      storeWidths();
      mode = "both";
      save(keys.mode, mode);
      changed();
    },
    destroy() {
      window.removeEventListener("keydown", keydown);
      document.removeEventListener("mousedown", outside);
      listeners.clear();
      root.classList.remove("qs","qs-resizing", "qs-resizing-row");
      delete root.dataset.mode;
      root.replaceChildren();
    },
  };
}
