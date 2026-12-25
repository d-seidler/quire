import { describe, expect, it } from "vitest";
import {
  CSS_UNITS,
  canvasRatio,
  captureAnchor,
  cssToPdfPoint,
  fitPageZoom,
  fitWidthZoom,
  keepPointFixed,
  pdfPointToCss,
  restoreAnchor,
  scrollToShow,
  stepZoom,
  type Span,
  type ViewportLike,
} from "./geometry";

/** Same transform PDF.js' PageViewport builds for rotation 0. */
function viewport(viewBox: number[], scale: number): ViewportLike {
  const [x0, , , y1] = viewBox;
  return {
    viewBox,
    convertToViewportPoint: (x, y) => [scale * (x - x0), scale * (y1 - y)],
    convertToPdfPoint: (x, y) => [x / scale + x0, y1 - y / scale],
  };
}

describe("coordinate conversion", () => {
  it("maps the top-left origin and y-down at zoom 1", () => {
    const vp = viewport([0, 0, 595, 842], 1);
    expect(pdfPointToCss(vp, { x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
    expect(pdfPointToCss(vp, { x: 72, y: 100 })).toEqual({ x: 72, y: 100 });
  });

  it("applies zoom", () => {
    const vp = viewport([0, 0, 595, 842], 2 * CSS_UNITS);
    const css = pdfPointToCss(vp, { x: 72, y: 36 });
    expect(css.x).toBeCloseTo(192);
    expect(css.y).toBeCloseTo(96);
  });

  it("handles a view box offset", () => {
    const vp = viewport([10, 20, 610, 820], 1.5);
    const css = pdfPointToCss(vp, { x: 0, y: 0 });
    expect(css.x).toBeCloseTo(0);
    expect(css.y).toBeCloseTo(0);
    const p = pdfPointToCss(vp, { x: 100, y: 200 });
    expect(p.x).toBeCloseTo(150);
    expect(p.y).toBeCloseTo(300);
  });

  it("round-trips css -> pdf -> css", () => {
    const vp = viewport([10, 20, 610, 820], 1.75);
    const point = cssToPdfPoint(vp, 3, 123.5, 456.25);
    expect(point.page).toBe(3);
    const back = pdfPointToCss(vp, point);
    expect(back.x).toBeCloseTo(123.5);
    expect(back.y).toBeCloseTo(456.25);
  });

  it("converts css to a top-left PdfPoint", () => {
    const vp = viewport([10, 20, 610, 820], 2);
    const p = cssToPdfPoint(vp, 0, 200, 100);
    expect(p.x).toBeCloseTo(100);
    expect(p.y).toBeCloseTo(50);
  });
});

const layout = (heights: number[], gap = 12, pad = 12): Span[] => {
  let y = pad;
  return heights.map((h) => {
    const s = { start: y, size: h };
    y += h + gap;
    return s;
  });
};

describe("scroll anchors", () => {
  it("captures page and relative offset", () => {
    const spans = layout([1000, 1000, 1000]);
    expect(captureAnchor(12, spans)).toEqual({ page: 0, offset: 0 });
    expect(captureAnchor(1024 + 500, spans)).toEqual({ page: 1, offset: 0.5 });
    expect(captureAnchor(0, spans).page).toBe(0);
    expect(captureAnchor(1e9, spans).page).toBe(2);
  });

  it("restores the anchor after a relayout at another size", () => {
    const before = layout([1000, 1000, 1000]);
    const after = layout([2000, 2000, 2000]);
    const anchor = captureAnchor(1024 + 250, before);
    expect(restoreAnchor(anchor, after)).toBe(2024 + 500);
  });

  it("clamps to the last page when pages disappear", () => {
    const anchor = { page: 5, offset: 0.5 };
    expect(restoreAnchor(anchor, layout([100, 100]))).toBe(124 + 50);
    expect(restoreAnchor(anchor, [])).toBe(0);
  });
});

describe("zoom around a point", () => {
  it("keeps the content under the focus point fixed", () => {
    const before = layout([1000, 1000, 1000]);
    const after = layout([1500, 1500, 1500]);
    const scroll = 800;
    const focus = 300; // content y 1100 -> page 1, offset 0.064
    const next = keepPointFixed(scroll, focus, before, after);
    const contentBefore = captureAnchor(scroll + focus, before);
    expect(captureAnchor(next + focus, after).page).toBe(contentBefore.page);
    expect(captureAnchor(next + focus, after).offset).toBeCloseTo(contentBefore.offset);
  });

  it("works horizontally on a single page span", () => {
    const next = keepPointFixed(0, 200, [{ start: 12, size: 600 }], [{ start: 12, size: 1200 }]);
    expect(next).toBe(12 + (188 / 600) * 1200 - 200);
  });

  it("steps through zoom levels and clamps", () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(1.03, -1)).toBe(1);
    expect(stepZoom(5, 1)).toBe(5);
    expect(stepZoom(0.25, -1)).toBe(0.25);
  });

  it("computes fit-width", () => {
    expect(fitWidthZoom(595 * CSS_UNITS, 595)).toBeCloseTo(1);
    expect(fitWidthZoom(0, 595)).toBe(1);
  });

  it("computes fit-page using the tighter dimension and clamps", () => {
    expect(fitPageZoom(595 * CSS_UNITS, 842 * CSS_UNITS, 595, 842)).toBeCloseTo(1);
    expect(fitPageZoom(1200 * CSS_UNITS, 421 * CSS_UNITS, 595, 842)).toBeCloseTo(0.5);
    expect(fitPageZoom(297.5 * CSS_UNITS, 1684 * CSS_UNITS, 595, 842)).toBeCloseTo(0.5);
    expect(fitPageZoom(10000 * CSS_UNITS, 10000 * CSS_UNITS, 595, 842)).toBe(5);
    expect(fitPageZoom(10 * CSS_UNITS, 10 * CSS_UNITS, 595, 842)).toBe(0.25);
    expect(fitPageZoom(0, 500, 595, 842)).toBe(1);
    expect(fitPageZoom(500, 0, 595, 842)).toBe(1);
    expect(fitPageZoom(500, 500, 0, 842)).toBe(1);
  });
});

describe("misc", () => {
  it("puts a point at a third of the view", () => {
    expect(scrollToShow(1000, 600)).toBe(800);
    expect(scrollToShow(100, 600)).toBe(0);
  });

  it("limits the canvas size", () => {
    expect(canvasRatio(800, 1000, 2)).toBe(2);
    const r = canvasRatio(4000, 6000, 2);
    expect(4000 * 6000 * r * r).toBeCloseTo(16_777_216);
  });
});
