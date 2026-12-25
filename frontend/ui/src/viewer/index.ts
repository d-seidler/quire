// CONTRACT (fixed): implemented in wave 1 (task "viewer").
// PDF.js viewer: lazy page rendering, reload without losing the reading
// position, zoom, forward-search markers and Cmd/Ctrl-click inverse search.
import "./viewer.css";
import type { Backend } from "../api/backend";
import type { PdfPoint } from "../api/types";
import type { Bus } from "../bus";
import { iconLabel } from "../icons";
import {
  CSS_UNITS,
  canvasRatio,
  captureAnchor,
  clampZoom,
  cssToPdfPoint,
  fitPageZoom,
  fitWidthZoom,
  keepPointFixed,
  pdfPointToCss,
  restoreAnchor,
  scrollToShow,
  stepZoom,
  type Span,
} from "./geometry";
import {
  closePdf,
  openPdf,
  RenderingCancelledException,
  TextLayer,
  type LoadedPdf,
  type PageViewport,
  type RenderTask,
} from "./pdf";
import { cssBox, destPoint, pageLinks, Verlauf, type LinkTarget } from "./links";
import { clampPage, isSpanVisible, parsePageInput, pickFocusCssPoint, type TextBox } from "./navigation";
import { createReloader } from "./reloader";
import { t } from "./i18n";
import { getLocale } from "../i18n";
import { openExternal } from "../api/opener";

export type Zoom = number | "fit-width" | "fit-page";

export interface ViewerHandle {
  /** Zoom, fit, source and page controls. Sits above the pages; the app may move it elsewhere. */
  readonly toolbar: HTMLElement;
  relabel(): void;
  /** Loads backend.pdf() and re-renders, keeping scroll position and zoom. */
  reload(pdfVersion: number): Promise<void>;
  /** Scrolls the first point into view and briefly highlights every point. */
  showPoints(points: PdfPoint[]): void;
  setZoom(zoom: Zoom): void;
  /** Scrolls so page `page` (0-based, clamped) starts at the top. Wave 4 (task "viewernav"). */
  goToPage(page: number): void;
  /**
   * The PDF point the user last double-clicked or Cmd/Ctrl-clicked if it is
   * still visible, else the start of the first text line in the upper third
   * of the view (null without PDF). Used by "← Zur Quelle". Wave 4.
   */
  focusPoint(): PdfPoint | null;
  destroy(): void;
}

/** Padding around the page column in px (keep in sync with viewer.css). */
const PAD = 12;
const MARKER_MS = 1500;
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);

