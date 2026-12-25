import { checkBundles, getLocale, setLocale } from "../i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import type { PdfPoint } from "../api/types";
import { Bus } from "../bus";
import { CSS_UNITS } from "./geometry";

const mockPdfState = vi.hoisted(() => ({
  openPdf: vi.fn(),
  closePdf: vi.fn(),
  spanLeft: 172,
  spanTop: 250,
}));

vi.mock("./pdf", () => ({
  openPdf: mockPdfState.openPdf,
  closePdf: mockPdfState.closePdf,
  RenderingCancelledException: class extends Error {},
  TextLayer: class {
    constructor(private opts: { container: HTMLElement }) {}
    async render() {
      const span = document.createElement("span");
      span.textContent = "Hello";
      this.opts.container.append(span);
    }
    cancel() {}
  },
}));

import { createViewer, type ViewerHandle } from "./index";

function makeViewport(width: number, height: number, scale: number) {
  return {
    width: width * scale,
    height: height * scale,
    viewBox: [0, 0, width, height],
    convertToViewportPoint: (x: number, y: number) => [scale * x, scale * (height - y)],
    convertToPdfPoint: (x: number, y: number) => [x / scale, height - y / scale],
    convertToViewportRectangle: (r: number[]) => [
      scale * r[0],
      scale * (height - r[3]),
      scale * r[2],
      scale * (height - r[1]),
    ],
  };
}

function makeFakePdf(pageCount: number, width = 600, height = 800) {
  return {
    doc: {
      numPages: pageCount,
      getDestination: vi.fn(),
      getPageIndex: vi.fn(),
    },
    pages: Array.from({ length: pageCount }, () => ({
      getViewport: ({ scale }: { scale: number }) => makeViewport(width, height, scale),
      render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
      streamTextContent: () => ({}),
      getAnnotations: async () => [],
    })),
  };
}

function setBox(el: HTMLElement, box: { top?: number; left?: number; width?: number; height?: number }) {
  if (box.top !== undefined) Object.defineProperty(el, "offsetTop", { configurable: true, value: box.top });
  if (box.left !== undefined) Object.defineProperty(el, "offsetLeft", { configurable: true, value: box.left });
  if (box.width !== undefined) Object.defineProperty(el, "offsetWidth", { configurable: true, value: box.width });
  if (box.height !== undefined) Object.defineProperty(el, "offsetHeight", { configurable: true, value: box.height });
  el.getBoundingClientRect = () =>
    ({
      left: box.left ?? 0,
      top: box.top ?? 0,
      width: box.width ?? 0,
      height: box.height ?? 0,
      right: (box.left ?? 0) + (box.width ?? 0),
      bottom: (box.top ?? 0) + (box.height ?? 0),
      x: box.left ?? 0,
      y: box.top ?? 0,
      toJSON: () => {},
    }) as DOMRect;
}

