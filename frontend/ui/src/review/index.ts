// CONTRACT (fixed): review mode (tracked changes + comments), Overleaf-like.
// Implemented in wave 4 (task "review"). Data schema: ../collab/types.ts.
//
// Model (same as Overleaf): the document text always contains suggested
// insertions and never suggested deletions, so the PDF shows the text "as if
// all suggestions were accepted". Review data lives in the Y.Doc of the file
// (REVIEW_KEY / REPLIES_KEY maps) with Yjs relative positions, so it survives
// concurrent edits of other users and is synced like the text.
//
// The editor (frontend/ui/src/editor, someone else) binds Y.Text "text" to
// CodeMirror with y-codemirror.next (`ySync`, remote transactions carry
// `ySyncAnnotation`) and adds `reviewExtension(...)` to every collab tab.

import { newId } from "../collab/id";
import "./review.css";
import {
  Annotation,
  Facet,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  WidgetType,
  showTooltip,
  keymap,
  type Command,
  type ViewUpdate,
} from "@codemirror/view";
import * as Y from "yjs";
import { ySyncAnnotation, yUndoManagerKeymap } from "y-codemirror.next";
import {
  REPLIES_KEY,
  REVIEW_KEY,
  TEXT_KEY,
  type CollabUser,
  type CommentItem,
  type DeleteItem,
  type InsertItem,
  type MentionCandidate,
  type RelPosJSON,
  type Reply,
  type ReviewItem,
} from "../collab/types";
import type { Bus } from "../bus";
import type { ReviewCount } from "../api/types";
import { formatReviewCount, openItems } from "./summary";
import { marginConnections, marginPresentation } from "./connection";
import { bindLabel, relabelTree } from "../workspace/relabel";
import { t } from "./i18n";
import { mentionFields } from "./mentions";

export { countDocState, countReviewItems, formatReviewCount } from "./summary";

/** Author of a local transaction if it is not the current user (MCP edits: AI_USER). */
export const reviewAuthor = Annotation.define<CollabUser>();
/** Record this local transaction as suggestion even if suggest mode is off (AI edits). */
export const forceSuggest = Annotation.define<boolean>();

export type Unsubscribe = () => void;

/** A review item with its current place in the document (UTF-16 offsets = CodeMirror offsets). */
export interface Placed<T extends ReviewItem = ReviewItem> {
  item: T;
  /** For deletions from === to (the place the text was removed from). */
  from: number;
  to: number;
}

export interface ItemFilter {
  kinds?: ReviewItem["kind"][];
  /** Only items of these author ids. */
  authors?: string[];
  /** Only AI (`kind === "ai"`) or only human authors. */
  authorKind?: CollabUser["kind"];
  /** Comments: include resolved ones (default false). */
  resolved?: boolean;
}

export interface ReviewStore {
  readonly doc: Y.Doc;
  readonly ytext: Y.Text;
  /**
   * Origin of the store's own Y transactions for local recordings and
   * accept/reject. The editor adds it to its Y.UndoManager's trackedOrigins
   * (with `undoScope`), so ⌘Z undoes a suggestion together with its text.
   */
  readonly localOrigin: object;
  /** Y types the editor's UndoManager must track besides the text. */
  readonly undoScope: Y.AbstractType<unknown>[];

  /** All items with their current position, sorted by `from`, filtered. Items whose anchors are gone are left out. */
  items(filter?: ItemFilter): Placed[];
  get(id: string): Placed | null;
  replies(parent: string): Reply[];

  /**
   * Records already-applied local CodeMirror changes as suggestions of `author`.
   * `changes`: per changed range, `at` = offset in the NEW document, `inserted`
   * = length of inserted text there, `deleted` = removed text. `before`:
   * insertion items as they were placed before the change (from the editor's
   * state field), needed so deleting inside a pending insertion simply removes
   * that text instead of creating a deletion (Overleaf behaviour), and typing
   * directly at the end of an own insertion extends it instead of creating a
   * new item. Writes with origin `localOrigin`.
   */
  record(changes: { at: number; inserted: number; deleted: string }[], author: CollabUser, before: Placed[]): void;

  /** Accept: drop the item (text stays as it is). */
  accept(id: string): void;
  /** Reject: insertion → delete its text; deletion → insert its text back at `at`. Drops the item. */
  reject(id: string): void;
  acceptAll(filter?: ItemFilter): number;
  rejectAll(filter?: ItemFilter): number;

  /** New comment on [from, to); returns its id. */
  addComment(from: number, to: number, text: string, author: CollabUser, mentions?: MentionCandidate[]): string;
  reply(parent: string, text: string, author: CollabUser, mentions?: MentionCandidate[]): string;
  /** Edits the text of a comment or reply (only the author should be allowed to; UI checks). */
  editText(id: string, text: string, mentions?: MentionCandidate[]): void;
  setResolved(id: string, resolved: boolean, by?: CollabUser): void;
  /** Deletes a comment with its replies, or a single reply. */
  remove(id: string): void;

  /** Fires after any change of items, replies or of the text (positions moved). */
  onChange(cb: () => void): Unsubscribe;
  destroy(): void;
}

// ---- Relative position & formatting helpers --------------------------------

function toRelPos(ytext: Y.Text, index: number, assoc: number): RelPosJSON {
  const clamped = Math.max(0, Math.min(index, ytext.length));
  return Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(ytext, clamped, assoc));
}

function fromRelPos(doc: Y.Doc, ytext: Y.Text, raw: RelPosJSON): number | null {
  try {
    if (!raw || typeof raw !== "object") return null;
    const rpos = Y.createRelativePositionFromJSON(raw);
    const abs = Y.createAbsolutePositionFromRelativePosition(rpos, doc);
    if (!abs || abs.type !== ytext) return null;
    return abs.index;
  } catch {
    return null;
  }
}