interface PageView {
  div: HTMLDivElement;
  canvas: HTMLCanvasElement | null;
  text: HTMLDivElement | null;
  /** Clickable link annotations above the text layer. */
  links: HTMLDivElement | null;
  /** `${generation}:${scale}` of what is on screen / being rendered. */
  shownKey: string | null;
  pendingKey: string | null;
  task: RenderTask | null;
  textLayer: TextLayer | null;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function isCancel(err: unknown): boolean {
  return err instanceof RenderingCancelledException || (err as { name?: string })?.name === "AbortException";
}

export function createViewer(container: HTMLElement, backend: Backend, bus: Bus): ViewerHandle {
  container.replaceChildren();
  container.classList.add("viewer");

  const toolbar = el("div", "viewer-toolbar");
  const zoomOut = el("button", "viewer-btn icon-only", "−");
  const zoomLabel = el("span", "viewer-zoom", "100 %");
  const zoomIn = el("button", "viewer-btn icon-only", "+");
  const fitBtn = el("button", "viewer-btn");
  const fitLabel = iconLabel(fitBtn, "fit-width", { iconOnly: true });
  const fitPageBtn = el("button", "viewer-btn");
  const fitPageLabel = iconLabel(fitPageBtn, "fit-page", { iconOnly: true });
  const sourceBtn = el("button", "viewer-btn viewer-source");
  const sourceLabel = iconLabel(sourceBtn, "source", { iconOnly: true });
  sourceBtn.disabled = true;
  const backBtn = el("button", "viewer-btn viewer-back");
  const backLabel = iconLabel(backBtn, "back", { iconOnly: true });
  backBtn.hidden = true;
  const pageWrap = el("span", "viewer-pageno");
  pageWrap.hidden = true;
  const pageInput = el("input", "viewer-page-input");
  pageInput.type = "text";
  pageInput.inputMode = "numeric";
  pageInput.disabled = true;
  const pageTotal = el("span", "viewer-page-total", "");
  pageWrap.append(pageInput, pageTotal);
  const gap = el("span", "viewer-gap");
  toolbar.append(backBtn, sourceBtn, gap, zoomOut, zoomLabel, zoomIn, fitBtn, fitPageBtn, pageWrap);

  const scroller = el("div", "viewer-scroll");
  scroller.tabIndex = 0;
  const pagesEl = el("div", "viewer-pages");
  const empty = el("div", "viewer-empty");
  scroller.append(pagesEl, empty);
  container.append(toolbar, scroller);

  let pdf: LoadedPdf | null = null;
  let generation = 0;
  let zoom: Zoom = "fit-width";
  let scale = CSS_UNITS; // viewport scale actually used
  let views: PageView[] = [];
  const visible = new Set<number>();
  let destroyed = false;
  let renderTimer: ReturnType<typeof setTimeout> | null = null;
  let renderFrame = 0;
  let lastClickedPoint: PdfPoint | null = null;

  function relabel() {
    zoomOut.title = t("zoomOut");
    zoomIn.title = t("zoomIn");
    fitLabel.textContent = t("width");
    fitBtn.title = t("fitWidth");
    fitPageLabel.textContent = t("page");
    fitPageBtn.title = t("fitPage");
    sourceLabel.textContent = t("source");
    sourceBtn.title = t("sourceTitle");
    backLabel.textContent = t("back");
    empty.textContent = t("empty");
    backBtn.title = t("backTitle", { shortcut: IS_MAC ? "⌘[" : "Alt+←" });
    pageInput.setAttribute("aria-label", t("pageNumber"));
    pagesEl.querySelectorAll<HTMLAnchorElement>(".viewer-link:not([href])").forEach(link => {
      link.title = t("dest");
    });
    updateZoomLabel();
  }
  relabel();

  // ---- layout ---------------------------------------------------------

  const viewport = (i: number, s = scale): PageViewport => pdf!.pages[i].getViewport({ scale: s });

  const ySpans = (): Span[] => views.map((v) => ({ start: v.div.offsetTop, size: v.div.offsetHeight }));
  const xSpan = (i: number): Span[] =>
    views[i] ? [{ start: views[i].div.offsetLeft, size: views[i].div.offsetWidth }] : [];

  function computeScale(): number {
    if (zoom === "fit-width") {
      if (!pdf) return CSS_UNITS;
      const widest = Math.max(...pdf.pages.map((p) => p.getViewport({ scale: 1 }).width));
      // clientWidth excludes a classic scrollbar; -1 avoids rounding into a horizontal one.
      return fitWidthZoom(scroller.clientWidth - 2 * PAD - 1, widest) * CSS_UNITS;
    }
    if (zoom === "fit-page") {
      if (!pdf) return CSS_UNITS;
      const widest = Math.max(...pdf.pages.map((p) => p.getViewport({ scale: 1 }).width));
      const tallest = Math.max(...pdf.pages.map((p) => p.getViewport({ scale: 1 }).height));
      return (
        fitPageZoom(
          scroller.clientWidth - 2 * PAD - 1,
          scroller.clientHeight - 2 * PAD - 1,
          widest,
          tallest,
        ) * CSS_UNITS
      );
    }
    return zoom * CSS_UNITS;
  }

  function updateZoomLabel() {
    zoomLabel.textContent = new Intl.NumberFormat(getLocale(), { style: "percent" })
      .format(scale / CSS_UNITS).replace("\u00a0", " ");
    fitBtn.classList.toggle("active", zoom === "fit-width");
    fitPageBtn.classList.toggle("active", zoom === "fit-page");
  }

  function updatePageLabel(force = false) {
    if (!pdf || views.length === 0) {
      pageWrap.hidden = true;
      pageInput.disabled = true;
      pageInput.value = "";
      pageTotal.textContent = "";
      return;
    }
    pageWrap.hidden = false;
    pageInput.disabled = false;
    pageTotal.textContent = `/ ${views.length}`;
    if (!force && document.activeElement === pageInput) return;
    const { page } = captureAnchor(scroller.scrollTop + scroller.clientHeight / 3, ySpans());
    pageInput.value = String(page + 1);
  }

  /** Sets every page box to its size at the current scale (old canvases stretch along). */
  function sizePages() {
    if (!pdf) return;
    views.forEach((v, i) => {
      const vp = viewport(i);
      v.div.style.width = `${Math.floor(vp.width)}px`;
      v.div.style.height = `${Math.floor(vp.height)}px`;
      v.div.style.setProperty("--total-scale-factor", String(scale));
    });
  }

  /** Relayout at the current zoom, keeping the content at `focus` (px in the scroller) in place. */
  function relayout(focus = { x: scroller.clientWidth / 2, y: scroller.clientHeight / 2 }) {
    if (!pdf || views.length === 0) {
      scale = computeScale();
      updateZoomLabel();
      return;
    }
    const before = ySpans();
    const page = captureAnchor(scroller.scrollTop + focus.y, before).page;
    const beforeX = xSpan(page);
    const newScale = computeScale();
    if (Math.abs(newScale - scale) < 1e-6) return updateZoomLabel();
    scale = newScale;
    sizePages();
    scroller.scrollTop = keepPointFixed(scroller.scrollTop, focus.y, before, ySpans());
    scroller.scrollLeft = keepPointFixed(scroller.scrollLeft, focus.x, beforeX, xSpan(page));
    updateZoomLabel();
    updatePageLabel();
    scheduleRender(120);
  }

  // ---- rendering ------------------------------------------------------

  function cancel(v: PageView) {
    v.task?.cancel();
    v.task = null;
    v.textLayer?.cancel();
    v.textLayer = null;
    v.pendingKey = null;
  }

  function release(v: PageView) {
    cancel(v);
    if (v.canvas) {
      v.canvas.width = v.canvas.height = 0;
      v.canvas.remove();
    }
    v.text?.remove();
    v.links?.remove();
    v.canvas = v.text = v.links = null;
    v.shownKey = null;
  }

  function scheduleRender(delay = 0) {
    if (renderTimer) clearTimeout(renderTimer);
    renderTimer = setTimeout(() => {
      renderTimer = null;
      cancelAnimationFrame(renderFrame);
      renderFrame = requestAnimationFrame(renderNeeded);
    }, delay);
  }

  function renderNeeded() {
    if (!pdf || destroyed) return;
    const needed = new Set<number>();
    for (const i of visible) for (const j of [i - 1, i, i + 1]) if (j >= 0 && j < views.length) needed.add(j);
    views.forEach((v, i) => {
      if (needed.has(i)) void renderPage(i);
      else if (v.canvas || v.task) release(v);
    });
  }

  async function renderPage(i: number) {
    const v = views[i];
    const key = `${generation}:${scale}`;
    if (v.shownKey === key || v.pendingKey === key) return;
    cancel(v);
    v.pendingKey = key;
    const page = pdf!.pages[i];
    const vp = page.getViewport({ scale });
    const ratio = canvasRatio(vp.width, vp.height, window.devicePixelRatio || 1);
    const canvas = el("canvas", "viewer-canvas");
    canvas.width = Math.floor(vp.width * ratio);
    canvas.height = Math.floor(vp.height * ratio);
    const task = page.render({
      canvas,
      viewport: vp,
      transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
    });
    v.task = task;
    try {
      await task.promise;
    } catch (err) {
      if (!isCancel(err)) console.error("PDF page", i + 1, err);
      return;
    }
    if (v.pendingKey !== key) return;
    v.task = null;

    const text = el("div", "textLayer");
    const layer = new TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport: vp });
    v.textLayer = layer;
    try {
      await layer.render();
    } catch (err) {
      if (!isCancel(err)) console.error("PDF text layer", i + 1, err);
      // The canvas is still worth showing without text layer.
    }
    if (v.pendingKey !== key) return;
    v.textLayer = null;

