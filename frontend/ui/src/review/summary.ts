// Counting and labelling open review items per file (hints for files that are
// not active: review panel section, file tree pills, toolbar dot). Kept free of
// CodeMirror so the sidebar and the mock backend can use it cheaply.

import * as Y from "yjs";
import { REVIEW_KEY, type ReviewItem } from "../collab/types";
import type { ReviewCount } from "../api/types";
import { t } from "./i18n";

/** Open items: suggestions (insert + delete) and unresolved comments; `ai` = those of AI authors. */
export function countReviewItems(path: string, items: Iterable<ReviewItem>): ReviewCount {
  const count: ReviewCount = { path, suggestions: 0, comments: 0, ai: 0 };
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.kind === "insert" || item.kind === "delete") count.suggestions++;
    else if (item.kind === "comment" && !item.resolved) count.comments++;
    else continue;
    if (item.author?.kind === "ai") count.ai++;
  }
  return count;
}

/** Counts the review map of a stored Yjs v1 update; null if the state cannot be decoded. */
export function countDocState(path: string, state: Uint8Array): ReviewCount | null {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return countReviewItems(path, doc.getMap<ReviewItem>(REVIEW_KEY).values());
  } catch {
    return null;
  } finally {
    doc.destroy();
  }
}

export const openItems = (c: ReviewCount) => c.suggestions + c.comments;

/** "3 Vorschläge · 1 Kommentar" (parts with zero left out). */
export function formatReviewCount(c: ReviewCount, separator = " · "): string {
  const parts: string[] = [];
  if (c.suggestions > 0) parts.push(t("suggestions", { count: c.suggestions }));
  if (c.comments > 0) parts.push(t("comments", { count: c.comments }));
  return parts.join(separator);
}