function placeItem(doc: Y.Doc, ytext: Y.Text, item: ReviewItem): Placed | null {
  if (item.kind === "insert") {
    const from = fromRelPos(doc, ytext, item.start);
    const to = fromRelPos(doc, ytext, item.end);
    if (from === null || to === null || from >= to) return null;
    return { item, from, to };
  }
  if (item.kind === "delete") {
    const at = fromRelPos(doc, ytext, item.at);
    if (at === null || !item.text) return null;
    return { item, from: at, to: at };
  }
  const from = fromRelPos(doc, ytext, item.start);
  const to = fromRelPos(doc, ytext, item.end);
  if (from === null || to === null) return null;
  return { item, from, to: Math.max(from, to) };
}

function matchesFilter(placed: Placed, filter?: ItemFilter): boolean {
  const { item } = placed;
  if (item.kind === "comment" && item.resolved && !filter?.resolved) {
    return false;
  }
  if (filter?.kinds && !filter.kinds.includes(item.kind)) {
    return false;
  }
  if (filter?.authors && !filter.authors.includes(item.author.id)) {
    return false;
  }
  if (filter?.authorKind && item.author.kind !== filter.authorKind) {
    return false;
  }
  return true;
}

function sortPlaced(list: Placed[]): Placed[] {
  return list.sort((a, b) => {
    if (a.from !== b.from) return a.from - b.from;
    if (a.to !== b.to) return a.to - b.to;
    if (a.item.time !== b.item.time) return a.item.time - b.item.time;
    return a.item.id.localeCompare(b.item.id);
  });
}

export function formatRelativeTime(timeMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timeMs) / 1000));
  if (diffSec < 60) return t("now");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("minutesAgo", { count: diffMin });
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return t("hoursAgo", { count: diffHours });
  const diffDays = Math.floor(diffHours / 24);
  return t("daysAgo", { count: diffDays });
}

// ---- ReviewStore implementation --------------------------------------------

interface TrackedInsert {
  id: string;
  author: CollabUser;
  time: number;
  from: number;
  to: number;
  dirty: boolean;
  isNew: boolean;
  removed: boolean;
}

interface TrackedDelete {
  id: string;
  author: CollabUser;
  time: number;
  at: number;
  text: string;
  dirty: boolean;
  isNew: boolean;
}