    const links = el("div", "linkLayer");
    try {
      buildLinks(links, await page.getAnnotations({ intent: "display" }), vp);
    } catch (err) {
      console.error("Links", i + 1, err);
    }
    if (v.pendingKey !== key) return;
    v.pendingKey = null;

    // Swap in one step: old canvas and text layer stay until the new ones are ready.
    if (v.canvas) {
      v.canvas.replaceWith(canvas);
      v.canvas.width = v.canvas.height = 0;
    } else v.div.prepend(canvas);
    if (v.text) v.text.replaceWith(text);
    else canvas.after(text);
    if (v.links) v.links.replaceWith(links);
    else text.after(links);
    v.canvas = canvas;
    v.text = text;
    v.links = links;
    v.shownKey = key;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const i = Number((e.target as HTMLElement).dataset.page);
        if (e.isIntersecting) visible.add(i);
        else visible.delete(i);
      }
      scheduleRender();
    },
    { root: scroller },
  );

  // ---- links ----------------------------------------------------------

  const verlauf = new Verlauf();

  function buildLinks(layer: HTMLDivElement, annotations: unknown[], vp: PageViewport) {
    for (const link of pageLinks(annotations as never[])) {
      const a = el("a", "viewer-link");
      const box = cssBox(vp.convertToViewportRectangle(link.rect));
      Object.assign(a.style, {
        left: `${box.left}px`,
        top: `${box.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      });
      if (link.target.kind === "url") {
        a.href = link.target.url;
        a.title = link.target.url;
      } else a.title = t("dest");
      const target = link.target;
      a.addEventListener("click", (e) => {
        // Cmd/Ctrl-Klick bleibt Rückwärtssuche (Handler auf pagesEl).
        if (isMod(e)) return;
        e.preventDefault();
        e.stopPropagation();
        void follow(target);
      });
      layer.append(a);
    }
  }

  async function follow(target: LinkTarget) {
    if (!pdf) return;
    try {
      if (target.kind === "url") {
        await openExternal(target.url);
        return;
      }
      const doc = pdf.doc;
      const dest = typeof target.dest === "string" ? await doc.getDestination(target.dest) : target.dest;
      if (!dest || dest.length === 0) return;
      const ref = dest[0];
      const index =
        typeof ref === "number" ? ref : await doc.getPageIndex(ref as Parameters<typeof doc.getPageIndex>[0]);
      jumpTo(index, destPoint(dest));
    } catch (err) {
      bus.emit("status", { text: t("linkError", { error: err instanceof Error ? err.message : String(err) }), kind: "error" });
    }
  }

  /** Scrolls to a point (PDF user space) on page `i`; remembers the old position. */
  function jumpTo(i: number, point: { x: number | null; y: number | null }) {
    const v = views[i];
    if (!v) return;
    verlauf.push(scroller.scrollTop);
    backBtn.hidden = false;
    let y = 0;
    if (point.y !== null) y = viewport(i).convertToViewportPoint(point.x ?? 0, point.y)[1];
    scroller.scrollTop = Math.max(0, v.div.offsetTop + y - 16);
  }

  function goBack() {
    const top = verlauf.pop();
    if (top !== undefined) scroller.scrollTop = top;
    backBtn.hidden = verlauf.leer;
    updatePageLabel();
  }

  function goToPage(page: number) {
    if (!pdf || views.length === 0 || !Number.isFinite(page)) return;
    jumpTo(clampPage(page, views.length), { x: null, y: null });
    updatePageLabel(true);
  }

  function isPageVisible(page: number): boolean {
    const v = views[page];
    if (!v) return false;
    if (scroller.clientHeight > 0 && v.div.offsetHeight > 0) {
      const vertically = isSpanVisible(
        { start: v.div.offsetTop, size: v.div.offsetHeight },
        scroller.scrollTop,
        scroller.clientHeight,
      );
      if (!vertically) return false;
      if (scroller.clientWidth > 0 && v.div.offsetWidth > 0) {
        return isSpanVisible(
          { start: v.div.offsetLeft, size: v.div.offsetWidth },
          scroller.scrollLeft,
          scroller.clientWidth,
        );
      }
      return true;
    }
    return visible.has(page);
  }

  function focusPoint(): PdfPoint | null {
    if (!pdf || views.length === 0) return null;
    if (lastClickedPoint && lastClickedPoint.page < views.length && isPageVisible(lastClickedPoint.page)) {
      return lastClickedPoint;
    }
    const targetY = scroller.scrollTop + scroller.clientHeight / 3;
    const { page } = captureAnchor(targetY, ySpans());
    const v = views[page];
    const vp = viewport(page);
    const boxes: TextBox[] = [];
    if (v.text) {
      const pageRect = v.div.getBoundingClientRect();
      for (const span of v.text.querySelectorAll<HTMLElement>("span")) {
        if (!span.textContent?.trim()) continue;
        const r = span.getBoundingClientRect();
        boxes.push({
          left: r.left - pageRect.left,
          top: r.top - pageRect.top,
          width: r.width,
          height: r.height,
        });
      }
    }
    const css = pickFocusCssPoint(boxes, targetY - v.div.offsetTop, vp.width, vp.height);
    return cssToPdfPoint(vp, page, css.x, css.y);
  }

  backBtn.addEventListener("click", goBack);

  // ---- reload ---------------------------------------------------------

  function applyPdf(next: LoadedPdf) {
    const old = pdf;
    const hadPages = views.length > 0;
    const anchorY = captureAnchor(scroller.scrollTop, ySpans());
    const anchorPage = anchorY.page;
    const anchorX = captureAnchor(scroller.scrollLeft, xSpan(anchorPage));

    for (const v of views) cancel(v);
    pdf = next;
    generation++;

    // Reuse page elements (and their old canvases) where possible.
    while (views.length > next.pages.length) {
      const v = views.pop()!;
      release(v);
      observer.unobserve(v.div);
      v.div.remove();
      visible.delete(views.length);
    }
    while (views.length < next.pages.length) {
      const div = el("div", "viewer-page");
      div.dataset.page = String(views.length);
      pagesEl.append(div);
      observer.observe(div);
      views.push({ div, canvas: null, text: null, links: null, shownKey: null, pendingKey: null, task: null, textLayer: null });
    }

    empty.hidden = true;
    sourceBtn.disabled = views.length === 0;
    scale = computeScale();
    sizePages();
    if (hadPages) {
      scroller.scrollTop = restoreAnchor(anchorY, ySpans());
      scroller.scrollLeft = restoreAnchor(anchorX, xSpan(Math.min(anchorPage, views.length - 1)));
    }
    updateZoomLabel();
    updatePageLabel();
    scheduleRender();
    if (old) closePdf(old);
  }

  const reloader = createReloader<LoadedPdf>({
    load: async () => {
      const bytes = await backend.pdf();
      return bytes ? openPdf(bytes) : null;
    },
    apply: (next) => applyPdf(next),
    dispose: closePdf,
  });

  // ---- markers --------------------------------------------------------

  function showPoints(points: PdfPoint[]) {
    if (!pdf) return;
    let first = true;
    for (const p of points) {
      const v = views[p.page];
      if (!v) continue;
      const { x, y } = pdfPointToCss(viewport(p.page), p);
      if (first) {
        first = false;
        scroller.scrollTop = scrollToShow(v.div.offsetTop + y, scroller.clientHeight);
        const cx = v.div.offsetLeft + x;
        if (cx < scroller.scrollLeft || cx > scroller.scrollLeft + scroller.clientWidth)
          scroller.scrollLeft = scrollToShow(cx, scroller.clientWidth, 1 / 2);
      }
      const marker = el("div", "viewer-marker");
      marker.style.left = `${x}px`;
      marker.style.top = `${y}px`;
      marker.style.animationDuration = `${MARKER_MS}ms`;
      v.div.append(marker);
      setTimeout(() => marker.remove(), MARKER_MS + 100);
    }
  }

  // ---- input ----------------------------------------------------------

  const isMod = (e: MouseEvent | KeyboardEvent) => (IS_MAC ? e.metaKey : e.ctrlKey);

  function setZoomAt(next: Zoom, focus?: { x: number; y: number }) {
    zoom = next === "fit-width" || next === "fit-page" ? next : clampZoom(next);
    relayout(focus);
  }

  const currentZoom = () => scale / CSS_UNITS;

  zoomOut.addEventListener("click", () => setZoomAt(stepZoom(currentZoom(), -1)));
  zoomIn.addEventListener("click", () => setZoomAt(stepZoom(currentZoom(), 1)));
  fitBtn.addEventListener("click", () => setZoomAt("fit-width"));
  fitPageBtn.addEventListener("click", () => setZoomAt("fit-page"));
  sourceBtn.addEventListener("click", () => {
    const point = focusPoint();
    if (point) bus.emit("pdf-click", { point });
  });

  pageInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const target = parsePageInput(pageInput.value, views.length);
      if (target === null) return;
      goToPage(target);
      scroller.focus({ preventScroll: true });
    } else if (e.key === "Escape") {
      e.preventDefault();
      updatePageLabel(true);
      scroller.focus({ preventScroll: true });
    }
  });
  pageInput.addEventListener("blur", () => updatePageLabel(true));

  container.addEventListener("keydown", (e) => {
    if (isMod(e) && e.altKey && !e.shiftKey && (e.code === "KeyG" || e.key.toLowerCase() === "g")) {
      if (!pdf || views.length === 0) return;
      e.preventDefault();
      pageInput.focus();
      pageInput.select();
    }
  });

  scroller.addEventListener("keydown", (e) => {
    if ((IS_MAC && e.metaKey && e.key === "[") || (!IS_MAC && e.altKey && e.key === "ArrowLeft")) {
      e.preventDefault();
      goBack();
      return;
    }
    if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      if (e.key === "Home" && pdf && views.length > 0) {
        e.preventDefault();
        goToPage(0);
        return;
      }
      if (e.key === "End" && pdf && views.length > 0) {
        e.preventDefault();
        goToPage(views.length - 1);
        return;
      }
    }
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    if (e.key === "+" || e.key === "=") setZoomAt(stepZoom(currentZoom(), 1));
    else if (e.key === "-") setZoomAt(stepZoom(currentZoom(), -1));
    else if (e.key === "0") setZoomAt(1);
    else return;
    e.preventDefault();
  });

  scroller.addEventListener(
    "wheel",
    (e) => {
      // Ctrl+wheel; trackpad pinch arrives as wheel with ctrlKey as well.
      if (!e.ctrlKey || !pdf) return;
      e.preventDefault();
      const rect = scroller.getBoundingClientRect();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const factor = Math.exp(-Math.max(-50, Math.min(50, delta)) * 0.01);
      setZoomAt(currentZoom() * factor, { x: e.clientX - rect.left, y: e.clientY - rect.top });
    },
    { passive: false },
  );

  scroller.addEventListener("scroll", () => {
    updatePageLabel();
  });

  function emitClickAt(pageDiv: HTMLElement, clientX: number, clientY: number) {
    const i = Number(pageDiv.dataset.page);
    const rect = pageDiv.getBoundingClientRect();
    const point = cssToPdfPoint(viewport(i), i, clientX - rect.left, clientY - rect.top);
    lastClickedPoint = point;
    bus.emit("pdf-click", { point });
  }

  // Mod-mousedown would start a text selection; suppress it for inverse search.
  pagesEl.addEventListener("mousedown", (e) => {
    if (isMod(e) && e.button === 0) e.preventDefault();
  });

  pagesEl.addEventListener("click", (e) => {
    if (!isMod(e) || e.button !== 0 || !pdf) return;
    const pageDiv = (e.target as HTMLElement).closest<HTMLElement>(".viewer-page");
    if (!pageDiv) return;
    e.preventDefault();
    emitClickAt(pageDiv, e.clientX, e.clientY);
  });

  pagesEl.addEventListener("dblclick", (e) => {
    if (e.button !== 0 || !pdf) return;
    const target = e.target as HTMLElement;
    if (target.closest(".viewer-link")) return;
    const pageDiv = target.closest<HTMLElement>(".viewer-page");
    if (!pageDiv) return;
    e.preventDefault();
    emitClickAt(pageDiv, e.clientX, e.clientY);
  });

  const resizeObserver = new ResizeObserver(() => {
    if (zoom === "fit-width" || zoom === "fit-page") relayout({ x: 0, y: 0 });
    else scheduleRender();
  });
  resizeObserver.observe(scroller);

  updateZoomLabel();

  return {
    toolbar,
    relabel,
    async reload(version) {
      if (destroyed) return;
      try {
        await reloader.reload(version);
      } catch (err) {
        if (destroyed) return;
        bus.emit("status", { text: t("pdfError", { error: err instanceof Error ? err.message : String(err) }), kind: "error" });
      }
    },
    showPoints,
    setZoom: (z) => setZoomAt(z),
    goToPage,
    focusPoint,
    destroy() {
      destroyed = true;
      reloader.stop();
      observer.disconnect();
      resizeObserver.disconnect();
      if (renderTimer) clearTimeout(renderTimer);
      cancelAnimationFrame(renderFrame);
      for (const v of views) release(v);
      views = [];
      lastClickedPoint = null;
      if (pdf) closePdf(pdf);
      pdf = null;
      container.replaceChildren();
      container.classList.remove("viewer");
    },
  };
}
