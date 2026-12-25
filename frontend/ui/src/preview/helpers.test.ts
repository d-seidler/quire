import { describe, expect, it, vi } from "vitest";
import { PREVIEW_EXTENSIONS } from "./index";
import { baseName, clampZoom, extOf, fitScale, formatSize, Latest, MAX_ZOOM, mimeFor, pageAt, stepZoom } from "./helpers";

// PDF.js does not load in jsdom (no DOMMatrix).
vi.mock("../viewer/pdf", () => ({ openPdf: vi.fn(), closePdf: vi.fn() }));

describe("mimeFor", () => {
  it("knows every previewable extension", () => {
    for (const ext of PREVIEW_EXTENSIONS) expect(mimeFor(`a/b.${ext}`)).not.toBeNull();
  });

  it("maps extensions case-insensitively", () => {
    expect(mimeFor("bilder/messaufbau.svg")).toBe("image/svg+xml");
    expect(mimeFor("Foto.JPG")).toBe("image/jpeg");
    expect(mimeFor("x.jpeg")).toBe("image/jpeg");
    expect(mimeFor("plots/tikz_plots.pdf")).toBe("application/pdf");
  });

  it("rejects unknown and missing extensions", () => {
    expect(mimeFor("main.typ")).toBeNull();
    expect(mimeFor("ordner.svg/README")).toBeNull();
    expect(mimeFor(".png")).toBeNull();
  });

  it("splits names and extensions", () => {
    expect(extOf("a.b/c.tar.GZ")).toBe("gz");
    expect(baseName("bilder/messaufbau.svg")).toBe("messaufbau.svg");
    expect(baseName("x.png")).toBe("x.png");
  });
});

describe("fitScale", () => {
  it("fits by the tighter side", () => {
    expect(fitScale(200, 100, 100, 100)).toBe(0.5);
    expect(fitScale(100, 400, 1000, 200)).toBe(0.5);
  });

  it("enlarges only when asked", () => {
    expect(fitScale(50, 50, 200, 100)).toBe(2);
    expect(fitScale(50, 50, 200, 100, false)).toBe(1);
    expect(fitScale(400, 50, 200, 100, false)).toBe(0.5);
  });

  it("fits to width with an unbounded height", () => {
    expect(fitScale(600, 800, 300, Infinity)).toBe(0.5);
  });

  it("returns 1 for degenerate sizes", () => {
    expect(fitScale(0, 10, 100, 100)).toBe(1);
    expect(fitScale(10, 10, 0, 100)).toBe(1);
    expect(fitScale(10, 10, -5, 100)).toBe(1);
  });
});

describe("zoom steps", () => {
  it("steps and clamps", () => {
    expect(stepZoom(1, 1)).toBe(1.25);
    expect(stepZoom(1.25, -1)).toBe(1);
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(clampZoom(0)).toBeGreaterThan(0);
  });
});

describe("formatSize", () => {
  it("uses binary units and a decimal comma", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(1536)).toBe("1,5 KB");
    expect(formatSize(4 * 1024 * 1024)).toBe("4,0 MB");
  });
});

describe("Latest", () => {
  it("lets only the newest call win", () => {
    const l = new Latest();
    const a = l.begin();
    expect(a()).toBe(true);
    const b = l.begin();
    expect(a()).toBe(false);
    expect(b()).toBe(true);
    l.invalidate();
    expect(b()).toBe(false);
  });
});

describe("pageAt", () => {
  it("finds the page under a y position", () => {
    const tops = [0, 110, 220];
    const heights = [100, 100, 100];
    expect(pageAt(tops, heights, 50)).toBe(0);
    expect(pageAt(tops, heights, 105)).toBe(1);
    expect(pageAt(tops, heights, 999)).toBe(2);
    expect(pageAt([], [], 0)).toBe(-1);
  });
});