describe("createViewer navigation", () => {
  const originalLocale = getLocale();
  let host: HTMLElement;
  let bus: Bus;
  let viewer: ViewerHandle;
  let clicks: PdfPoint[];
  let ioCallback: IntersectionObserverCallback | null;

  beforeEach(() => {
    setLocale("de");
    clicks = [];
    ioCallback = null;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: IntersectionObserverCallback) {
          ioCallback = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    mockPdfState.openPdf.mockReset();
    mockPdfState.closePdf.mockReset();

    host = document.createElement("div");
    document.body.append(host);
    bus = new Bus();
    bus.on("pdf-click", ({ point }) => clicks.push(point));
    const backend = {
      pdf: vi.fn(async () => new ArrayBuffer(8)),
    } as unknown as Backend;
    viewer = createViewer(host, backend, bus);
  });

  afterEach(() => {
    setLocale(originalLocale);
    viewer.destroy();
    host.remove();
    vi.unstubAllGlobals();
  });

  it("relabels the mounted toolbar and empty state", () => {
    setLocale("en");
    viewer.relabel();
    expect(host.querySelector(".viewer-source")?.textContent).toBe("← Go to source");
    expect(host.querySelector(".viewer-empty")?.textContent).toBe("No PDF yet");
    expect(checkBundles()).toEqual([]);
  });

  function setScrollerSize(viewWidth = 800, viewHeight = 600) {
    const scroller = host.querySelector<HTMLElement>(".viewer-scroll")!;
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: viewWidth });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: viewHeight });
    return scroller;
  }

  function layoutPages(pageWidth = 600, pageHeight = 800) {
    const pages = host.querySelectorAll<HTMLElement>(".viewer-page");
    let y = 12;
    pages.forEach((p) => {
      setBox(p, { top: y, left: 100, width: pageWidth, height: pageHeight });
      y += pageHeight + 12;
    });
    return pages;
  }

  it("disables source button and focusPoint without PDF", () => {
    const sourceBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "← Zur Quelle")!;
    expect(sourceBtn.disabled).toBe(true);
    expect(sourceBtn.title).toBe("Stelle im Quelltext zeigen (Doppelklick ins PDF)");
    expect(viewer.focusPoint()).toBeNull();
    sourceBtn.click();
    expect(clicks).toEqual([]);
  });

  it("supports goToPage with clamping, back history, Home/End, and page input", async () => {
    const scroller = setScrollerSize();
    mockPdfState.openPdf.mockResolvedValueOnce(makeFakePdf(5));
    await viewer.reload(1);
    layoutPages();
    viewer.setZoom(1);

    const input = host.querySelector<HTMLInputElement>(".viewer-page-input")!;
    const total = host.querySelector<HTMLElement>(".viewer-page-total")!;
    const backBtn = host.querySelector<HTMLButtonElement>(".viewer-back")!;
    const sourceBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "← Zur Quelle")!;

    expect(sourceBtn.disabled).toBe(false);
    expect(total.textContent).toBe("/ 5");
    expect(input.value).toBe("1");

    // Enter invalid input -> ignored, Esc -> restores current page
    input.focus();
    input.value = "abc";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(scroller.scrollTop).toBe(0);
    expect(input.value).toBe("abc");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(input.value).toBe("1");

    // Enter valid clamped input -> jumps and pushes to Verlauf
    input.focus();
    input.value = "99";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(input.value).toBe("5");
    expect(backBtn.hidden).toBe(false);

    // Blur restores current page
    input.focus();
    input.value = "oops";
    input.dispatchEvent(new FocusEvent("blur"));
    expect(input.value).toBe("5");

    // Back button returns to previous scrollTop
    backBtn.click();
    expect(scroller.scrollTop).toBe(0);
    expect(backBtn.hidden).toBe(true);

    // Home/End in scroller
    scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(input.value).toBe("5");
    expect(backBtn.hidden).toBe(false);
    scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(scroller.scrollTop).toBe(0);

    // Mod-Alt-g focuses and selects input
    const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);
    const selectSpy = vi.spyOn(input, "select");
    host.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyG",
        key: "©",
        metaKey: isMac,
        ctrlKey: !isMac,
        altKey: true,
        bubbles: true,
      }),
    );
    expect(document.activeElement).toBe(input);
    expect(selectSpy).toHaveBeenCalled();
  });

  it("emits pdf-click on double-click except on link annotations, and updates focusPoint", async () => {
    const scroller = setScrollerSize(800, 600);
    mockPdfState.openPdf.mockResolvedValueOnce(makeFakePdf(3));
    await viewer.reload(1);
    const pages = layoutPages(600 * CSS_UNITS, 800 * CSS_UNITS);
    viewer.setZoom(1);

    const page1 = pages[1];
    // Scroll so page 1 is visible
    scroller.scrollTop = page1.offsetTop;

    const link = document.createElement("a");
    link.className = "viewer-link";
    page1.append(link);

    // Double click on link annotation -> ignored
    link.dispatchEvent(
      new MouseEvent("dblclick", { button: 0, clientX: 200, clientY: page1.offsetTop + 100, bubbles: true }),
    );
    expect(clicks).toEqual([]);

    // Double click on page -> emits pdf-click and becomes focusPoint while page is visible
    page1.dispatchEvent(
      new MouseEvent("dblclick", { button: 0, clientX: 200, clientY: page1.offsetTop + 100, bubbles: true }),
    );
    expect(clicks).toHaveLength(1);
    expect(clicks[0].page).toBe(1);
    expect(viewer.focusPoint()).toEqual(clicks[0]);

    // Scroll far away so page 1 is no longer visible -> falls back to upper third of page 2
    const page2Top = pages[2].offsetTop;
    scroller.scrollTop = page2Top;

    // Without rendered textLayer, fallback is middle of page at 1/3 view height
    const fallback = viewer.focusPoint()!;
    expect(fallback.page).toBe(2);
    expect(fallback.x).toBeCloseTo(300);
    expect(fallback.y).toBeCloseTo(200 / CSS_UNITS);

    // Trigger rendering for page 2 so a textLayer is attached
    ioCallback?.([{ target: pages[2], isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    await new Promise((r) => setTimeout(r, 30));
    const span = pages[2].querySelector<HTMLElement>(".textLayer span")!;
    expect(span).toBeTruthy();
    setBox(span, { left: 172, top: page2Top + 250, width: 80, height: 20 });

    const textPoint = viewer.focusPoint()!;
    expect(textPoint.page).toBe(2);
    expect(textPoint.x).toBeCloseTo(72 / CSS_UNITS);
    expect(textPoint.y).toBeCloseTo(260 / CSS_UNITS);

    // Clicking "← Zur Quelle" emits focusPoint()
    const sourceBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "← Zur Quelle")!;
    sourceBtn.click();
    expect(clicks).toHaveLength(2);
    expect(clicks[1]).toEqual(textPoint);
  });

  it("supports fit-page zoom button and active state", async () => {
    setScrollerSize(1200, 425);
    mockPdfState.openPdf.mockResolvedValueOnce(makeFakePdf(2, 600, 800));
    await viewer.reload(1);
    layoutPages(600, 800);

    const fitWidthBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Breite")!;
    const fitPageBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Seite")!;
    const zoomLabel = host.querySelector<HTMLElement>(".viewer-zoom")!;

    expect(fitWidthBtn.classList.contains("active")).toBe(true);
    expect(fitPageBtn.classList.contains("active")).toBe(false);

    fitPageBtn.click();
    expect(fitWidthBtn.classList.contains("active")).toBe(false);
    expect(fitPageBtn.classList.contains("active")).toBe(true);
    // (425 - 2*12 - 1) = 400 px available height for 800 pt => 400 / (800 * 96/72) = 0.375 -> 38 %
    expect(zoomLabel.textContent).toBe("38 %");
  });
});
