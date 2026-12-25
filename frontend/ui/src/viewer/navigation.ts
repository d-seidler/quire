// Pure navigation helpers for the PDF viewer (page parsing, visibility, focus point).

import type { Span } from "./geometry";

/** Bounding box of a text-layer span in page-local CSS px. */
export interface TextBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Clamps a 0-based page index into `[0, pageCount - 1]` (or `0` when empty). */
export function clampPage(page: number, pageCount: number): number {
  if (pageCount <= 0 || !Number.isFinite(page)) return 0;
  return Math.max(0, Math.min(pageCount - 1, Math.trunc(page)));
}

/**
 * Parses a 1-based page number entered by the user into a clamped 0-based page
 * index, or `null` if the input is not a valid integer.
 */
export function parsePageInput(raw: string, pageCount: number): number | null {
  if (pageCount <= 0) return null;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) return null;
  return clampPage(num - 1, pageCount);
}

/** Whether any part of `span` overlaps `[scrollStart, scrollStart + viewSize]`. */
export function isSpanVisible(span: Span, scrollStart: number, viewSize: number): boolean {
  return viewSize > 0 && span.size > 0 && span.start + span.size > scrollStart && span.start < scrollStart + viewSize;
}

/**
 * Chooses the CSS point inside a page for "← Zur Quelle":
 * among non-empty text-layer boxes, the one whose `top` is closest to (and
 * preferably >=) `targetY`, breaking ties by leftmost `left`; its point is the
 * left edge, vertically centred. Falls back to the horizontal middle of the
 * page at `targetY` (clamped) when no text boxes are available.
 */
export function pickFocusCssPoint(
  boxes: readonly TextBox[],
  targetY: number,
  pageWidth: number,
  pageHeight: number,
): { x: number; y: number } {
  const valid = boxes.filter(
    (b) =>
      b.width > 0 &&
      b.height > 0 &&
      Number.isFinite(b.left) &&
      Number.isFinite(b.top) &&
      Number.isFinite(b.width) &&
      Number.isFinite(b.height),
  );
  if (valid.length === 0) {
    return {
      x: Math.max(0, pageWidth) / 2,
      y: Math.max(0, Math.min(Math.max(0, pageHeight), targetY)),
    };
  }
  const below = valid.filter((b) => b.top >= targetY);
  const pool = below.length > 0 ? below : valid;
  let best = pool[0];
  for (let i = 1; i < pool.length; i++) {
    const b = pool[i];
    const cmp = below.length > 0 ? b.top - best.top : best.top - b.top;
    if (cmp < 0 || (cmp === 0 && b.left < best.left)) best = b;
  }
  return { x: best.left, y: best.top + best.height / 2 };
}
