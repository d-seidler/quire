// CONTRACT (fixed): history panel, Overleaf-like.
// Implemented in wave 4 (task "historyui"). Types: ../collab/types.ts.

import "./history.css";
import { getLocale } from "../i18n";
import { bindLabel, relabelTree, translatedText } from "../workspace/relabel";
import { displayAiName, storedAiSuffix } from "../collab/i18n";
import { t } from "./i18n";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { unifiedMergeView } from "@codemirror/merge";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { typst_lezer } from "codemirror-lang-typst/lezer";
import type { Bus } from "../bus";
import type { ChangeStatus, FileDiff, HistoryApi, Version } from "../collab/types";

export interface HistoryPanelOptions {
  api: HistoryApi;
  bus: Bus;
  /** Display name of the current user (for notes). */
  me: () => string;
  /** False for read/review roles: label, snapshot and restore are disabled. */
  canEdit: () => boolean;
}

export interface HistoryPanelHandle {
  /** Opens the panel (replaces the editor area like the preview) and loads the list. */
  show(): Promise<void>;
  hide(): void;
  toggle(): Promise<void>;
  readonly visible: boolean;
  /** Reloads the list (e.g. after a snapshot elsewhere). */
  refresh(): Promise<void>;
  relabel(): void;
  destroy(): void;
}

const PAGE_SIZE = 20;

const DAY_FORMAT = (locale: string) => new Intl.DateTimeFormat(locale, {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
});

class Latest {
  private n = 0;

  begin(): () => boolean {
    const id = ++this.n;
    return () => id === this.n;
  }