export function createReviewStore(doc: Y.Doc): ReviewStore {
  const ytext = doc.getText(TEXT_KEY);
  const reviewMap = doc.getMap<ReviewItem>(REVIEW_KEY);
  const repliesMap = doc.getMap<Reply>(REPLIES_KEY);
  const localOrigin = { reviewLocal: true };
  const commentOrigin = { reviewComment: true };
  const listeners = new Set<() => void>();

  const computeAllPlaced = (): Placed[] => {
    const out: Placed[] = [];
    for (const item of reviewMap.values()) {
      const p = placeItem(doc, ytext, item);
      if (p) out.push(p);
    }
    return sortPlaced(out);
  };

  let currentPlaced: Placed[] = computeAllPlaced();
  let beforeLastTextTx: Placed[] = currentPlaced;
  let preTxSnapshot: Placed[] = currentPlaced;
  let textChangedInTr = false;
  let reviewChangedInTr = false;
  let repliesChangedInTr = false;

  const onTextObserved = () => {
    textChangedInTr = true;
  };
  const onReviewObserved = () => {
    reviewChangedInTr = true;
  };
  const onRepliesObserved = () => {
    repliesChangedInTr = true;
  };

  const onBeforeTr = () => {
    preTxSnapshot = currentPlaced;
  };

  const onAfterTr = () => {
    const textChanged = textChangedInTr;
    const reviewChanged = reviewChangedInTr;
    const repliesChanged = repliesChangedInTr;
    textChangedInTr = false;
    reviewChangedInTr = false;
    repliesChangedInTr = false;

    if (textChanged && !reviewChanged) {
      beforeLastTextTx = preTxSnapshot;
    }
    if (textChanged || reviewChanged) {
      currentPlaced = computeAllPlaced();
      if (reviewChanged) {
        beforeLastTextTx = currentPlaced;
      }
    }
    if (textChanged || reviewChanged || repliesChanged) {
      for (const cb of [...listeners]) {
        cb();
      }
    }
  };

  ytext.observe(onTextObserved);
  reviewMap.observe(onReviewObserved);
  repliesMap.observe(onRepliesObserved);
  doc.on("beforeTransaction", onBeforeTr);
  doc.on("afterTransaction", onAfterTr);

  /** Drop empty insertions or unplaceable items inside an active transaction. */
  const pruneInvalid = () => {
    for (const [id, item] of reviewMap.entries()) {
      const p = placeItem(doc, ytext, item);
      if (!p) {
        reviewMap.delete(id);
      }
    }
  };

  const store: ReviewStore = {
    doc,
    ytext,
    localOrigin,
    undoScope: [reviewMap as unknown as Y.AbstractType<unknown>],

    items(filter?: ItemFilter): Placed[] {
      const all = computeAllPlaced();
      return all.filter((p) => matchesFilter(p, filter));
    },

    get(id: string): Placed | null {
      const item = reviewMap.get(id);
      if (!item) return null;
      return placeItem(doc, ytext, item);
    },

    replies(parent: string): Reply[] {
      const out: Reply[] = [];
      for (const r of repliesMap.values()) {
        if (r.parent === parent) out.push(r);
      }
      return out.sort((a, b) => a.time - b.time);
    },

    record(changes, author, before) {
      if (changes.length === 0) return;

      const byId = new Map<string, Placed>();
      for (const p of beforeLastTextTx) {
        if (reviewMap.has(p.item.id)) byId.set(p.item.id, p);
      }
      for (const p of before) {
        if (reviewMap.has(p.item.id)) byId.set(p.item.id, p);
      }

      const inserts: TrackedInsert[] = [];
      const deletes: TrackedDelete[] = [];

      for (const p of byId.values()) {
        if (p.item.kind === "insert") {
          inserts.push({
            id: p.item.id,
            author: p.item.author,
            time: p.item.time,
            from: p.from,
            to: p.to,
            dirty: false,
            isNew: false,
            removed: false,
          });
        } else if (p.item.kind === "delete") {
          deletes.push({
            id: p.item.id,
            author: p.item.author,
            time: p.item.time,
            at: p.from,
            text: p.item.text,
            dirty: false,
            isNew: false,
          });
        }
      }

      const now = Date.now();

      for (const change of changes) {
        const from = change.at;
        const delLen = change.deleted.length;
        const to = from + delLen;
        const insLen = change.inserted;

        let outsideDeleted = "";
        if (delLen > 0) {
          // Characters inside a pending insertion are simply removed from that insertion,
          // while characters outside pending insertions form a deletion suggestion.
          const outsidePrefixAt = new Array<number>(delLen + 1).fill(0);
          for (let i = 0; i < delLen; i++) {
            const pos = from + i;
            const insideInsert = inserts.some((ins) => !ins.removed && ins.from <= pos && pos < ins.to);
            if (!insideInsert) {
              outsideDeleted += change.deleted[i];
            }
            outsidePrefixAt[i + 1] = outsideDeleted.length;
          }

          // Update tracked insertions through the deletion of [from, to)
          for (const ins of inserts) {
            if (ins.removed) continue;
            const touched = ins.from <= to && ins.to >= from;
            const newFrom = ins.from <= from ? ins.from : ins.from >= to ? ins.from - delLen : from;
            const newTo = ins.to <= from ? ins.to : ins.to >= to ? ins.to - delLen : from;
            ins.from = newFrom;
            ins.to = newTo;
            if (ins.from >= ins.to) {
              ins.removed = true;
              ins.dirty = true;
            } else if (touched) {
              ins.dirty = true;
            }
          }

          if (outsideDeleted.length > 0) {
            // Find an adjacent/overlapping deletion of the same author to merge with
            const mergeCandidate = deletes.find(
              (d) => d.author.id === author.id && from <= d.at && d.at <= to,
            );
            if (mergeCandidate) {
              const relIdx = Math.max(0, Math.min(delLen, mergeCandidate.at - from));
              const splitAt = outsidePrefixAt[relIdx];
              mergeCandidate.text =
                outsideDeleted.slice(0, splitAt) + mergeCandidate.text + outsideDeleted.slice(splitAt);
              mergeCandidate.at = from;
              mergeCandidate.time = now;
              mergeCandidate.dirty = true;
            } else {
              deletes.push({
                id: newId(),
                author,
                time: now,
                at: from,
                text: outsideDeleted,
                dirty: true,
                isNew: true,
              });
            }
          }

          // Shift other tracked deletions through the deletion of [from, to)
          for (const d of deletes) {
            if (d.at >= to) {
              d.at -= delLen;
            } else if (d.at > from) {
              d.at = from;
              d.dirty = true;
            }
          }
        }

        if (insLen > 0) {
          // Extend an own insertion if typing inside it or directly at its end/start (unless a new deletion was also recorded here)
          const extendCandidate =
            outsideDeleted.length === 0
              ? inserts.find(
                  (ins) =>
                    !ins.removed &&
                    ins.author.id === author.id &&
                    ins.from <= from &&
                    from <= ins.to,
                )
              : undefined;

          if (extendCandidate) {
            for (const ins of inserts) {
              if (ins.removed) continue;
              if (ins === extendCandidate) {
                ins.to += insLen;
                ins.time = now;
                ins.dirty = true;
              } else {
                if (ins.from >= from) ins.from += insLen;
                if (ins.to > from) ins.to += insLen;
              }
            }
          } else {
            for (const ins of inserts) {
              if (ins.removed) continue;
              if (ins.from >= from) {
                ins.from += insLen;
              }
              if (ins.to > from) {
                ins.to += insLen;
              }
            }
            inserts.push({
              id: newId(),
              author,
              time: now,
              from,
              to: from + insLen,
              dirty: true,
              isNew: true,
              removed: false,
            });
          }

          for (const d of deletes) {
            if (d.at > from) {
              d.at += insLen;
            }
          }
        }
      }

      doc.transact(() => {
        for (const ins of inserts) {
          if (ins.removed || ins.from >= ins.to) {
            if (!ins.isNew) reviewMap.delete(ins.id);
          } else if (ins.dirty || ins.isNew) {
            const item: InsertItem = {
              id: ins.id,
              kind: "insert",
              author: ins.author,
              time: ins.time,
              start: toRelPos(ytext, ins.from, 0),
              end: toRelPos(ytext, ins.to, -1),
            };
            reviewMap.set(ins.id, item);
          }
        }

        for (const del of deletes) {
          if (del.dirty || del.isNew) {
            const item: DeleteItem = {
              id: del.id,
              kind: "delete",
              author: del.author,
              time: del.time,
              at: toRelPos(ytext, del.at, -1),
              text: del.text,
            };
            reviewMap.set(del.id, item);
          }
        }

        pruneInvalid();
      }, localOrigin);
    },

    accept(id: string) {
      if (!reviewMap.has(id)) return;
      doc.transact(() => {
        reviewMap.delete(id);
        pruneInvalid();
      }, localOrigin);
    },

    reject(id: string) {
      const placed = store.get(id);
      if (!placed) {
        if (reviewMap.has(id)) {
          doc.transact(() => {
            reviewMap.delete(id);
          }, localOrigin);
        }
        return;
      }
      if (placed.item.kind === "comment") return;

      doc.transact(() => {
        const fresh = store.get(id);
        if (fresh) {
          if (fresh.item.kind === "insert") {
            if (fresh.to > fresh.from) {
              ytext.delete(fresh.from, fresh.to - fresh.from);
            }
          } else if (fresh.item.kind === "delete") {
            ytext.insert(fresh.from, fresh.item.text);
          }
        }
        reviewMap.delete(id);
        pruneInvalid();
      }, localOrigin);
    },

    acceptAll(filter?: ItemFilter): number {
      const matching = store
        .items(filter)
        .filter((p) => p.item.kind === "insert" || p.item.kind === "delete");
      if (matching.length === 0) return 0;
      doc.transact(() => {
        for (const p of matching) {
          reviewMap.delete(p.item.id);
        }
        pruneInvalid();
      }, localOrigin);
      return matching.length;
    },

    rejectAll(filter?: ItemFilter): number {
      const matching = store
        .items(filter)
        .filter((p) => p.item.kind === "insert" || p.item.kind === "delete");
      if (matching.length === 0) return 0;

      // Reject insertions before deletions (and from right to left) so indices remain clean
      const ordered = [...matching].sort((a, b) => {
        if (a.item.kind !== b.item.kind) {
          return a.item.kind === "insert" ? -1 : 1;
        }
        return b.from - a.from;
      });

      doc.transact(() => {
        for (const target of ordered) {
          const fresh = store.get(target.item.id);
          if (fresh) {
            if (fresh.item.kind === "insert") {
              if (fresh.to > fresh.from) {
                ytext.delete(fresh.from, fresh.to - fresh.from);
              }
            } else if (fresh.item.kind === "delete") {
              ytext.insert(fresh.from, fresh.item.text);
            }
          }
          reviewMap.delete(target.item.id);
        }
        pruneInvalid();
      }, localOrigin);
      return matching.length;
    },

    addComment(from, to, text, author, mentions) {
      const id = newId();
      const startIdx = Math.max(0, Math.min(from, ytext.length));
      const endIdx = Math.max(startIdx, Math.min(to, ytext.length));
      const quote = ytext.toString().slice(startIdx, endIdx);
      const item: CommentItem = {
        id,
        kind: "comment",
        author,
        time: Date.now(),
        start: toRelPos(ytext, startIdx, 0),
        end: toRelPos(ytext, endIdx, endIdx > startIdx ? -1 : 0),
        text,
        quote,
        resolved: false,
        ...mentionFields(text, mentions),
      };
      doc.transact(() => {
        reviewMap.set(id, item);
      }, commentOrigin);
      return id;
    },

    reply(parent, text, author, mentions) {
      const id = newId();
      const entry: Reply = {
        id,
        parent,
        author,
        time: Date.now(),
        text,
        ...mentionFields(text, mentions),
      };
      doc.transact(() => {
        repliesMap.set(id, entry);
      }, commentOrigin);
      return id;
    },

    editText(id, text, mentions) {
      function edited<T extends CommentItem | Reply>(message: T): T {
        const next = { ...message, text, edited: Date.now() };
        delete next.mentions;
        return { ...next, ...mentionFields(text, mentions) };
      }
      const item = reviewMap.get(id);
      if (item && item.kind === "comment") {
        doc.transact(() => {
          reviewMap.set(id, edited(item));
        }, commentOrigin);
        return;
      }
      const rep = repliesMap.get(id);
      if (rep) {
        doc.transact(() => {
          repliesMap.set(id, edited(rep));
        }, commentOrigin);
      }
    },

    setResolved(id, resolved, by) {
      const item = reviewMap.get(id);
      if (item && item.kind === "comment") {
        doc.transact(() => {
          const next = { ...item, resolved };
          if (resolved) {
            next.resolvedAt = Date.now();
            if (by) next.resolvedBy = by;
            else delete next.resolvedBy;
          } else {
            delete next.resolvedBy;
            delete next.resolvedAt;
          }
          reviewMap.set(id, next);
        }, commentOrigin);
      }
    },

    remove(id: string) {
      doc.transact(() => {
        if (reviewMap.has(id)) {
          reviewMap.delete(id);
          for (const [rid, rep] of repliesMap.entries()) {
            if (rep.parent === id) {
              repliesMap.delete(rid);
            }
          }
        } else if (repliesMap.has(id)) {
          repliesMap.delete(id);
        }
      }, commentOrigin);
    },

    onChange(cb: () => void): Unsubscribe {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },

    destroy() {
      ytext.unobserve(onTextObserved);
      reviewMap.unobserve(onReviewObserved);
      repliesMap.unobserve(onRepliesObserved);
      doc.off("beforeTransaction", onBeforeTr);
      doc.off("afterTransaction", onAfterTr);
      listeners.clear();
    },
  };

  return store;
}

