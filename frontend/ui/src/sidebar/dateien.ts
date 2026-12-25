// Rules of the project tree: file kinds and icons, what is hidden by default,
// name validation. Pure functions, used by index.ts.

import type { FileEntry } from "../api/types";
import { t } from "./i18n";

export type DateiArt = "ordner" | "typ" | "bib" | "bild" | "pdf" | "daten" | "text" | "schrift" | "sonst";

const ARTEN: Record<string, DateiArt> = {
  typ: "typ",
  bib: "bib",
  png: "bild",
  jpg: "bild",
  jpeg: "bild",
  gif: "bild",
  svg: "bild",
  webp: "bild",
  pdf: "pdf",
  csv: "daten",
  json: "daten",
  yml: "daten",
  yaml: "daten",
  toml: "daten",
  xml: "daten",
  md: "text",
  txt: "text",
  tex: "text",
  otf: "schrift",
  ttf: "schrift",
  woff: "schrift",
  woff2: "schrift",
};

export const endung = (path: string) => {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};
export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

export function dateiArt(entry: FileEntry): DateiArt {
  return entry.isDir ? "ordner" : (ARTEN[endung(entry.path)] ?? "sonst");
}

/**
 * Hidden unless "Ausgeblendete anzeigen" is on:
 * - names starting with `_` or `.` (tool folders like `_werkzeuge`),
 *   and everything below them,
 * - build output: a PDF next to a `.typ` file with the same name (`main.pdf`).
 */
export function istAusgeblendet(path: string, alle: ReadonlySet<string>): boolean {
  if (path.split("/").some((teil) => teil.startsWith("_") || teil.startsWith("."))) return true;
  if (endung(path) === "pdf") {
    const quelle = `${path.slice(0, -4)}.typ`;
    if (alle.has(quelle)) return true;
  }
  return false;
}

/** Error message for a new file/folder name, or null if it is fine. */
export function nameFehler(name: string, vorhanden: ReadonlySet<string>, ziel: string): string | null {
  const n = name.trim();
  if (!n) return t("nameRequired");
  if (n.includes("/") || n.includes("\\")) return t("noSlash");
  if (n === "." || n === "..") return t("invalidName");
  if (/[\u0000-\u001f:*?"<>|]/.test(n)) return t("invalidCharacters");
  if (vorhanden.has(ziel)) return t("duplicateName", { name: n });
  return null;
}

/** Path after renaming/moving `from` to `to`, for paths inside `from` as well. */
export function verschoben(path: string, from: string, to: string): string | null {
  if (path === from) return to;
  if (path.startsWith(`${from}/`)) return to + path.slice(from.length);
  return null;
}

const svg = (inhalt: string) =>
  `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round">${inhalt}</svg>`;
const BLATT = '<path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3"/>';

/** Small inline SVG icon per kind (colour via CSS class `sb-icon-<art>`). */
export const SYMBOLE: Record<DateiArt | "ordner-offen", string> = {
  ordner: svg('<path d="M1.5 3.5h4.5l1.5 1.5h7v8.5h-13z"/>'),
  "ordner-offen": svg('<path d="M1.5 3.5h4.5l1.5 1.5h6v2"/><path d="M1.5 13.5l2-6h11.5l-2 6z"/><path d="M1.5 3.5v10"/>'),
  typ: svg(`${BLATT}<path d="M5.5 8h5M8 8v4.5"/>`),
  bib: svg('<path d="M3 2.5h8.5a1 1 0 0 1 1 1v10H4a1 1 0 0 1-1-1z"/><path d="M3 12.5a1 1 0 0 1 1-1h8.5M6 5h4"/>'),
  bild: svg('<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><circle cx="5.5" cy="6" r="1.2"/><path d="M1.5 12l4-4 3 3 2-2 4 4"/>'),
  pdf: svg(`${BLATT}<path d="M5 10.5h6M5 8h6"/>`),
  daten: svg('<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M1.5 6h13M1.5 9.5h13M6 2.5v11"/>'),
  text: svg(`${BLATT}<path d="M5 7h6M5 9.5h6M5 12h4"/>`),
  schrift: svg('<path d="M4 13.5l4-11 4 11M5.5 9.5h5"/>'),
  sonst: svg(BLATT),
};