  invalidate(): void {
    this.n++;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  text?: string | (() => string),
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cls;
  if (typeof text === "function") node.append(translatedText(text));
  else if (text !== undefined) node.textContent = text;
  return node;
}

function button(cls: string, text: string | (() => string), title?: () => string): HTMLButtonElement {
  const btn = el("button", `hist-btn ${cls}`, text);
  btn.type = "button";
  if (title) bindLabel(btn, () => { btn.title = title(); });
  return btn;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDayLabel(d: Date, todayKey: string, yesterdayKey: string): string {
  const key = dayKey(d);
  if (key === todayKey) return t("today");
  if (key === yesterdayKey) return t("yesterday");
  return DAY_FORMAT(getLocale() === "de" ? "de-DE" : "en").format(d);
}

function formatFilePath(path: string, oldPath: string | null, status: ChangeStatus): string {
  return status === "renamed" && oldPath ? `${oldPath} → ${path}` : path;
}

/** Groups versions by local calendar day (newest first), label "Heute", "Gestern" or e.g. "Mo, 16. Nov. 2026". */
export function groupByDay(versions: Version[], now: Date): { day: string; versions: Version[] }[] {
  if (versions.length === 0) return [];
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const todayKey = dayKey(today);
  const yesterdayKey = dayKey(yesterday);

  const sorted = [...versions].sort((a, b) => b.time - a.time);
  const groups: { key: string; day: string; versions: Version[] }[] = [];

  for (const v of sorted) {
    const d = new Date(v.time);
    const k = dayKey(d);
    const last = groups[groups.length - 1];
    if (last && last.key === k) {
      last.versions.push(v);
    } else {
      groups.push({ key: k, day: formatDayLabel(d, todayKey, yesterdayKey), versions: [v] });
    }
  }

  return groups.map(({ day, versions: groupVersions }) => ({ day, versions: groupVersions }));
}

/** Version list, diff viewer, and snapshot, labeling, and restore controls. */
export function createHistoryPanel(container: HTMLElement, options: HistoryPanelOptions): HistoryPanelHandle {
  const { api, bus, canEdit } = options;
  void options.me;

  container.hidden = true;
  container.tabIndex = -1;
  container.classList.add("hist");

  // ---- Header / Toolbar ------------------------------------------------
  const closeBtn = button("hist-close", "✕", () => t("closeTitle"));
  bindLabel(closeBtn, () => { closeBtn.setAttribute("aria-label", t("close")); });
  const titleEl = el("span", "hist-title", () => t("title"));
  const msgInput = el("input", "hist-msg-input");
  msgInput.type = "text";
  bindLabel(msgInput, () => { msgInput.placeholder = t("messagePlaceholder"); });
  bindLabel(msgInput, () => { msgInput.setAttribute("aria-label", t("message")); });
  const snapshotBtn = button("hist-snapshot", () => t("snapshot"));

  const filterWrap = el("label", "hist-filter");
  const filterCheckbox = document.createElement("input");
  filterCheckbox.type = "checkbox";
  filterCheckbox.className = "hist-filter-named";
  filterWrap.append(filterCheckbox, el("span", "", () => t("namedOnly")));

  const header = el("div", "hist-header");
  header.append(closeBtn, titleEl, el("span", "hist-spacer"), msgInput, snapshotBtn, filterWrap);

  // ---- Body: Left List + Right Diffs ----------------------------------
  const listEl = el("div", "hist-list");
  listEl.setAttribute("role", "listbox");
  const loadMoreBtn = button("hist-load-more", () => t("loadMore"));
  const listFooter = el("div", "hist-list-footer");
  listFooter.append(loadMoreBtn);
  listFooter.hidden = true;

  const listPane = el("div", "hist-list-pane");
  listPane.append(listEl, listFooter);

  let readDiffSummary = () => t("selectVersion");
  const diffSummary = el("span", "hist-diff-summary", () => readDiffSummary());
  const compareCurrentBtn = button("hist-compare-current", () => t("compareCurrent"));
  compareCurrentBtn.disabled = true;
  const diffHeader = el("div", "hist-diff-header");
  diffHeader.append(diffSummary, compareCurrentBtn);

  const diffContent = el("div", "hist-diff-content");
  diffContent.append(el("div", "hist-empty", () => t("selectHint")));

  const diffPane = el("div", "hist-diff-pane");
  diffPane.append(diffHeader, diffContent);

  const body = el("div", "hist-body");
  body.append(listPane, diffPane);
  container.replaceChildren(header, body);

  // ---- State -----------------------------------------------------------
  const ac = new AbortController();
  const listLatest = new Latest();
  const diffLatest = new Latest();

  let versions: Version[] = [];
  let hasMore = false;
  let onlyNamed = false;
  let anchorRev: string | null = null;
  let compareRev: string | null = null;
  let targetRev: string | null = null;
  let compareCurrent = false;
  let renamingRev: string | null = null;
  let snapshotting = false;
  let loadingMore = false;
  let diffViews: EditorView[] = [];

  function reportError(err: unknown) {
    const text = err instanceof Error ? err.message : String(err);
    bus.emit("status", { text: text || t("error"), kind: "error" });
  }

  function clearDiffViews() {
    for (const view of diffViews) view.destroy();
    diffViews = [];
  }

  function syncToolbarControls() {
    const editable = canEdit();
    snapshotBtn.disabled = !editable || snapshotting;
    msgInput.disabled = !editable || snapshotting;
    compareCurrentBtn.disabled = (targetRev ?? anchorRev) === null;
  }

  function isVersionSelected(rev: string): boolean {
    return rev === anchorRev || rev === compareRev;
  }

  function formatVersionLabel(v: Version): string {
    const time = formatTime(v.time);
    return v.labels.length > 0 ? `${v.labels[0]} (${time})` : time;
  }

  function renderAuthorBadge(author: string): HTMLElement {
    const span = el("span", "hist-author");
    if (author.endsWith(storedAiSuffix.trimStart())) {
      span.classList.add("hist-author-ai");
      span.append(el("span", "hist-author-name", () => displayAiName(author)), el("span", "hist-ki-badge", () => t("ai")));
    } else {
      span.textContent = author;
    }
    return span;
  }

  function renderLabelChip(rev: string, label: string, editable: boolean): HTMLElement {
    const chip = el("span", "hist-chip");
    chip.dataset.label = label;
    chip.append(el("span", "hist-chip-text", label));

    const removeBtn = el("button", "hist-chip-remove", "×");
    removeBtn.type = "button";
    bindLabel(removeBtn, () => { removeBtn.title = t("removeLabel"); });
    bindLabel(removeBtn, () => { removeBtn.setAttribute("aria-label", t("removeLabel")); });
    removeBtn.disabled = !editable;
    removeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void handleUnlabel(rev, label);
    });
    chip.append(removeBtn);
    return chip;
  }