// ---- CodeMirror reviewExtension & addCommentCommand ------------------------

export interface ReviewExtensionOptions {
  store: ReviewStore;
  /** Current user (author of local changes). */
  me: () => CollabUser;
  /** Suggest mode on: local edits are recorded as suggestions. */
  suggesting: () => boolean;
  /** Role allows accepting/rejecting (edit/owner); review-only users see the buttons disabled. */
  canResolve: () => boolean;
}

const reviewOptionsFacet = Facet.define<ReviewExtensionOptions, ReviewExtensionOptions | null>({
  combine: (values) => values[values.length - 1] ?? null,
});

const setPlacedItemsEffect = StateEffect.define<Placed[]>();

class DeleteWidget extends WidgetType {
  constructor(readonly item: DeleteItem, readonly focused: boolean) {
    super();
  }

  eq(other: DeleteWidget): boolean {
    return (
      this.focused === other.focused &&
      this.item.id === other.item.id &&
      this.item.text === other.item.text &&
      this.item.author.id === other.item.author.id &&
      this.item.author.color === other.item.author.color &&
      this.item.author.kind === other.item.author.kind
    );
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className =
      this.item.author.kind === "ai" ? "cm-review-delete cm-review-ai" : "cm-review-delete";
    if (this.focused) span.classList.add("cm-review-focused");
    span.style.setProperty("--review-color", this.item.author.color);
    span.dataset.reviewId = this.item.id;
    span.textContent = this.item.text;
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}


function buildItemDecorations(items: Placed[], docLen: number, focusedIds: readonly string[]): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (const p of items) {
    const from = Math.max(0, Math.min(p.from, docLen));
    const to = Math.max(from, Math.min(p.to, docLen));
    const isAi = p.item.author.kind === "ai";
    const focused = focusedIds.includes(p.item.id);
    const extraClass = (isAi ? " cm-review-ai" : "") + (focused ? " cm-review-focused" : "");

    if (p.item.kind === "insert") {
      if (from < to) {
        ranges.push(
          Decoration.mark({
            class: "cm-review-insert" + extraClass,
            attributes: {
              style: `--review-color: ${p.item.author.color}`,
              "data-review-id": p.item.id,
            },
          }).range(from, to),
        );
      }
    } else if (p.item.kind === "delete") {
      ranges.push(
        Decoration.widget({
          widget: new DeleteWidget(p.item, focused),
          side: -1,
        }).range(from),
      );
    } else if (p.item.kind === "comment") {
      if (!p.item.resolved && from < to) {
        ranges.push(
          Decoration.mark({
            class: "cm-review-comment" + extraClass,
            attributes: {
              "data-review-id": p.item.id,
            },
          }).range(from, to),
        );
      }
    }
  }
  return Decoration.set(ranges, true);
}

