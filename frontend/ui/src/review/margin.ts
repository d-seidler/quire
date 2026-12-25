// CONTRACT (fixed): review margin beside the editor, Overleaf-like. Replaces the review panel
// (`createReviewPanel`) and the hover tooltips of `reviewExtension`.
// Wave 1 ("review-margin"): cards of the active file aligned with their text, focus sync,
// accept/reject, threads with replies and resolve, the comment button at the selection.
// Wave 2 ("review-threads"): @mentions, archive of resolved comments, "Übersicht" tab over all
// files, editing/deleting own messages, the track-changes control.
//
// Data: `ReviewStore` (./index.ts) over the file's Y.Doc, schema in ../collab/types.ts.

import "./margin.css";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import type { CollabUser, CommentItem, MentionCandidate, Reply } from "../collab/types";
import type { Placed, ReviewStore } from "./index";
import { groupCards, layoutCards, type ReviewCard } from "./cards";
import { marginConnections, marginPresentation, presentMargin } from "./connection";
import { icon } from "../icons";
import { relativeTime, t } from "./i18n";
import { relabelTree } from "../workspace/relabel";
import { attachMentions, renderMentions } from "./mentions";
import { createReviewOverview, type ReviewOverviewSource } from "./overview";
import { createTrackChangesControl, type TrackChangesControlOptions } from "./track";

export { layoutCards } from "./cards";

/** What the margin needs from the editor (a subset of `EditorHandle`). */
export interface MarginEditor {
  activePath(): string | null;
  activeView(): EditorView | null;
  reviewStore(path?: string): ReviewStore | null;
  onActiveChange(cb: () => void): () => void;
}

export interface ReviewMarginOptions {
  editor: MarginEditor;
  me: () => CollabUser;
  /** Accept/reject suggestions, resolve any thread (edit/owner). */
  canResolve: () => boolean;
  /** Write comments and replies (review and above). */
  canComment: () => boolean;
  /** People for @mentions (wave 2). */
  mentionCandidates: () => MentionCandidate[];
  overview?: ReviewOverviewSource;
  trackChanges?: TrackChangesControlOptions;
}

export interface ReviewMarginHandle {
  /** Re-reads store and geometry (after the container became visible or was resized). */
  refresh(): void;
  /** Scrolls the editor to an item, selects its text and focuses its card. */
  focusItem(id: string): void;
  /** Number of open items of the active file (for a badge). */
  openCount(): number;
  onCountChange(cb: (count: number) => void): () => void;
  /** Re-reads all texts (after a language change). */
  relabel(): void;
  destroy(): void;
}

const COMPOSER = "composer";
const COLLAPSED_HEIGHT = 96;
const OVERSCAN = 400;

