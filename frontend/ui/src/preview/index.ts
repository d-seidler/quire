// CONTRACT (fixed): implemented in wave 2 (task "preview").
// Read-only preview of images and PDFs of the project, shown over the editor area.
import type { Backend } from "../api/backend";
import type { Bus } from "../bus";
import { canvasRatio } from "../viewer/geometry";
import { baseName, fitScale, formatSize, Latest, mimeFor, pageAt, stepZoom, clampZoom } from "./helpers";
import { loadPdf, type PdfLoader, type PreviewPdf, type RenderJob } from "./pdf";
import { t } from "./i18n";
import { getLocale } from "../i18n";
import "./preview.css";

/** File kinds the preview can show (lower-case extensions). */
export const PREVIEW_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "svg", "pdf"] as const;

export interface PreviewHandle {
  relabel(): void;
  /** Loads `path` via backend.readBinary and shows it; replaces a shown file. */
  show(path: string): Promise<void>;
  /** Hides the preview (the editor below becomes visible again). */
  hide(): void;
  /** Path currently shown, or null when hidden. */
  current(): string | null;
  destroy(): void;
}

export function createPreview(container: HTMLElement, backend: Backend, bus: Bus): PreviewHandle {
  return createPreviewWith(container, backend, bus, loadPdf);
}

/** PDF points -> CSS px at 100 %. */
const CSS_UNITS = 96 / 72;
/** Padding around the content inside the scroll area (CSS px, see preview.css). */
const PAD = 16;
/** Fallback size for images without intrinsic size (e.g. SVG without width/height). */
const FALLBACK_W = 300;
const FALLBACK_H = 150;

/** "fit": fill the area; "fit-down": fit but never enlarge; number: factor of 100 %. */
type Zoom = "fit" | "fit-down" | number;