const placedItemsField = StateField.define<Placed[]>({
  create(state) {
    const opts = state.facet(reviewOptionsFacet);
    return opts ? opts.store.items() : [];
  },
  update(placed, tr) {
    for (const e of tr.effects) {
      if (e.is(setPlacedItemsEffect)) {
        return e.value;
      }
    }
    if (!tr.docChanged) return placed;
    const mapped: Placed[] = [];
    for (const p of placed) {
      if (p.item.kind === "delete") {
        const at = tr.changes.mapPos(p.from, -1);
        mapped.push({ item: p.item, from: at, to: at });
      } else if (p.item.kind === "insert") {
        let fromAssoc = 1;
        let toAssoc = -1;
        tr.changes.iterChanges((fromA, toA) => {
          if (fromA < toA && fromA >= p.from && toA <= p.to) {
            if (fromA === p.from) fromAssoc = -1;
            if (toA === p.to) toAssoc = 1;
          }
        });
        const from = tr.changes.mapPos(p.from, fromAssoc);
        const to = tr.changes.mapPos(p.to, toAssoc);
        if (from < to) {
          mapped.push({ item: p.item, from, to });
        }
      } else {
        const from = tr.changes.mapPos(p.from, 1);
        const to = Math.max(from, tr.changes.mapPos(p.to, -1));
        mapped.push({ item: p.item, from, to });
      }
    }
    return mapped;
  },
});

/** Opens the margin composer on the selection or the word at the cursor. */
export const addCommentCommand: Command = (view) => {
  const margin = marginConnections.get(view);
  if (!margin?.canStartComment()) return false;
  const { from, to, head, empty } = view.state.selection.main;
  const word = empty ? view.state.wordAt(head) ?? (head > 0 ? view.state.wordAt(head - 1) : null) : null;
  margin.startComment(word ?? { from, to });
  return true;
};

const selectionCommentTooltip = showTooltip.compute(
  ["selection", marginPresentation],
  (state) => {
    const { from, to, empty } = state.selection.main;
    if (empty || !state.field(marginPresentation).offerComment) return null;
    return {
      pos: from,
      end: to,
      above: true,
      strictSide: true,
      create(view) {
        const dom = view.dom.ownerDocument.createElement("button");
        dom.type = "button";
        dom.className = "cm-review-comment-button";
        const relabel = () => { dom.textContent = t("comment"); };
        bindLabel(dom, relabel);
        dom.addEventListener("mousedown", (event) => event.preventDefault());
        dom.addEventListener("click", () => addCommentCommand(view));
        return { dom, update: relabel };
      },
    };
  },
);

/**
 * CodeMirror extension for one collab tab:
 * - records local transactions (no `ySyncAnnotation`, has a `userEvent`) as
 *   suggestions when `suggesting()` or `forceSuggest`, author = `reviewAuthor`
 *   annotation or `me()`;
 * - decorations: insertions underlined/highlighted in the author's colour,
 *   deletions as a struck-through widget with the removed text, comments as a
 *   yellow range highlight; AI items get the class `cm-review-ai`;
 * - reports active-view updates to the margin and offers a comment button
 *   above a selection. Mod-Alt-m opens the same margin composer.
 * The state field with placed items is updated from `store.onChange` and mapped
 * through local changes.
 */
