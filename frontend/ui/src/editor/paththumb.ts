// Thumbnails for path completions (images and PDFs) in the completion info.

import { t } from "./i18n";
import type { CompletionInfo } from "@codemirror/autocomplete";

const MAX_W = 180;
const MAX_H = 120;

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

const extension = (path: string) => path.slice(path.lastIndexOf(".") + 1).toLowerCase();

export const imageType = (path: string): string | null =>
  path.includes(".") ? (IMAGE_TYPES[extension(path)] ?? null) : null;

export const isPdf = (path: string) => path.includes(".") && extension(path) === "pdf";

/**
 * Resolves a path as written in Typst source against the file it appears in:
 * relative to that file's directory, or to the project root if it starts with
 * `/`. Returns a project path without leading `/`, or null if `..` escapes the
 * root.
 */
export function resolvePath(fromFile: string, path: string): string | null {
  const parts = path.startsWith("/") ? [] : fromFile.split("/").slice(0, -1);
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length > 0 ? parts.join("/") : null;
}

export type ReadBinary = (path: string) => Promise<ArrayBuffer>;

/** Completion info with a thumbnail, or null if the path is neither image nor PDF. */
export function thumbnailInfo(
  resolved: string,
  readBinary: ReadBinary,
  detail: string | null,
): (() => Promise<CompletionInfo>) | null {
  const mime = imageType(resolved);
  if (!mime && !isPdf(resolved)) return null;
  return async () => {
    const dom = document.createElement("div");
    dom.className = "cm-path-thumb";
    let url: string | null = null;
    const destroy = () => {
      if (url) URL.revokeObjectURL(url);
      url = null;
    };
    try {
      const data = await readBinary(resolved);
      if (mime) {
        url = URL.createObjectURL(new Blob([data], { type: mime }));
        const img = document.createElement("img");
        img.alt = resolved;
        img.src = url;
        dom.append(img);
      } else {
        dom.append(...(await pdfThumbnail(data)));
      }
    } catch {
      dom.append(caption(t("noPreview")));
    }
    if (detail) dom.append(caption(detail));
    return { dom, destroy };
  };
}

function caption(text: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "cm-path-thumb-caption";
  el.textContent = text;
  return el;
}

/** Page 1 drawn small, plus the page count. Loads PDF.js only when needed. */
async function pdfThumbnail(data: ArrayBuffer): Promise<HTMLElement[]> {
  const { openPdf, closePdf } = await import("../viewer/pdf");
  const pdf = await openPdf(data);
  try {
    const n = pdf.pages.length;
    const label = caption(t("pdf", { count: n }));
    const page = pdf.pages[0];
    if (!page) return [label];
    const base = page.getViewport({ scale: 1 });
    const ratio = window.devicePixelRatio || 1;
    const scale = Math.min(MAX_W / base.width, MAX_H / base.height);
    const vp = page.getViewport({ scale: scale * ratio });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    canvas.style.width = `${Math.floor(vp.width / ratio)}px`;
    canvas.style.height = `${Math.floor(vp.height / ratio)}px`;
    await page.render({ canvas, viewport: vp }).promise;
    return [canvas, label];
  } finally {
    closePdf(pdf);
  }
}