interface Content {
  /** Size in CSS px at 100 % (PDF: widest page and total height do not matter, only the width). */
  width: number;
  height: number;
  /** PDFs fit to width, images to the whole area. */
  fitWidthOnly: boolean;
  apply(scale: number): void;
  onScroll(): void;
  dispose(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(cls: string, text: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", `pv-btn ${cls}`, text);
  b.type = "button";
  b.title = title;
  b.addEventListener("click", onClick);
  return b;
}

/** createPreview with an injectable PDF loader (tests pass a fake; PDF.js does not run in jsdom). */
export function createPreviewWith(
  container: HTMLElement,
  backend: Backend,
  bus: Bus,
  pdfLoader: PdfLoader,
): PreviewHandle {
  container.hidden = true;
  container.tabIndex = -1;
  container.classList.add("pv");

  const name = el("span", "pv-name");
  const size = el("span", "pv-meta");
  const info = el("span", "pv-meta");
  const zoomLabel = el("span", "pv-zoom");
  const zoomOut = button("pv-zoom-out", "−", t("zoomOut"), () => setZoom(stepZoom(effectiveScale(), -1)));
  const zoomIn = button("pv-zoom-in", "+", t("zoomIn"), () => setZoom(stepZoom(effectiveScale(), 1)));
  const fit = button("pv-fit", t("fit"), t("fitTitle"), () => setZoom("fit"));
  const actual = button("pv-actual", t("percent", { value: 100 }), t("actual"), () => setZoom(1));
  const close = button("pv-close", "✕", t("close"), () => handle.hide());
  const header = el("div", "pv-header");
  header.append(name, size, info, el("span", "pv-spacer"), zoomOut, zoomLabel, zoomIn, fit, actual, close);
  const scroller = el("div", "pv-scroller");
  const stage = el("div", "pv-stage");
  scroller.append(stage);
  container.replaceChildren(header, scroller);

  const latest = new Latest();
  let shown: string | null = null;
  let content: Content | null = null;
  let bytesShown = 0;
  let labelInfo = () => "";
  let zoom: Zoom = "fit-down";

  function effectiveScale(): number {
    if (typeof zoom === "number") return zoom;
    if (!content) return 1;
    const areaW = scroller.clientWidth - 2 * PAD - 1;
    const areaH = content.fitWidthOnly ? Infinity : scroller.clientHeight - 2 * PAD - 1;
    return clampZoom(fitScale(content.width, content.height, areaW, areaH, zoom === "fit"));
  }

  /** Applies the current zoom, keeping the point in the middle of the view in place. */
  function relayout() {
    if (!content) return;
    const fx = (scroller.scrollLeft + scroller.clientWidth / 2) / (scroller.scrollWidth || 1);
    const fy = (scroller.scrollTop + scroller.clientHeight / 2) / (scroller.scrollHeight || 1);
    const s = effectiveScale();
    content.apply(s);
    zoomLabel.textContent = t("percent", { value: Math.round(s * 100) });
    scroller.scrollLeft = fx * scroller.scrollWidth - scroller.clientWidth / 2;
    scroller.scrollTop = fy * scroller.scrollHeight - scroller.clientHeight / 2;
    content.onScroll();
  }

  function setZoom(z: Zoom) {
    zoom = typeof z === "number" ? clampZoom(z) : z;
    relayout();
  }

  function clear() {
    content?.dispose();
    content = null;
    stage.replaceChildren();
    labelInfo = () => "";
    info.textContent = "";
  }

  function fail(path: string, err: unknown) {
    clear();
    shown = null;
    container.hidden = true;
    const msg = err instanceof Error ? err.message : String(err);
    bus.emit("status", { text: t("error", { name: baseName(path), error: msg }), kind: "error" });
  }

  function mount(path: string, bytes: number, make: () => Content, mode: Zoom) {
    clear();
    content = make();
    shown = path;
    zoom = mode;
    name.textContent = baseName(path);
    name.title = path;
    bytesShown = bytes;
    size.textContent = formatSize(bytes, getLocale());
    container.hidden = false;
    scroller.scrollTop = scroller.scrollLeft = 0;
    relayout();
    if (!container.contains(document.activeElement)) container.focus({ preventScroll: true });
  }

  // ---- images ---------------------------------------------------------

  function imageContent(path: string, data: ArrayBuffer, mime: string): Content {
    const url = URL.createObjectURL(new Blob([data], { type: mime }));
    const img = el("img", "pv-image");
    img.alt = baseName(path);
    img.draggable = false;
    img.style.visibility = "hidden";
    const c: Content = {
      width: FALLBACK_W,
      height: FALLBACK_H,
      fitWidthOnly: false,
      apply(scale) {
        img.style.width = `${c.width * scale}px`;
        img.style.height = `${c.height * scale}px`;
      },
      onScroll() {},
      dispose() {
        img.onload = img.onerror = null;
        img.removeAttribute("src");
        URL.revokeObjectURL(url);
      },
    };
    img.onload = () => {
      if (content !== c) return;
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (w > 0 && h > 0) {
        c.width = w;
        c.height = h;
        labelInfo = () => `${w} × ${h} px`;
      } else labelInfo = () => t("noSize");
      info.textContent = labelInfo();
      img.style.visibility = "";
      relayout();
    };
    img.onerror = () => {
      if (content === c) fail(path, new Error(t("imageError")));
    };
    img.src = url;
    stage.append(img);
    return c;
  }

  // ---- PDFs -----------------------------------------------------------

  function pdfContent(pdf: PreviewPdf): Content {
    interface PageView {
      div: HTMLDivElement;
      canvas: HTMLCanvasElement | null;
      job: RenderJob | null;
      /** Scale the canvas shows / is being rendered at. */
      shown: number;
      pending: number;
    }
    const n = pdf.pages.length;
    const views: PageView[] = pdf.pages.map((_, i) => {
      const div = el("div", "pv-page");
      div.dataset.page = String(i);
      return { div, canvas: null, job: null, shown: 0, pending: 0 };
    });
    const pagesBox = el("div", "pv-pages");
    pagesBox.append(...views.map((v) => v.div));
    const indicator = el("div", "pv-indicator");
    stage.append(pagesBox);
    container.append(indicator);
    let scale = 1;
    const visible = new Set<number>();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const release = (v: PageView) => {
      v.job?.cancel();
      v.job = null;
      v.pending = 0;
      if (v.canvas) {
        v.canvas.width = v.canvas.height = 0;
        v.canvas.remove();
        v.canvas = null;
      }
      v.shown = 0;
    };

    async function render(i: number) {
      const v = views[i];
      const s = scale;
      if (v.shown === s || v.pending === s) return;
      v.job?.cancel();
      v.pending = s;
      const canvas = el("canvas", "pv-canvas");
      const job = pdf.pages[i].render(canvas, s * CSS_UNITS, canvasRatio(
        pdf.pages[i].width * s * CSS_UNITS,
        pdf.pages[i].height * s * CSS_UNITS,
        window.devicePixelRatio || 1,
      ));
      v.job = job;
      try {
        await job.promise;
      } catch (err) {
        if (v.job === job && (err as { name?: string })?.name !== "RenderingCancelledException") {
          console.error("Preview: PDF page", i + 1, err);
        }
        return;
      }
      if (v.job !== job) return;
      v.job = null;
      v.pending = 0;
      // Swap in one step: the old (stretched) canvas stays until the new one is ready.
      if (v.canvas) {
        v.canvas.replaceWith(canvas);
        v.canvas.width = v.canvas.height = 0;
      } else v.div.append(canvas);
      v.canvas = canvas;
      v.shown = s;
    }

    function renderNeeded() {
      const needed = new Set<number>();
      for (const i of visible) for (const j of [i - 1, i, i + 1]) if (j >= 0 && j < n) needed.add(j);
      views.forEach((v, i) => {
        if (needed.has(i)) void render(i);
        else if (v.canvas || v.job) release(v);
      });
    }

    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(renderNeeded, 50);
    };

    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(
            (entries) => {
              for (const e of entries) {
                const i = Number((e.target as HTMLElement).dataset.page);
                if (e.isIntersecting) visible.add(i);
                else visible.delete(i);
              }
              schedule();
            },
            { root: scroller },
          );
    for (const v of views) observer?.observe(v.div);

    labelInfo = () => t("pages", { count: n });
    info.textContent = labelInfo();
    return {
      width: Math.max(...pdf.pages.map((p) => p.width)) * CSS_UNITS,
      height: Math.max(...pdf.pages.map((p) => p.height)) * CSS_UNITS,
      fitWidthOnly: true,
      apply(s) {
        scale = s;
        views.forEach((v, i) => {
          v.div.style.width = `${pdf.pages[i].width * s * CSS_UNITS}px`;
          v.div.style.height = `${pdf.pages[i].height * s * CSS_UNITS}px`;
        });
        schedule();
      },
      onScroll() {
        const y = scroller.scrollTop + scroller.clientHeight / 2;
        const tops = views.map((v) => v.div.offsetTop);
        const heights = views.map((v) => v.div.offsetHeight);
        indicator.textContent = t("page", { page: Math.max(0, pageAt(tops, heights, y)) + 1, total: n });
      },
      dispose() {
        clearTimeout(timer);
        observer?.disconnect();
        views.forEach(release);
        indicator.remove();
        pdf.close();
      },
    };
  }

  // ---- events ---------------------------------------------------------

  const ac = new AbortController();
  const opts = { signal: ac.signal };
  scroller.addEventListener("scroll", () => content?.onScroll(), opts);
  container.addEventListener(
    "keydown",
    (e) => {
      if (container.hidden) return;
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === "Escape") handle.hide();
      else if (mod && (e.key === "+" || e.key === "=")) setZoom(stepZoom(effectiveScale(), 1));
      else if (mod && e.key === "-") setZoom(stepZoom(effectiveScale(), -1));
      else if (mod && e.key === "0") setZoom("fit");
      else return;
      e.preventDefault();
      e.stopPropagation();
    },
    opts,
  );
  scroller.addEventListener(
    "wheel",
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || !content) return;
      e.preventDefault();
      // Pixel deltas from trackpads are small and many, mouse wheels big and few.
      const delta = e.deltaMode === 0 ? e.deltaY : e.deltaY * 40;
      setZoom(effectiveScale() * Math.exp(-delta * 0.01));
    },
    { signal: ac.signal, passive: false },
  );
  const resize =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => {
          if (content && typeof zoom !== "number") relayout();
        });
  resize?.observe(scroller);

  const handle: PreviewHandle = {
    relabel() {
      zoomOut.title = t("zoomOut");
      zoomIn.title = t("zoomIn");
      fit.textContent = t("fit");
      fit.title = t("fitTitle");
      actual.textContent = t("percent", { value: 100 });
      actual.title = t("actual");
      close.title = t("close");
      if (content) {
        size.textContent = formatSize(bytesShown, getLocale());
        zoomLabel.textContent = t("percent", { value: Math.round(effectiveScale() * 100) });
        info.textContent = labelInfo();
        content.onScroll();
      }
    },
    async show(path) {
      const isCurrent = latest.begin();
      const mime = mimeFor(path);
      if (!mime) {
        fail(path, new Error(t("unsupported")));
        return;
      }
      let data: ArrayBuffer;
      try {
        data = await backend.readBinary(path);
      } catch (err) {
        if (isCurrent()) fail(path, err);
        return;
      }
      if (!isCurrent()) return;
      if (mime !== "application/pdf") {
        mount(path, data.byteLength, () => imageContent(path, data, mime), "fit-down");
        return;
      }
      let pdf: PreviewPdf;
      try {
        pdf = await pdfLoader(data);
      } catch (err) {
        if (isCurrent()) fail(path, err);
        return;
      }
      if (!isCurrent()) {
        pdf.close();
        return;
      }
      if (pdf.pages.length === 0) {
        pdf.close();
        fail(path, new Error(t("emptyPdf")));
        return;
      }
      mount(path, data.byteLength, () => pdfContent(pdf), "fit");
    },
    hide() {
      latest.invalidate();
      const hadFocus = container.contains(document.activeElement);
      clear();
      shown = null;
      container.hidden = true;
      if (hadFocus) (document.activeElement as HTMLElement | null)?.blur();
    },
    current: () => shown,
    destroy() {
      handle.hide();
      ac.abort();
      resize?.disconnect();
      container.replaceChildren();
    },
  };
  return handle;
}