export function reviewExtension(options: ReviewExtensionOptions): Extension {
  const views = new Set<EditorView>();
  let pendingSync = false;

  const syncPlacedToViews = () => {
    pendingSync = false;
    const allItems = options.store.items();
    for (const view of views) {
      const len = view.state.doc.length;
      const items = allItems.filter((p) => p.from >= 0 && p.to <= len);
      try {
        view.dispatch({
          effects: setPlacedItemsEffect.of(items),
        });
      } catch {
        // View is currently mid-update (e.g. inside ySync.update); updateListener will flush
        pendingSync = true;
      }
    }
  };

  const viewLifecycle = ViewPlugin.fromClass(
    class {
      private unsub: Unsubscribe | null = null;
      constructor(readonly view: EditorView) {
        views.add(view);
        this.unsub = options.store.onChange(() => {
          syncPlacedToViews();
        });
      }
      update(update: ViewUpdate) {
        const items = update.state.field(placedItemsField);
        marginConnections.get(this.view)?.update(update, items, items !== update.startState.field(placedItemsField));
      }
      destroy() {
        marginConnections.delete(this.view);
        views.delete(this.view);
        if (this.unsub) {
          this.unsub();
          this.unsub = null;
        }
      }
    },
  );

  const storeBridge = EditorView.updateListener.of((update) => {
    views.add(update.view);
    let recordedAny = false;

    if (update.docChanged) {
      for (const tr of update.transactions) {
        if (!tr.docChanged) continue;
        const isRemote = tr.annotation(ySyncAnnotation) != null;
        if (isRemote) continue;

        const hasUserEvent = tr.annotation(Transaction.userEvent) != null;
        const forced = Boolean(tr.annotation(forceSuggest));
        const customAuthor = tr.annotation(reviewAuthor);
        if (!hasUserEvent && !forced && !customAuthor) continue;

        if (options.suggesting() || forced) {
          const changes: { at: number; inserted: number; deleted: string }[] = [];
          tr.changes.iterChanges((fromA, toA, fromB, toB) => {
            changes.push({
              at: fromB,
              inserted: toB - fromB,
              deleted: tr.startState.doc.sliceString(fromA, toA),
            });
          });
          if (changes.length > 0) {
            const before = tr.startState.field(placedItemsField, false) ?? options.store.items();
            const author = customAuthor ?? options.me();
            options.store.record(changes, author, before);
            recordedAny = true;
          }
        } else {
          // Plain edit while not suggesting: if a replacement inside a pending insertion
          // replaced its start or end character, keep the insertion's relative bounds updated.
          const before = tr.startState.field(placedItemsField, false) ?? [];
          const after = tr.state.field(placedItemsField, false) ?? [];
          const reviewMap = options.store.doc.getMap<ReviewItem>(REVIEW_KEY);
          options.store.doc.transact(() => {
            for (const b of before) {
              if (b.item.kind !== "insert") continue;
              const a = after.find((x) => x.item.id === b.item.id);
              if (!a || a.from >= a.to) {
                reviewMap.delete(b.item.id);
                recordedAny = true;
              } else {
                const cur = options.store.get(b.item.id);
                if (!cur || cur.from !== a.from || cur.to !== a.to) {
                  reviewMap.set(b.item.id, {
                    ...b.item,
                    start: toRelPos(options.store.ytext, a.from, 0),
                    end: toRelPos(options.store.ytext, a.to, -1),
                  });
                  recordedAny = true;
                }
              }
            }
          }, options.store.localOrigin);
        }
      }
    }

    if (recordedAny || pendingSync) {
      syncPlacedToViews();
    }
  });

  const trackerPlugin = EditorView.decorations.compute([placedItemsField, marginPresentation], (state) => {
    const items = state.field(placedItemsField);
    return buildItemDecorations(items, state.doc.length, state.field(marginPresentation).focused);
  });

  const safeUndoKeymap = yUndoManagerKeymap.map((binding) => ({
    ...binding,
    run: (view: EditorView) => {
      try {
        return binding.run ? binding.run(view) : false;
      } catch {
        return false;
      }
    },
  }));


  return [
    reviewOptionsFacet.of(options),
    placedItemsField,
    marginPresentation,
    trackerPlugin,
    viewLifecycle,
    storeBridge,
    selectionCommentTooltip,
    keymap.of([
      { key: "Mod-Alt-m", run: addCommentCommand, preventDefault: true },
      ...safeUndoKeymap,
    ]),
  ];
}

// ---- Review side panel -----------------------------------------------------

export interface ReviewPanelOptions {
  bus: Bus;
  me: () => CollabUser;
  canResolve: () => boolean;
  /** Jump to an item: the panel emits nothing itself, main.ts opens the file. */
  onJump: (path: string, from: number) => void;
  /** Open another file from the "Auch in anderen Dateien" section. */
  onOpenFile?: (path: string) => void;
}

export interface ReviewPanelHandle {
  /** Shows the review data of the active file (null = no collab tab active). */
  setStore(path: string | null, store: ReviewStore | null): void;
  /** Open items of other files (the active file is left out when shown). */
  setOthers(entries: ReviewCount[]): void;
  show(): void;
  hide(): void;
  toggle(): void;
  readonly visible: boolean;
  relabel(): void;
  destroy(): void;
}

type KindFilterMode = "all" | "suggestions" | "comments";

/**
 * Side panel "Review": list of suggestions and comment threads of the active
 * file in document order, filters (Alle / Vorschläge / Kommentare / nur KI /
 * erledigte Kommentare), per item accept/reject or reply/resolve/delete,
 * "Alle annehmen"/"Alle ablehnen" (respecting the filter), counter of open items.
 * Clicking an item calls `onJump`.
 */
