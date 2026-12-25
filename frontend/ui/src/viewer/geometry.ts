// Pure layout and coordinate math for the viewer (no PDF.js, no DOM), so it
// can be unit tested.

import type { PdfPoint } from "../api/types";

/** CSS px per PDF pt at zoom 1 (= 100 %), like the PDF.js viewer. */
export const CSS_UNITS = 96 / 72;

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 5;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

/** The part of PDF.js' `PageViewport` the conversions need. */
export interface ViewportLike {
  /** [x0, y0, x1, y1] in PDF user space. */
  viewBox: number[];
  convertToViewportPoint(x: number, y: number): number[];
  convertToPdfPoint(x: number, y: number): number[];
}

/**
 * `PdfPoint` (pt from the page's top-left, y down) -> CSS px inside the page
 * element. Goes through PDF user space so view box offsets and rotation are
 * handled by the viewport.
 */
export function pdfPointToCss(viewport: ViewportLike, point: Pick<PdfPoint, "x" | "y">): { x: number; y: number } {
  const [x0, , , y1] = viewport.viewBox;
  const [x, y] = viewport.convertToViewportPoint(x0 + point.x, y1 - point.y);
  return { x, y };
}

/** CSS px inside the page element -> `PdfPoint` on page `page`. */
export function cssToPdfPoint(viewport: ViewportLike, page: number, cssX: number, cssY: number): PdfPoint {
  const [x0, , , y1] = viewport.viewBox;
  const [ux, uy] = viewport.convertToPdfPoint(cssX, cssY);
  return { page, x: ux - x0, y: y1 - uy };
}

/** A page's extent along one axis (CSS px, in scroll content coordinates). */
export interface Span {
  start: number;
  size: number;
}

/** A position expressed relative to a page, so it survives relayouts. */
export interface Anchor {
  page: number;
  /** Offset inside the page as a fraction of its size (may leave [0, 1] in gaps). */
  offset: number;
}

/** Anchor for content coordinate `pos`: the last page starting at or before it. */
export function captureAnchor(pos: number, spans: Span[]): Anchor {
  if (spans.length === 0) return { page: 0, offset: 0 };
  let lo = 0;
  let hi = spans.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (spans[mid].start <= pos) lo = mid;
    else hi = mid - 1;
  }
  const s = spans[lo];
  return { page: lo, offset: s.size > 0 ? (pos - s.start) / s.size : 0 };
}

/** Content coordinate of `anchor` in a (new) layout. */
export function restoreAnchor(anchor: Anchor, spans: Span[]): number {
  if (spans.length === 0) return 0;
  const page = Math.min(Math.max(anchor.page, 0), spans.length - 1);
  const s = spans[page];
  return s.start + anchor.offset * s.size;
}

/**
 * New scroll offset so the content under `focus` (px from the scroll
 * container's edge) stays under it after a relayout from `before` to `after`.
 */
export function keepPointFixed(scroll: number, focus: number, before: Span[], after: Span[]): number {
  return restoreAnchor(captureAnchor(scroll + focus, before), after) - focus;
}

/** Scroll offset that puts content coordinate `pos` at `fraction` of the view size. */
export function scrollToShow(pos: number, viewSize: number, fraction = 1 / 3): number {
  return Math.max(0, pos - viewSize * fraction);
}

export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** Next zoom step in direction `dir` (+1 in, -1 out). */
export function stepZoom(zoom: number, dir: 1 | -1): number {
  const eps = 1e-6;
  if (dir > 0) return ZOOM_STEPS.find((z) => z > zoom + eps) ?? MAX_ZOOM;
  return [...ZOOM_STEPS].reverse().find((z) => z < zoom - eps) ?? MIN_ZOOM;
}

/** Zoom at which a page `pageWidthPt` wide fills `availablePx`. */
export function fitWidthZoom(availablePx: number, pageWidthPt: number): number {
  if (pageWidthPt <= 0 || availablePx <= 0) return 1;
  return clampZoom(availablePx / (pageWidthPt * CSS_UNITS));
}

/** Zoom at which a page fits completely into `availableWidthPx` x `availableHeightPx`. */
export function fitPageZoom(
  availableWidthPx: number,
  availableHeightPx: number,
  pageWidthPt: number,
  pageHeightPt: number,
): number {
  if (pageWidthPt <= 0 || pageHeightPt <= 0 || availableWidthPx <= 0 || availableHeightPx <= 0) return 1;
  const zx = availableWidthPx / (pageWidthPt * CSS_UNITS);
  const zy = availableHeightPx / (pageHeightPt * CSS_UNITS);
  return clampZoom(Math.min(zx, zy));
}

/** Device pixel ratio for a canvas, reduced so it stays below `maxPixels`. */
export function canvasRatio(cssWidth: number, cssHeight: number, dpr: number, maxPixels = 16_777_216): number {
  const area = cssWidth * cssHeight * dpr * dpr;
  return area > maxPixels ? Math.sqrt(maxPixels / (cssWidth * cssHeight)) : dpr;
}