export function createReviewMargin(container: HTMLElement, options: ReviewMarginOptions): ReviewMarginHandle {
  const { editor, canComment, canResolve, me, mentionCandidates } = options;
  const doc = container.ownerDocument;
  const win = doc.defaultView!;
  function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }
  function button(label: string, action: () => void) {
    const node = element("button", "", label);
    node.type = "button";
    node.addEventListener("click", action);
    return node;
  }

  const root = element("section", "review-margin");
  root.style.setProperty("--review-card-height", `${COLLAPSED_HEIGHT}px`);
  const header = element("div", "review-margin-header");
  const tabs = element("div", "review-margin-tabs");
  const fileTab = button("", () => showOverview(false));
  const overviewTab = button("", () => showOverview(true));
  tabs.append(fileTab, overviewTab);
  if (options.overview) header.append(tabs);
  const fileControls = element("div", "review-margin-file-controls");
  const counts = element("span", "review-margin-counts");
  const acceptAll = button("", () => bulk(true));
  const rejectAll = button("", () => bulk(false));
  const aiFilter = button("", () => {
    onlyAI = !onlyAI;
    refresh();
  });
  const archive = element("details", "review-margin-archive");
  const archiveToggle = element("summary");
  const archiveList = element("div", "review-margin-archive-list");
  archive.append(archiveToggle, archiveList);
  archive.addEventListener("toggle", () => { if (archive.open) renderArchive(); });
  archive.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !archive.open) return;
    archive.open = false;
    archiveToggle.focus();
  });
  const status = element("div", "review-margin-status");
  status.append(counts, aiFilter, archive);
  const bulkRow = element("div", "review-margin-bulk");
  bulkRow.append(acceptAll, rejectAll);
  fileControls.append(status, bulkRow);
  header.append(fileControls);
  const track = options.trackChanges && createTrackChangesControl(header, options.trackChanges);
  const viewport = element("div", "review-margin-viewport");
  const layer = element("div", "review-margin-layer");
  const emptyNote = element("div", "review-margin-empty");
  const emptyText = element("p");
  const emptyHint = element("p", "review-margin-empty-hint");
  emptyNote.append(emptyText, emptyHint);
  viewport.append(layer, emptyNote);
  const overviewHost = element("div", "review-overview-host");
  overviewHost.hidden = true;
  root.append(header, viewport, overviewHost);
  container.append(root);

  let view: EditorView | null = null;
  let store: ReviewStore | null = null;
  let path: string | null = null;
  let unsubscribeStore: (() => void) | undefined;
  let frame: number | null = null;
  let destroyed = false;
  let dirty = true;
  let onlyAI = false;
  let overview: ReturnType<typeof createReviewOverview> | undefined;
  let focusedItem: string | null = null;
  let editing: string | null = null;
  let focusInput: string | null = null;
  let archiveFocus: string | null = null;
  let composer: { from: number; to: number } | null = null;
  let focusComposer = false;
  let cards: ReviewCard[] = [];
  const byItem = new Map<string, ReviewCard>();
  let count = 0;
  const countListeners = new Set<(count: number) => void>();
  const nodes = new Map<string, HTMLElement>();
  const drafts = new Map<string, string>();
  const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
  observer?.observe(root);
  observer?.observe(viewport);
  win.addEventListener("resize", schedule);
  doc.addEventListener("pointerdown", dismissArchive);

  function dismissArchive(event: PointerEvent) {
    if (archive.open && !archive.contains(event.target as Node)) archive.open = false;
  }

  function showOverview(show: boolean) {
    if (show === !overviewHost.hidden) return;
    overviewHost.hidden = !show;
    fileControls.hidden = viewport.hidden = show;
    fileTab.setAttribute("aria-pressed", String(!show));
    overviewTab.setAttribute("aria-pressed", String(show));
    if (show && options.overview) {
      archive.open = false;
      if (overview) void overview.reload();
      else overview = createReviewOverview(overviewHost, { source: options.overview });
    } else {
      schedule();
    }
  }

  function schedule() {
    if (destroyed || frame !== null) return;
    frame = win.requestAnimationFrame(() => {
      frame = null;
      render();
    });
  }

  function scroll() {
    layer.style.transform = `translateY(${-(view?.scrollDOM.scrollTop ?? 0)}px)`;
    schedule();
  }

  function changed() {
    dirty = true;
    schedule();
  }

  function bulk(accept: boolean) {
    const target = store;
    if (!target || !canResolve() || !win.confirm(t(accept ? "confirmAccept" : "confirmReject"))) return;
    const filter = onlyAI ? { authorKind: "ai" as const } : undefined;
    if (accept) target.acceptAll(filter);
    else target.rejectAll(filter);
    refresh();
  }

  function focusAt(items: Placed[], head: number) {
    const hit = (placed: Placed) => {
      if (placed.item.kind === "comment" && placed.item.resolved) return false;
      if (onlyAI && placed.item.author.kind !== "ai") return false;
      return placed.from === placed.to ? head === placed.from : head >= placed.from && head < placed.to;
    };
    const match = items.find((placed) => placed.item.id === focusedItem && hit(placed)) ?? items.find(hit);
    const id = match?.item.id ?? null;
    if (focusedItem !== id) {
      focusedItem = id;
      schedule();
    }
  }

  function update(update: ViewUpdate, items: Placed[], itemsChanged: boolean) {
    if (composer && update.docChanged) {
      const from = update.changes.mapPos(composer.from, 1);
      composer = { from, to: Math.max(from, update.changes.mapPos(composer.to, -1)) };
    }
    if (update.selectionSet || update.docChanged || itemsChanged) focusAt(items, update.state.selection.main.head);
    if (update.geometryChanged || update.viewportChanged || update.docChanged) schedule();
  }

  function startComment(range: { from: number; to: number }) {
    if (!canComment() || !store || !view) return;
    showOverview(false);
    composer = range;
    focusComposer = true;
    render();
  }

  function closeComposer() {
    composer = null;
    drafts.delete(COMPOSER);
    view?.focus();
    render();
  }

  function metadata(author: CollabUser, time: number, edited?: number) {
    const row = element("div", "review-margin-meta");
    const dot = element("span", "review-margin-dot");
    dot.style.backgroundColor = author.color;
    row.append(dot, element("strong", "review-margin-author", author.name));
    if (author.kind === "ai") row.append(element("span", "rv-badge-ai", t("ai")));
    row.append(element("span", "review-margin-time", relativeTime(time) + (edited === undefined ? "" : " " + t("edited"))));
    return row;
  }

  function input(id: string, placeholder: string, submit: (value: string) => void, cancel?: () => void) {
    const field = element("div", "review-margin-input");
    const area = element("textarea");
    area.dataset.draft = id;
    area.rows = 2;
    area.value = drafts.get(id) ?? "";
    area.placeholder = placeholder;
    area.setAttribute("aria-label", placeholder);
    const saveDraft = () => drafts.set(id, area.value);
    area.addEventListener("input", saveDraft);
    field.append(area, attachMentions(area, mentionCandidates, saveDraft));
    area.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        submit(area.value.trim());
      } else if (event.key === "Escape" && cancel) {
        event.preventDefault();
        cancel();
      }
    });
    return { field, submit: () => submit(area.value.trim()) };
  }

  function composerCard() {
    const node = element("article", "review-margin-card review-margin-composer");
    node.style.setProperty("--card-color", me().color);
    const { field, submit } = input(COMPOSER, t("commentPlaceholder"), (text) => {
      if (!text || !composer || !store || !canComment()) return;
      store.addComment(composer.from, composer.to, text, me(), mentionCandidates());
      closeComposer();
    }, closeComposer);
    const actions = element("div", "review-margin-actions");
    actions.append(button(t("comment"), submit), button(t("cancel"), closeComposer));
    node.append(field, actions);
    return node;
  }

  function excerpt(text: string) {
    return text.length > 120 ? text.slice(0, 119) + "…" : text;
  }

  function messageText(message: CommentItem | Reply, tag: "div" | "span" = "div") {
    const body = element(tag, "review-margin-text");
    renderMentions(body, message.text, message.mentions, mentionCandidates(), me().id);
    return body;
  }

  function deleteThread(target: ReviewStore, id: string, archived = false) {
    const item = target.get(id)?.item;
    if (item?.kind !== "comment" || (!canResolve() && (archived || item.author.id !== me().id))) return;
    if (!win.confirm(t("confirmDelete"))) return;
    target.remove(id);
    drafts.delete(id);
    refresh();
  }

  function appendMessage(node: HTMLElement, message: CommentItem | Reply, thread: string, target: ReviewStore) {
    const { id, author, time, edited } = message;
    const own = author.id === me().id;
    const meta = metadata(author, time, edited);
    node.append(meta);
    if (own && editing === id) {
      const key = "edit:" + id;
      const finish = () => {
        editing = null;
        drafts.delete(key);
        refresh();
      };
      const { field, submit } = input(key, t("edit"), (text) => {
        if (!text || me().id !== author.id) return;
        target.editText(id, text, mentionCandidates());
        finish();
      }, finish);
      const actions = element("div", "review-margin-actions");
      actions.append(button(t("save"), submit), button(t("cancel"), finish));
      node.append(field, actions);
      return;
    }
    if (own || (id === thread && canResolve())) {
      const menu = element("details", "review-margin-message-menu");
      const summary = element("summary", "", "⋯");
      summary.setAttribute("aria-label", t("messageActions"));
      summary.addEventListener("click", () => {
        if (focusedItem !== thread) focusItem(thread);
      });
      menu.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || !menu.open) return;
        menu.open = false;
        summary.focus();
      });
      const actions = element("div", "review-margin-message-actions");
      if (own) {
        actions.append(button(t("edit"), () => {
          if (me().id !== author.id) return;
          if (editing) drafts.delete("edit:" + editing);
          editing = id;
          focusInput = "edit:" + id;
          const current = id === thread ? target.get(id)?.item : target.replies(thread).find((reply) => reply.id === id);
          drafts.set(focusInput, current && "text" in current ? current.text : message.text);
          refresh();
        }));
      }
      actions.append(button(t("delete"), () => {
        if (id === thread) deleteThread(target, id);
        else if (me().id === author.id) {
          target.remove(id);
          refresh();
        }
      }));
      menu.append(summary, actions);
      meta.append(menu);
    }
    node.append(messageText(message));
  }

  function resolvedComments(target: ReviewStore) {
    return target.items({ kinds: ["comment"], resolved: true }).flatMap(({ item }) =>
      item.kind === "comment" && item.resolved ? [item] : [],
    ).sort((a, b) => (b.resolvedAt ?? b.time) - (a.resolvedAt ?? a.time));
  }

  function renderArchive() {
    const target = store;
    const items = target ? resolvedComments(target) : [];
    archive.hidden = !items.length && !archive.open;
    archiveToggle.replaceChildren(icon("check", 13), String(items.length));
    archiveToggle.title = t("archive");
    archiveToggle.setAttribute("aria-label", t("archive") + " · " + items.length);
    if (!archive.open) return;
    const focusedEntry = archiveList.contains(doc.activeElement)
      ? doc.activeElement?.closest<HTMLElement>(".review-archive-entry")?.dataset.id
      : undefined;
    const expanded = new Set([...archiveList.querySelectorAll<HTMLDetailsElement>("details[open]")].map((row) => row.dataset.id));
    archiveList.replaceChildren();
    if (!target || !items.length) archiveList.append(element("p", "", t("empty")));
    if (!target) return;
    for (const item of items) {
      const entry = element("details", "review-archive-entry");
      entry.dataset.id = item.id;
      entry.open = expanded.has(item.id) || archiveFocus === item.id;
      const summary = element("summary");
      const replies = target.replies(item.id);
      const resolution = item.resolvedBy ? t("resolvedBy", { name: item.resolvedBy.name }) : t("resolvedFilter");
      summary.append(
        element("strong", "", item.author.name + " · " + t("replies", { count: replies.length })),
        element("span", "review-margin-time", resolution + (item.resolvedAt === undefined ? "" : " · " + relativeTime(item.resolvedAt))),
      );
      if (item.quote) summary.append(element("q", "", item.quote));
      summary.append(messageText(item, "span"));
      entry.append(summary);
      for (const reply of replies) {
        const row = element("div", "review-margin-reply");
        row.append(metadata(reply.author, reply.time, reply.edited), messageText(reply));
        entry.append(row);
      }
      const actions = element("div", "review-margin-actions");
      if (canResolve() || item.author.id === me().id) {
        actions.append(button(t("reopen"), () => {
          if (!canResolve() && item.author.id !== me().id) return;
          target.setResolved(item.id, false);
          archive.open = false;
          if (onlyAI && item.author.kind !== "ai") onlyAI = false;
          refresh();
          focusItem(item.id);
        }));
      }
      if (canResolve()) actions.append(button(t("delete"), () => deleteThread(target, item.id, true)));
      entry.append(actions);
      archiveList.append(entry);
      if (archiveFocus === item.id || focusedEntry === item.id) {
        summary.focus();
        if (archiveFocus === item.id) summary.scrollIntoView?.({ block: "nearest" });
      }
    }
    archiveFocus = null;
  }

  function itemCard(card: ReviewCard, target: ReviewStore) {
    const { id, primary: { item, from, to }, deletion } = card;
    const node = element("article", "review-margin-card");
    node.dataset.reviewId = id;
    node.tabIndex = 0;
    node.style.setProperty("--card-color", item.author.color);
    node.addEventListener("click", (event) => {
      if (!(event.target as Element).closest("button, textarea, summary")) focusItem(id);
    });
    node.addEventListener("keydown", (event) => {
      if (event.target === node && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        focusItem(id);
      }
    });
    const body = element("div", "review-margin-text");
    const actions = element("div", "review-margin-actions");
    if (item.kind === "comment") {
      appendMessage(node, item, id, target);
      const details = element("div", "review-margin-details");
      for (const reply of target.replies(id)) {
        const message = element("div", "review-margin-reply");
        appendMessage(message, reply, id, target);
        details.append(message);
      }
      if (canComment()) {
        const { field, submit } = input(id, t("reply"), (text) => {
          if (!text || !canComment()) return;
          drafts.delete(id);
          target.reply(id, text, me(), mentionCandidates());
          refresh();
        });
        details.append(field, button(t("reply"), submit));
      }
      node.append(details);
      if (canResolve() || item.author.id === me().id) {
        actions.append(button(t("resolve"), () => {
          if (!canResolve() && item.author.id !== me().id) return;
          target.setResolved(id, true, me());
          refresh();
        }));
      }
    } else {
      node.append(metadata(item.author, item.time), body);
      if (item.kind === "delete") {
        body.append(t("deleted") + " ", element("s", "", excerpt(item.text)));
      } else {
        body.append(t(deletion ? "replaced" : "inserted") + " ");
        if (deletion) body.append(element("s", "", excerpt(deletion.item.text)), " → ");
        body.append(element("span", "", excerpt(target.ytext.toString().slice(from, to))));
      }
      for (const accept of [true, false]) {
        const label = t(accept ? "accept" : "reject");
        const control = button(accept ? "✓" : "✗", () => {
          if (!canResolve()) return;
          // Reject the insertion first so the deletion still points at the replacement start.
          target.doc.transact(() => {
            const apply = accept ? target.accept : target.reject;
            apply(id);
            if (deletion) apply(deletion.item.id);
          }, target.localOrigin);
          refresh();
        });
        control.classList.add(accept ? "review-accept" : "review-reject");
        control.disabled = !canResolve();
        control.setAttribute("aria-label", label);
        control.title = control.disabled ? t("noResolve") : label;
        const wrapper = element("span");
        wrapper.title = control.title;
        wrapper.append(control);
        actions.append(wrapper);
      }
    }
    if (actions.childElementCount) node.append(actions);
    return node;
  }

  function unmount(id: string, node: HTMLElement) {
    observer?.unobserve(node);
    node.remove();
    nodes.delete(id);
  }

  function render() {
    if (destroyed) return;
    const active = doc.activeElement;
    const activeEntry = [...nodes].find(([, node]) => node.contains(active));
    const activeInput = active?.tagName === "TEXTAREA" ? active as HTMLTextAreaElement : null;
    const inputSelection = activeInput ? [activeInput.selectionStart, activeInput.selectionEnd] as const : null;
    if (dirty) {
      dirty = false;
      for (const [id, node] of nodes) unmount(id, node);
      const items = view && store ? store.items() : [];
      const grouped = groupCards(items);
      const nextCount = items.filter(({ item }) => item.kind !== "comment" || !item.resolved).length;
      cards = onlyAI ? grouped.filter(({ primary }) => primary.item.author.kind === "ai") : grouped;
      byItem.clear();
      for (const card of cards) {
        byItem.set(card.id, card);
        if (card.deletion) byItem.set(card.deletion.item.id, card);
      }
      const comments = cards.filter(({ primary }) => primary.item.kind === "comment").length;
      const suggestions = cards.length - comments;
      counts.textContent = t("suggestions", { count: suggestions }) + " · " + t("comments", { count: comments });
      acceptAll.textContent = t("acceptAll");
      rejectAll.textContent = t("rejectAll");
      acceptAll.hidden = rejectAll.hidden = !canResolve();
      acceptAll.disabled = rejectAll.disabled = suggestions === 0;
      // Controls appear with what they act on.
      bulkRow.hidden = suggestions === 0;
      aiFilter.hidden = !onlyAI && !items.some(({ item }) => item.author.kind === "ai");
      emptyNote.hidden = cards.length > 0 || !store;
      emptyText.textContent = t("emptyFile");
      emptyHint.textContent = t("emptyHint");
      emptyHint.hidden = !canComment();
      aiFilter.textContent = t("aiOnly");
      aiFilter.setAttribute("aria-pressed", String(onlyAI));
      fileTab.textContent = t("file");
      overviewTab.textContent = t("overview");
      fileTab.setAttribute("aria-pressed", String(overviewHost.hidden));
      overviewTab.setAttribute("aria-pressed", String(!overviewHost.hidden));
      renderArchive();
      if (nextCount !== count) {
        count = nextCount;
        for (const listener of [...countListeners]) listener(count);
      }
    }
    if (!view || !store) return;
    const activeView = view;
    const target = store;
    const focused = viewport.hidden || !focusedItem ? undefined : byItem.get(focusedItem);
    const focusedIds = focused ? [focused.id, ...(focused.deletion ? [focused.deletion.item.id] : [])] : [];
    present(focusedIds);
    if (viewport.hidden) return;

    // CodeMirror's line top is relative to documentTop, which includes top
    // padding. Convert the screen origin into unscrolled scrollDOM coordinates,
    // then offset to the margin viewport (which starts below its header).
    const scroller = activeView.scrollDOM;
    const scrollTop = scroller.scrollTop;
    const scrollRect = scroller.getBoundingClientRect();
    const marginRect = viewport.getBoundingClientRect();
    const documentOffset = activeView.documentTop - scrollRect.top + scrollTop;
    const length = activeView.state.doc.length;
    const topAt = (pos: number) => documentOffset + activeView.lineBlockAt(
      Math.min(length, Math.max(0, pos)),
    ).top;
    layer.style.top = `${scrollRect.top - marginRect.top}px`;
    layer.style.transform = `translateY(${-scrollTop}px)`;

    const expanded = new Set<string>();
    if (focused) expanded.add(focused.id);
    if (composer) {
      expanded.add(COMPOSER);
      emptyNote.hidden = true;
    } else emptyNote.hidden = cards.length > 0;
    function mount(id: string, create: () => HTMLElement) {
      let node = nodes.get(id);
      if (!node) {
        node = create();
        nodes.set(id, node);
        layer.append(node);
        observer?.observe(node);
      }
      node.classList.toggle("is-expanded", expanded.has(id));
      node.classList.toggle("is-focused", id === focused?.id);
      return node;
    }
    const entries = cards.map((card) => ({
      id: card.id, top: topAt(card.primary.from), height: COLLAPSED_HEIGHT,
    }));
    if (focused) {
      const entry = entries.find(({ id }) => id === focused.id)!;
      entry.height = mount(focused.id, () => itemCard(focused, target)).offsetHeight || COLLAPSED_HEIGHT;
    }
    if (composer) {
      const node = mount(COMPOSER, composerCard);
      entries.push({ id: COMPOSER, top: topAt(composer.from), height: node.offsetHeight || COLLAPSED_HEIGHT });
    }
    const positions = layoutCards(entries, composer ? COMPOSER : focused?.id ?? null);
    const visible = new Set<string>();
    const virtual = cards.length > 200 && marginRect.height > 0;
    const visibleFrom = scrollTop + marginRect.top - scrollRect.top - OVERSCAN;
    const visibleTo = visibleFrom + marginRect.height + 2 * OVERSCAN;
    for (const [index, entry] of entries.entries()) {
      const top = positions.get(entry.id)!;
      if (virtual && !expanded.has(entry.id) && (top + entry.height < visibleFrom || top > visibleTo)) continue;
      const node = mount(entry.id, () => index < cards.length ? itemCard(cards[index], target) : composerCard());
      node.style.top = `${top}px`;
      visible.add(entry.id);
    }
    for (const [id, node] of nodes) {
      if (!visible.has(id)) unmount(id, node);
    }
    if (focusInput) {
      [...layer.querySelectorAll("textarea")].find((area) => area.dataset.draft === focusInput)
        ?.focus({ preventScroll: true });
      focusInput = null;
    } else if (focusComposer) {
      focusComposer = false;
      nodes.get(COMPOSER)?.querySelector("textarea")?.focus({ preventScroll: true });
    } else if (activeEntry && !activeEntry[1].isConnected) {
      const node = nodes.get(activeEntry[0]);
      const replacement = inputSelection
        ? [...(node?.querySelectorAll("textarea") ?? [])].find((area) => area.dataset.draft === activeInput?.dataset.draft) ?? node
        : node;
      replacement?.focus({ preventScroll: true });
      if (inputSelection && replacement?.tagName === "TEXTAREA") {
        (replacement as HTMLTextAreaElement).setSelectionRange(...inputSelection);
      }
    }
  }

  function present(focused: readonly string[], force = false) {
    const previous = view?.state.field(marginPresentation, false);
    if (!view || !previous) return;
    const offerComment = !!store && !composer && canComment();
    if (force || offerComment !== previous.offerComment ||
        focused.length !== previous.focused.length || focused.some((id, i) => id !== previous.focused[i])) {
      view.dispatch({ effects: presentMargin.of({ offerComment, focused }) });
    }
  }

  function focusItem(id: string) {
    if (!view) return;
    showOverview(false);
    const item = store?.get(id)?.item;
    if (item?.kind === "comment" && item.resolved) {
      archiveFocus = id;
      archive.open = true;
      renderArchive();
      return;
    }
    if (item && onlyAI && item.author.kind !== "ai") {
      onlyAI = false;
      dirty = true;
    }
    if (dirty) render();
    const card = byItem.get(id);
    if (!card) return;
    const { from, to } = card.primary;
    const length = view.state.doc.length;
    focusedItem = card.id;
    // Put the head at the start, inside the range even for a half-open interval.
    view.dispatch({ selection: { anchor: Math.min(to, length), head: Math.min(from, length) }, scrollIntoView: true });
    render();
  }

  function disconnect() {
    unsubscribeStore?.();
    unsubscribeStore = undefined;
    if (!view) return;
    const connected = marginConnections.delete(view);
    view.scrollDOM.removeEventListener("scroll", scroll);
    observer?.unobserve(view.scrollDOM);
    if (connected && view.state.field(marginPresentation, false)) {
      view.dispatch({ effects: presentMargin.of({ offerComment: false, focused: [] }) });
    }
  }

  function refresh() {
    const nextView = editor.activeView();
    const nextPath = editor.activePath();
    const nextStore = nextPath === null ? null : editor.reviewStore();
    if (nextView !== view || nextStore !== store || nextPath !== path) {
      disconnect();
      view = nextView;
      store = nextStore;
      path = nextPath;
      focusedItem = null;
      composer = null;
      editing = null;
      focusInput = archiveFocus = null;
      archive.open = false;
      archiveList.replaceChildren();
      drafts.clear();
      if (view && store) {
        unsubscribeStore = store.onChange(changed);
        marginConnections.set(view, { canStartComment: canComment, startComment, update });
        view.scrollDOM.addEventListener("scroll", scroll, { passive: true });
        observer?.observe(view.scrollDOM);
        focusAt(store.items(), view.state.selection.main.head);
      }
    }
    if (!canComment() && composer) {
      composer = null;
      drafts.delete(COMPOSER);
    }
    dirty = true;
    render();
  }

  const unsubscribeActive = editor.onActiveChange(refresh);
  refresh();
  return {
    refresh() {
      if (!destroyed) refresh();
    },
    focusItem,
    openCount: () => store?.items().filter(({ item }) => item.kind !== "comment" || !item.resolved).length ?? 0,
    onCountChange(listener) {
      countListeners.add(listener);
      return () => countListeners.delete(listener);
    },
    relabel() {
      if (destroyed) return;
      const presentation = view?.state.field(marginPresentation, false);
      if (presentation) present(presentation.focused, true);
      if (view) relabelTree(view.dom);
      overview?.relabel();
      track?.relabel();
      refresh();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (frame !== null) win.cancelAnimationFrame(frame);
      unsubscribeActive();
      overview?.destroy();
      track?.destroy();
      disconnect();
      view = null;
      store = null;
      observer?.disconnect();
      win.removeEventListener("resize", schedule);
      doc.removeEventListener("pointerdown", dismissArchive);
      countListeners.clear();
      root.remove();
    },
  };
}