export function createReviewPanel(container: HTMLElement, options: ReviewPanelOptions): ReviewPanelHandle {
  let currentPath: string | null = null;
  let currentStore: ReviewStore | null = null;
  let unsub: Unsubscribe | null = null;
  let isVisible = true;
  let others: ReviewCount[] = [];

  let kindMode: KindFilterMode = "all";
  let onlyAi = false;
  let showResolved = false;

  container.classList.add("rv");
  container.hidden = false;

  const header = document.createElement("div");
  header.className = "rv-header";

  const counters = document.createElement("div");
  counters.className = "rv-counters";
  let suggestionCount = 0;
  let commentCount = 0;
  const labelCounters = () => {
    counters.textContent = t("suggestions", { count: suggestionCount }) + " · " + t("comments", { count: commentCount });
  };
  bindLabel(counters, labelCounters);

  const filtersRow = document.createElement("div");
  filtersRow.className = "rv-filters";

  const makeChip = (labelKey: string, filterKey: string, onClick: () => void): HTMLButtonElement => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rv-chip";
    btn.dataset.filter = filterKey;
    bindLabel(btn, () => { btn.textContent = t(labelKey); });
    btn.addEventListener("click", onClick);
    return btn;
  };

  const chipAll = makeChip("all", "all", () => {
    kindMode = "all";
    onlyAi = false;
    showResolved = false;
    render();
  });
  const chipSuggestions = makeChip("suggestionsFilter", "suggestions", () => {
    kindMode = kindMode === "suggestions" ? "all" : "suggestions";
    render();
  });
  const chipComments = makeChip("commentsFilter", "comments", () => {
    kindMode = kindMode === "comments" ? "all" : "comments";
    render();
  });
  const chipAi = makeChip("aiOnly", "ai", () => {
    onlyAi = !onlyAi;
    render();
  });
  const chipResolved = makeChip("resolvedCommentsFilter", "resolved", () => {
    showResolved = !showResolved;
    render();
  });

  filtersRow.append(chipAll, chipSuggestions, chipComments, chipAi, chipResolved);

  const bulkRow = document.createElement("div");
  bulkRow.className = "rv-bulk";

  const acceptAllBtn = document.createElement("button");
  acceptAllBtn.type = "button";
  acceptAllBtn.className = "rv-accept-all";
  bindLabel(acceptAllBtn, () => { acceptAllBtn.textContent = t("acceptAll"); });
  acceptAllBtn.addEventListener("click", () => {
    if (!currentStore || !options.canResolve()) return;
    currentStore.acceptAll(buildFilter());
  });

  const rejectAllBtn = document.createElement("button");
  rejectAllBtn.type = "button";
  rejectAllBtn.className = "rv-reject-all";
  bindLabel(rejectAllBtn, () => { rejectAllBtn.textContent = t("rejectAll"); });
  rejectAllBtn.addEventListener("click", () => {
    if (!currentStore || !options.canResolve()) return;
    if (window.confirm(t("confirmReject"))) {
      currentStore.rejectAll(buildFilter());
    }
  });

  bulkRow.append(acceptAllBtn, rejectAllBtn);
  header.append(counters, filtersRow, bulkRow);

  const list = document.createElement("div");
  list.className = "rv-list";

  container.replaceChildren(header, list);

  function buildFilter(): ItemFilter {
    const filter: ItemFilter = {};
    if (kindMode === "suggestions") filter.kinds = ["insert", "delete"];
    else if (kindMode === "comments") filter.kinds = ["comment"];
    if (onlyAi) filter.authorKind = "ai";
    if (showResolved) filter.resolved = true;
    return filter;
  }

  function updateChipState(btn: HTMLButtonElement, active: boolean) {
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }

  /** Section "Auch in anderen Dateien" below the items; prominent when the active file shows none. */
  function renderOthers(prominent: boolean) {
    const entries = others.filter((c) => c.path !== currentPath && openItems(c) > 0);
    if (entries.length === 0) return;
    const section = document.createElement("section");
    section.className = prominent ? "rv-others rv-others-prominent" : "rv-others";
    const title = document.createElement("div");
    title.className = "rv-others-title";
    bindLabel(title, () => { title.textContent = t("otherFiles"); });
    section.append(title);
    for (const entry of entries) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "rv-other";
      row.dataset.path = entry.path;
      bindLabel(row, () => { row.title = t("openFile", { path: entry.path }); });
      const name = document.createElement("span");
      name.className = "rv-other-path";
      name.textContent = entry.path;
      const counts = document.createElement("span");
      counts.className = "rv-other-counts";
      bindLabel(counts, () => { counts.textContent = formatReviewCount(entry); });
      row.append(name, counts);
      if (entry.ai > 0) {
        const badge = document.createElement("span");
        badge.className = "rv-badge-ai";
        bindLabel(badge, () => { badge.textContent = t("ai"); });
        row.append(badge);
      }
      row.addEventListener("click", () => options.onOpenFile?.(entry.path));
      section.append(row);
    }
    list.append(section);
  }

  function render() {
    const prominent = renderItems();
    renderOthers(prominent);
  }

  /** Renders the active file's items; returns true when it shows none. */
  function renderItems(): boolean {
    updateChipState(chipAll, kindMode === "all" && !onlyAi && !showResolved);
    updateChipState(chipSuggestions, kindMode === "suggestions");
    updateChipState(chipComments, kindMode === "comments");
    updateChipState(chipAi, onlyAi);
    updateChipState(chipResolved, showResolved);

    if (!currentStore) {
      suggestionCount = commentCount = 0;
      labelCounters();
      acceptAllBtn.disabled = true;
      rejectAllBtn.disabled = true;
      const empty = document.createElement("div");
      empty.className = "rv-empty";
      bindLabel(empty, () => { empty.textContent = t("noFile"); });
      list.replaceChildren(empty);
      return true;
    }

    const openItems = currentStore.items();
    suggestionCount = openItems.filter(
      (p) => p.item.kind === "insert" || p.item.kind === "delete",
    ).length;
    commentCount = openItems.filter((p) => p.item.kind === "comment").length;
    labelCounters();

    const filter = buildFilter();
    const visibleItems = currentStore.items(filter);
    const canResolve = options.canResolve();
    const hasVisibleSuggestions = visibleItems.some(
      (p) => p.item.kind === "insert" || p.item.kind === "delete",
    );
    acceptAllBtn.disabled = !canResolve || !hasVisibleSuggestions;
    rejectAllBtn.disabled = !canResolve || !hasVisibleSuggestions;

    if (visibleItems.length === 0) {
      const empty = document.createElement("div");
      empty.className = "rv-empty";
      bindLabel(empty, () => { empty.textContent = t("noEntries"); });
      list.replaceChildren(empty);
      return true;
    }

    const docText = currentStore.ytext.toString();
    const frag = document.createDocumentFragment();

    for (const placed of visibleItems) {
      const { item } = placed;
      const card = document.createElement("div");
      card.className = `rv-item rv-item-${item.kind}${item.author.kind === "ai" ? " rv-item-ai cm-review-ai" : ""}`;
      card.dataset.id = item.id;
      card.dataset.kind = item.kind;

      card.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        if (target.closest("button, input, textarea")) return;
        if (currentPath !== null) {
          options.onJump(currentPath, placed.from);
        }
      });

      const itemHeader = document.createElement("div");
      itemHeader.className = "rv-item-header";

      const avatar = document.createElement("span");
      avatar.className = "rv-avatar";
      avatar.style.setProperty("--review-color", item.author.color);
      avatar.style.backgroundColor = item.author.color;

      const authorEl = document.createElement("span");
      authorEl.className = "rv-author";
      authorEl.textContent = item.author.name;

      itemHeader.append(avatar, authorEl);

      if (item.author.kind === "ai") {
        const aiBadge = document.createElement("span");
        aiBadge.className = "rv-badge-ai";
        bindLabel(aiBadge, () => { aiBadge.textContent = t("ai"); });
        itemHeader.append(aiBadge);
      }

      const timeEl = document.createElement("span");
      timeEl.className = "rv-time";
      bindLabel(timeEl, () => { timeEl.textContent = formatRelativeTime(item.time); });
      itemHeader.append(timeEl);

      card.append(itemHeader);

      const quoteEl = document.createElement("div");
      quoteEl.className = "rv-quote";
      if (item.kind === "insert") {
        quoteEl.textContent = docText.slice(placed.from, placed.to);
      } else if (item.kind === "delete") {
        quoteEl.textContent = item.text;
      } else {
        const liveQuote = docText.slice(placed.from, placed.to);
        quoteEl.textContent = liveQuote || item.quote;
      }
      card.append(quoteEl);

      if (item.kind === "insert" || item.kind === "delete") {
        const actions = document.createElement("div");
        actions.className = "rv-actions";

        const acceptBtn = document.createElement("button");
        acceptBtn.type = "button";
        acceptBtn.className = "rv-btn-accept";
        bindLabel(acceptBtn, () => { acceptBtn.textContent = t("accept"); });
        acceptBtn.disabled = !canResolve;
        acceptBtn.addEventListener("click", () => {
          currentStore?.accept(item.id);
        });

        const rejectBtn = document.createElement("button");
        rejectBtn.type = "button";
        rejectBtn.className = "rv-btn-reject";
        bindLabel(rejectBtn, () => { rejectBtn.textContent = t("reject"); });
        rejectBtn.disabled = !canResolve;
        rejectBtn.addEventListener("click", () => {
          currentStore?.reject(item.id);
        });

        actions.append(acceptBtn, rejectBtn);
        card.append(actions);
      } else {
        const commentBody = document.createElement("div");
        commentBody.className = "rv-comment-text";
        commentBody.textContent = item.text;
        card.append(commentBody);

        const replies = currentStore.replies(item.id);
        if (replies.length > 0) {
          const repliesBox = document.createElement("div");
          repliesBox.className = "rv-replies";
          for (const rep of replies) {
            const repEl = document.createElement("div");
            repEl.className = "rv-reply";
            repEl.dataset.replyId = rep.id;

            const repHeader = document.createElement("div");
            repHeader.className = "rv-reply-header";

            const repAvatar = document.createElement("span");
            repAvatar.className = "rv-avatar";
            repAvatar.style.setProperty("--review-color", rep.author.color);
            repAvatar.style.backgroundColor = rep.author.color;

            const repAuthor = document.createElement("span");
            repAuthor.className = "rv-author";
            repAuthor.textContent = rep.author.name;

            repHeader.append(repAvatar, repAuthor);
            if (rep.author.kind === "ai") {
              const badge = document.createElement("span");
              badge.className = "rv-badge-ai";
              bindLabel(badge, () => { badge.textContent = t("ai"); });
              repHeader.append(badge);
            }

            const repTime = document.createElement("span");
            repTime.className = "rv-time";
            bindLabel(repTime, () => { repTime.textContent = formatRelativeTime(rep.time); });
            repHeader.append(repTime);

            const repText = document.createElement("div");
            repText.className = "rv-reply-text";
            repText.textContent = rep.text;

            repEl.append(repHeader, repText);
            repliesBox.append(repEl);
          }
          card.append(repliesBox);
        }

        const replyForm = document.createElement("div");
        replyForm.className = "rv-reply-form";

        const replyInput = document.createElement("input");
        replyInput.type = "text";
        replyInput.className = "rv-reply-input";
        bindLabel(replyInput, () => { replyInput.placeholder = t("replyPlaceholder"); });

        const replyBtn = document.createElement("button");
        replyBtn.type = "button";
        replyBtn.className = "rv-btn-reply";
        bindLabel(replyBtn, () => { replyBtn.textContent = t("reply"); });

        const submitReply = () => {
          const val = replyInput.value.trim();
          if (!val || !currentStore) return;
          currentStore.reply(item.id, val, options.me());
          replyInput.value = "";
        };

        replyInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            submitReply();
          }
        });
        replyBtn.addEventListener("click", submitReply);
        replyForm.append(replyInput, replyBtn);

        const actions = document.createElement("div");
        actions.className = "rv-actions";

        const resolveBtn = document.createElement("button");
        resolveBtn.type = "button";
        resolveBtn.className = "rv-btn-resolve";
        bindLabel(resolveBtn, () => { resolveBtn.textContent = t(item.resolved ? "reopen" : "resolve"); });
        resolveBtn.addEventListener("click", () => {
          currentStore?.setResolved(item.id, !item.resolved);
        });

        const deleteBtn = document.createElement("button");
        deleteBtn.type = "button";
        deleteBtn.className = "rv-btn-delete";
        bindLabel(deleteBtn, () => { deleteBtn.textContent = t("delete"); });
        deleteBtn.addEventListener("click", () => {
          currentStore?.remove(item.id);
        });

        actions.append(resolveBtn, deleteBtn);
        card.append(replyForm, actions);
      }

      frag.append(card);
    }

    list.replaceChildren(frag);
    return false;
  }

  render();

  return {
    relabel: () => relabelTree(container),
    setStore(path: string | null, store: ReviewStore | null) {
      if (unsub) {
        unsub();
        unsub = null;
      }
      currentPath = path;
      currentStore = store;
      if (store) {
        unsub = store.onChange(() => render());
      }
      render();
    },
    setOthers(entries: ReviewCount[]) {
      others = [...entries];
      render();
    },
    show() {
      isVisible = true;
      container.hidden = false;
      render();
    },
    hide() {
      isVisible = false;
      container.hidden = true;
    },
    toggle() {
      if (isVisible) this.hide();
      else this.show();
    },
    get visible() {
      return isVisible;
    },
    destroy() {
      if (unsub) {
        unsub();
        unsub = null;
      }
      currentStore = null;
      currentPath = null;
      container.replaceChildren();
    },
  };
}
