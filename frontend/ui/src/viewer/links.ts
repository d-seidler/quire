// Link annotations of a PDF page (references, outline entries, citations, URLs).
// Pure helpers here; the DOM layer lives in index.ts.

/** Minimal shape of a PDF.js link annotation (`page.getAnnotations()`). */
export interface RawAnnotation {
  subtype?: string;
  rect?: number[];
  url?: string;
  unsafeUrl?: string;
  dest?: unknown;
}

export type LinkTarget =
  | { kind: "url"; url: string }
  /** Explicit or named destination, resolved later via the document. */
  | { kind: "dest"; dest: string | unknown[] };

export interface PageLink {
  /** PDF user-space rectangle [x1, y1, x2, y2]. */
  rect: [number, number, number, number];
  target: LinkTarget;
}

/** URL schemes a document link may point to (the PDF comes from any project member). */
const SAFE_URL = /^(https?|mailto):/i;

/** Link annotations with a usable target; URLs with other schemes (`javascript:`, `file:`) are dropped. */
export function pageLinks(annotations: RawAnnotation[]): PageLink[] {
  const out: PageLink[] = [];
  for (const a of annotations) {
    if (a.subtype !== "Link" || !a.rect || a.rect.length !== 4) continue;
    const rect = a.rect as [number, number, number, number];
    const url = (a.url ?? a.unsafeUrl)?.trim();
    if (url) {
      if (SAFE_URL.test(url)) out.push({ rect, target: { kind: "url", url } });
    }
    else if (typeof a.dest === "string" || Array.isArray(a.dest)) out.push({ rect, target: { kind: "dest", dest: a.dest } });
  }
  return out;
}

/** CSS box of a PDF rectangle, given `convertToViewportRectangle` of the page viewport. */
export function cssBox(converted: number[]): { left: number; top: number; width: number; height: number } {
  const [x1, y1, x2, y2] = converted;
  return {
    left: Math.min(x1, x2),
    top: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  };
}

/**
 * Point of an explicit destination `[pageRef, {name}, ...args]` in PDF user space.
 * Returns `null` coordinates when the destination only names the page (Fit, FitB).
 */
export function destPoint(dest: unknown[]): { x: number | null; y: number | null } {
  const kind = (dest[1] as { name?: string } | undefined)?.name;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  switch (kind) {
    case "XYZ":
      return { x: num(dest[2]), y: num(dest[3]) };
    case "FitH":
    case "FitBH":
      return { x: null, y: num(dest[2]) };
    case "FitR":
      return { x: num(dest[2]), y: num(dest[5]) };
    default:
      return { x: null, y: null };
  }
}

/** Back stack of scroll positions for "Zurück" after following an internal link. */
export class Verlauf {
  private stapel: number[] = [];
  constructor(private max = 50) {}
  push(scrollTop: number) {
    this.stapel.push(scrollTop);
    if (this.stapel.length > this.max) this.stapel.shift();
  }
  pop(): number | undefined {
    return this.stapel.pop();
  }
  get leer() {
    return this.stapel.length === 0;
  }
  clear() {
    this.stapel = [];
  }
}