  function openRenameForm(row: HTMLElement, v: Version) {
    if (!canEdit()) return;
    if (renamingRev === v.rev && row.querySelector(".hist-label-form")) {
      row.querySelector<HTMLInputElement>(".hist-label-input")?.focus();
      return;
    }
    for (const existing of listEl.querySelectorAll(".hist-label-form")) existing.remove();
    renamingRev = v.rev;
    const form = renderRenameForm(v, row);
    const filesEl = row.querySelector(".hist-ver-files");
    if (filesEl) row.insertBefore(form, filesEl);
    else row.append(form);
  }

  function renderRenameForm(v: Version, row: HTMLElement): HTMLFormElement {
    const form = el("form", "hist-label-form");
    const input = el("input", "hist-label-input");
    input.type = "text";
    bindLabel(input, () => { input.placeholder = t("versionNamePlaceholder"); });
    bindLabel(input, () => { input.setAttribute("aria-label", t("versionName")); });

    const okBtn = button("hist-btn-small", "OK");
    okBtn.type = "submit";
    const cancelBtn = button("hist-btn-small hist-label-cancel", "✕", () => t("cancel"));

    const closeForm = () => {
      renamingRev = null;
      form.remove();
    };

    form.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeForm();
      }
    });
    cancelBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeForm();
    });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const name = input.value.trim();
      if (!name) {
        closeForm();
        return;
      }
      void handleAddLabel(v, name, okBtn, input);
    });

    form.append(input, okBtn, cancelBtn);
    if (row.isConnected) input.focus();
    else queueMicrotask(() => input.focus());
    return form;
  }

  function renderVersionRow(v: Version, editable: boolean): HTMLElement {
    const row = el("div", "hist-version");
    row.setAttribute("role", "option");
    row.dataset.rev = v.rev;
    const selected = isVersionSelected(v.rev);
    if (selected) row.classList.add("selected");
    row.setAttribute("aria-selected", String(selected));

    const top = el("div", "hist-ver-top");
    top.append(el("span", "hist-time", formatTime(v.time)));

    const authorsEl = el("span", "hist-authors");
    for (const author of v.authors) authorsEl.append(renderAuthorBadge(author));
    top.append(authorsEl);

    const renameBtn = button("hist-btn-small hist-rename-btn", () => t("rename"));
    renameBtn.disabled = !editable;
    renameBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openRenameForm(row, v);
    });
    top.append(renameBtn);
    row.append(top);

    if (v.message) row.append(el("div", "hist-ver-msg", v.message));

    if (v.labels.length > 0) {
      const labelsEl = el("div", "hist-labels");
      for (const lbl of v.labels) labelsEl.append(renderLabelChip(v.rev, lbl, editable));
      row.append(labelsEl);
    }

    if (renamingRev === v.rev) row.append(renderRenameForm(v, row));

    if (v.files.length > 0) {
      const filesEl = el("div", "hist-ver-files");
      for (const f of v.files) {
        const fileRow = el("div", "hist-ver-file");
        fileRow.dataset.status = f.status;
        fileRow.append(el("span", "hist-ver-file-path", formatFilePath(f.path, f.oldPath, f.status)));
        const stat = el("span", "hist-ver-file-stat");
        if (f.binary) {
          stat.classList.add("hist-stat-bin");
          bindLabel(stat, () => { stat.textContent = t("binary"); });
        } else {
          const addSpan = el("span", "hist-stat-add", `+${f.additions}`);
          const delSpan = el("span", "hist-stat-del", `−${f.deletions}`);
          stat.append(addSpan, " ", delSpan);
        }
        fileRow.append(stat);
        filesEl.append(fileRow);
      }
      row.append(filesEl);
    }

    row.addEventListener("click", (e) => {
      void selectVersion(v.rev, e.shiftKey);
    });
    return row;
  }

  function renderList() {
    const editable = canEdit();
    syncToolbarControls();

    const filtered = onlyNamed ? versions.filter((v) => v.labels.length > 0) : versions;
    if (filtered.length === 0) {
      const msg = () => t(versions.length === 0 ? "noVersions" : "noNamedVersions");
      listEl.replaceChildren(el("div", "hist-empty", msg));
    } else {
      const now = new Date();
      const groups = groupByDay(filtered, now);
      const today = dayKey(now);
      const yesterday = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
      const sections: HTMLElement[] = [];
      for (const group of groups) {
        const section = el("section", "hist-day");
        section.append(el("h3", "hist-day-title", () => formatDayLabel(new Date(group.versions[0].time), today, yesterday)));
        for (const v of group.versions) section.append(renderVersionRow(v, editable));
        sections.push(section);
      }
      listEl.replaceChildren(...sections);
    }

    listFooter.hidden = !hasMore;
    loadMoreBtn.disabled = loadingMore;
  }

  function updateRowSelectionClasses() {
    for (const row of listEl.querySelectorAll<HTMLElement>(".hist-version")) {
      const rev = row.dataset.rev ?? "";
      const selected = isVersionSelected(rev);
      row.classList.toggle("selected", selected);
      row.setAttribute("aria-selected", String(selected));
    }
    syncToolbarControls();
  }

  function renderDiffPane(diffs: FileDiff[], restoreTargetRev: string) {
    clearDiffViews();

    if (diffs.length === 0) {
      diffContent.replaceChildren(el("div", "hist-empty", () => t("noChanges")));
      return;
    }

    const editable = canEdit();
    const cards: HTMLElement[] = [];

    for (const d of diffs) {
      const card = el("section", "hist-file");
      card.dataset.path = d.path;
      card.dataset.status = d.status;

      const fileHeader = el("header", "hist-file-header");
      fileHeader.append(
        el("span", "hist-file-path", formatFilePath(d.path, d.oldPath, d.status)),
        el("span", "hist-file-status", () => t(d.status)),
        el("span", "hist-spacer"),
      );

      const restoreBtn = button("hist-btn-small hist-restore-btn", () => t("restore"));
      restoreBtn.disabled = !editable;
      restoreBtn.addEventListener("click", () => {
        void handleRestore(restoreTargetRev, d.path);
      });
      fileHeader.append(restoreBtn);
      card.append(fileHeader);

      if (d.binary) {
        card.append(el("div", "hist-binary", () => t("binaryChanged")));
      } else {
        const diffHost = el("div", "hist-diff");
        card.append(diffHost);
        const extensions: Extension[] = [
          lineNumbers(),
          syntaxHighlighting(defaultHighlightStyle),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          unifiedMergeView({
            original: d.oldText ?? "",
            mergeControls: false,
            collapseUnchanged: { margin: 3 },
          }),
        ];
        if (d.path.endsWith(".typ")) extensions.push(typst_lezer());

        const view = new EditorView({
          parent: diffHost,
          doc: d.newText ?? "",
          extensions,
        });
        diffViews.push(view);
      }

      cards.push(card);
    }

    diffContent.replaceChildren(...cards);
  }

  function clearDiffPane(placeholder = () => t("selectHint")) {
    clearDiffViews();
    readDiffSummary = () => t("selectVersion");
    relabelTree(diffSummary);
    diffContent.replaceChildren(el("div", "hist-empty", placeholder));
  }

  async function initialVersionDiff(v: Version): Promise<FileDiff[]> {
    const decoder = new TextDecoder();
    const out: FileDiff[] = [];
    for (const f of v.files) {
      if (f.binary) {
        out.push({ path: f.path, status: f.status, oldPath: f.oldPath, oldText: null, newText: null, binary: true });
        continue;
      }
      const bytes = f.status === "deleted" ? null : await api.fileAt(v.rev, f.path);
      const text = bytes ? decoder.decode(bytes) : "";
      out.push({
        path: f.path,
        status: f.status,
        oldPath: f.oldPath,
        oldText: null,
        newText: f.status === "deleted" ? null : text,
        binary: false,
      });
    }
    return out;
  }

  async function selectVersion(rev: string, shiftKey: boolean) {
    const idx = versions.findIndex((v) => v.rev === rev);
    if (idx === -1) return;

    const isRange = shiftKey && anchorRev !== null && anchorRev !== rev;
    let fromRev: string | null = null;
    let toRev: string | undefined;
    let summary = () => "";

    if (isRange) {
      const anchorIdx = versions.findIndex((v) => v.rev === anchorRev);
      if (anchorIdx === -1) {
        anchorRev = rev;
        compareRev = null;
        targetRev = rev;
      } else {
        const [older, newer] =
          anchorIdx > idx ? [versions[anchorIdx], versions[idx]] : [versions[idx], versions[anchorIdx]];
        compareRev = rev;
        compareCurrent = false;
        targetRev = newer.rev;
        fromRev = older.rev;
        toRev = newer.rev;
        summary = () => t("compare", { from: formatVersionLabel(older), to: formatVersionLabel(newer) });
      }
    }

    if (!fromRev) {
      anchorRev = rev;
      compareRev = null;
      compareCurrent = false;
      targetRev = rev;
      const clicked = versions[idx];
      const prev = versions[idx + 1];
      summary = () => t("changesIn", { version: formatVersionLabel(clicked) });
      if (prev) {
        fromRev = prev.rev;
        toRev = clicked.rev;
      }
    }

    updateRowSelectionClasses();
    const isCurrent = diffLatest.begin();
    clearDiffViews();
    readDiffSummary = summary;
    relabelTree(diffSummary);
    diffContent.replaceChildren(el("div", "hist-empty", () => t("loading")));

    try {
      const diffs = fromRev
        ? await api.diff(fromRev, toRev)
        : await initialVersionDiff(versions[idx]);
      if (!isCurrent()) return;
      renderDiffPane(diffs, targetRev ?? rev);
    } catch (err) {
      if (!isCurrent()) return;
      clearDiffPane(() => t("loadFailed"));
      reportError(err);
    }
  }

  async function compareWithCurrent() {
    const rev = targetRev ?? anchorRev;
    if (!rev) return;

    anchorRev = rev;
    compareRev = null;
    targetRev = rev;
    compareCurrent = true;
    updateRowSelectionClasses();

    const v = versions.find((item) => item.rev === rev);
    const summary = v
      ? () => t("compare", { from: formatVersionLabel(v), to: t("current") })
      : () => t("comparingCurrent");

    const isCurrent = diffLatest.begin();
    clearDiffViews();
    readDiffSummary = summary;
    relabelTree(diffSummary);
    diffContent.replaceChildren(el("div", "hist-empty", () => t("loading")));

    try {
      const diffs = await api.diff(rev);
      if (!isCurrent()) return;
      renderDiffPane(diffs, rev);
    } catch (err) {
      if (!isCurrent()) return;
      clearDiffPane(() => t("loadFailed"));
      reportError(err);
    }
  }

  async function handleSnapshot() {
    if (!canEdit() || snapshotting) return;
    snapshotting = true;
    syncToolbarControls();
    try {
      const created = await api.snapshot(msgInput.value.trim());
      msgInput.value = "";
      if (created === null) bus.emit("status", { text: t("noChanges"), kind: "info" });
      await handle.refresh();
    } catch (err) {
      reportError(err);
    } finally {
      snapshotting = false;
      syncToolbarControls();
    }
  }

  async function handleAddLabel(v: Version, name: string, okBtn: HTMLButtonElement, input: HTMLInputElement) {
    if (!canEdit()) return;
    okBtn.disabled = true;
    input.disabled = true;
    try {
      await api.label(v.rev, name);
      if (!v.labels.includes(name)) v.labels.push(name);
      renamingRev = null;
      renderList();
    } catch (err) {
      okBtn.disabled = false;
      input.disabled = false;
      reportError(err);
    }
  }

  async function handleUnlabel(rev: string, name: string) {
    if (!canEdit()) return;
    try {
      await api.unlabel(rev, name);
      const v = versions.find((item) => item.rev === rev);
      if (v) v.labels = v.labels.filter((l) => l !== name);
      renderList();
    } catch (err) {
      reportError(err);
    }
  }

  async function handleRestore(rev: string, path: string) {
    if (!canEdit()) return;
    const confirmed = window.confirm(
      t("confirmRestore", { path }),
    );
    if (!confirmed) return;

    try {
      await api.restore(rev, path);
      bus.emit("status", { text: t("restored", { path }), kind: "info" });
      await handle.refresh();
    } catch (err) {
      reportError(err);
    }
  }

  async function loadMore() {
    if (loadingMore || versions.length === 0) return;
    const lastRev = versions[versions.length - 1].rev;
    loadingMore = true;
    loadMoreBtn.disabled = true;
    const isCurrent = listLatest.begin();
    try {
      const batch = await api.list(PAGE_SIZE, lastRev);
      if (!isCurrent()) return;
      const seen = new Set(versions.map((v) => v.rev));
      for (const v of batch) {
        if (!seen.has(v.rev)) {
          seen.add(v.rev);
          versions.push(v);
        }
      }
      hasMore = batch.length >= PAGE_SIZE;
      renderList();
    } catch (err) {
      if (!isCurrent()) return;
      reportError(err);
    } finally {
      loadingMore = false;
      if (isCurrent()) loadMoreBtn.disabled = false;
    }
  }

  // ---- Events ----------------------------------------------------------
  const opts = { signal: ac.signal };

  closeBtn.addEventListener("click", () => handle.hide(), opts);
  snapshotBtn.addEventListener("click", () => void handleSnapshot(), opts);
  msgInput.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void handleSnapshot();
      }
    },
    opts,
  );
  filterCheckbox.addEventListener(
    "change",
    () => {
      onlyNamed = filterCheckbox.checked;
      renderList();
    },
    opts,
  );
  loadMoreBtn.addEventListener("click", () => void loadMore(), opts);
  compareCurrentBtn.addEventListener("click", () => void compareWithCurrent(), opts);

  container.addEventListener(
    "keydown",
    (e) => {
      if (container.hidden) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        handle.hide();
      }
    },
    opts,
  );

  // ---- Handle ----------------------------------------------------------
  const handle: HistoryPanelHandle = {
    async show() {
      container.hidden = false;
      syncToolbarControls();
      if (!container.contains(document.activeElement)) container.focus({ preventScroll: true });
      await handle.refresh();
    },
    hide() {
      listLatest.invalidate();
      diffLatest.invalidate();
      anchorRev = null;
      compareRev = null;
      targetRev = null;
      compareCurrent = false;
      clearDiffPane();
      renamingRev = null;
      const hadFocus = container.contains(document.activeElement);
      container.hidden = true;
      if (hadFocus) (document.activeElement as HTMLElement | null)?.blur();
    },
    async toggle() {
      if (handle.visible) handle.hide();
      else await handle.show();
    },
    get visible() {
      return !container.hidden;
    },
    async refresh() {
      const isCurrent = listLatest.begin();
      syncToolbarControls();
      try {
        const batch = await api.list(PAGE_SIZE);
        if (!isCurrent()) return;
        versions = batch;
        hasMore = batch.length >= PAGE_SIZE;

        if (renamingRev && !versions.some((v) => v.rev === renamingRev)) renamingRev = null;
        if (anchorRev && !versions.some((v) => v.rev === anchorRev)) {
          anchorRev = null;
          compareRev = null;
          targetRev = null;
          compareCurrent = false;
          clearDiffPane();
        } else if (compareRev && !versions.some((v) => v.rev === compareRev)) {
          compareRev = null;
        }

        renderList();
        if (compareCurrent && anchorRev) {
          await compareWithCurrent();
        }
      } catch (err) {
        if (!isCurrent()) return;
        reportError(err);
      }
    },
    relabel() {
      relabelTree(container);
    },
    destroy() {
      handle.hide();
      ac.abort();
      container.replaceChildren();
    },
  };

  syncToolbarControls();
  return handle;
}
