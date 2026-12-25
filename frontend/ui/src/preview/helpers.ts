// Pure helpers of the preview (no DOM, no PDF.js), tested in helpers.test.ts.

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
};

/** Lower-case extension of the last path segment, "" if there is none. */
export function extOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** MIME type for a previewable file, null for anything else. */
export function mimeFor(path: string): string | null {
  return MIME[extOf(path)] ?? null;
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * Scale that fits a `w`×`h` box into an `areaW`×`areaH` area (padding already
 * subtracted). Without `upscale` the result is at most 1. Degenerate sizes give 1.
 */
export function fitScale(w: number, h: number, areaW: number, areaH: number, upscale = true): number {
  if (!(w > 0 && h > 0 && areaW > 0 && areaH > 0)) return 1;
  const s = Math.min(areaW / w, areaH / h);
  return upscale ? s : Math.min(s, 1);
}

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 16;
export const ZOOM_STEP = 1.25;

export function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

/** Next zoom step in direction `dir` (+1 in, -1 out). */
export function stepZoom(z: number, dir: 1 | -1): number {
  return clampZoom(dir > 0 ? z * ZOOM_STEP : z / ZOOM_STEP);
}

/** "512 B", "12,3 KB", "4,0 MB" (binary units, German decimal comma). */
export function formatSize(bytes: number, locale: "de" | "en" = "de"): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  const amount = v.toFixed(1);
  return `${locale === "de" ? amount.replace(".", ",") : amount} ${units[u]}`;
}

/**
 * Newest call wins: `begin()` returns a check that stays true only while no
 * later `begin()` or `invalidate()` happened.
 */
export class Latest {
  private n = 0;

  begin(): () => boolean {
    const id = ++this.n;
    return () => id === this.n;
  }

  invalidate(): void {
    this.n++;
  }
}

/** Index of the page whose span contains `y` (or the nearest one); -1 for no pages. */
export function pageAt(tops: number[], heights: number[], y: number): number {
  if (tops.length === 0) return -1;
  if (y <= tops[0]) return 0;
  for (let i = 0; i < tops.length; i++) if (y < tops[i] + heights[i]) return i;
  return tops.length - 1;
}
