// In-memory backend for developing the UI in a normal browser
// (`npm run dev:mock`) and for frontend tests. Behaviour is deliberately
// simple but follows the contract in backend.ts.

import type { Backend } from "./backend";
import { t } from "./i18n";
import type {
  CompileOutcome,
  Diagnostic,
  FileEntry,
  FilesChanged,
  HostRequest,
  PdfPoint,
  Pos,
  ReviewCount,
  SearchHit,
  SearchQuery,
} from "./types";
import { countDocState, openItems } from "../review/summary";

export const MOCK_FILES: Record<string, string> = {
  "main.typ": [
    '#import "vorlage.typ": bericht',
    "#show: bericht",
    "",
    "= Einleitung",
    "Dies ist ein Testdokument mit $E = m c^2$ und einem Verweis auf @fig:messaufbau.",
    "",
    '#include "kapitel/grundlagen.typ"',
    "",
  ].join("\n"),
  "vorlage.typ": "#let bericht(body) = {\n  set page(paper: \"a4\")\n  body\n}\n",
  "kapitel/grundlagen.typ": [
    "= Grundlagen",
    "Ein Linienarray besteht aus $N$ Sensoren im Abstand $d$.",
    "",
    "#figure(rect(width: 4cm, height: 2cm), caption: [Messaufbau]) <fig:messaufbau>",
    "",
  ].join("\n"),
  "bilder/messaufbau.svg":
    '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90" viewBox="0 0 160 90"><rect x="5" y="5" width="150" height="80" fill="#e8eefc" stroke="#2b3082"/><circle cx="45" cy="45" r="18" fill="#2b3082"/><path d="M75 45h60" stroke="#d6453d" stroke-width="4"/></svg>',
  "literatur.bib": "@article{muster2020,\n  title = {Testartikel},\n  author = {Muster, Max},\n  year = {2020},\n}\n",
};

/** Lines per mock page and line height used for fake jump coordinates. */
const LINE_HEIGHT = 14;
const TOP = 72;

export function createMockBackend(initial: Record<string, string> = MOCK_FILES): Backend {
  const disk = new Map(Object.entries(initial));
  const buffers = new Map<string, string>();
  const docStates = new Map<string, Uint8Array>();
  /** Explicitly created (possibly empty) directories. */
  const dirsMade = new Set<string>();
  let main = "main.typ";
  let pdfVersion = 0;
  const compiledCbs = new Set<(o: CompileOutcome) => void>();
  const changedCbs = new Set<(e: FilesChanged) => void>();
  const hostCbs = new Set<(r: HostRequest) => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const text = (path: string) => buffers.get(path) ?? disk.get(path);

  const files = (): FileEntry[] => {
    const dirs = new Set<string>(dirsMade);
    for (const p of [...disk.keys(), ...dirsMade]) {
      const parts = p.split("/");
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    }
    return [
      ...[...dirs].map((path) => ({ path, isDir: true })),
      ...[...disk.keys()].map((path) => ({ path, isDir: false })),
    ].sort((a, b) => a.path.localeCompare(b.path));
  };

  const compileNow = (): CompileOutcome => {
    const diagnostics: Diagnostic[] = [];
    for (const [path] of disk) {
      const t = text(path) ?? "";
      t.split("\n").forEach((line, i) => {
        const col = line.indexOf("#fehler");
        if (col >= 0) {
          diagnostics.push({
            severity: "error",
            message: "unknown variable: fehler",
            path,
            range: { start: { line: i, character: col + 1 }, end: { line: i, character: col + 7 } },
            hints: ["if you meant to display text, escape the hash: \\#fehler"],
          });
        }
      });
    }
    const ok = diagnostics.length === 0;
    if (ok) pdfVersion++;
    return { ok, diagnostics, pdfVersion, pageCount: 1, durationMs: 5 };
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const outcome = compileNow();
      compiledCbs.forEach((cb) => cb(outcome));
    }, 50);
  };

  const under = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
  const exists = (path: string) => files().some((f) => f.path === path);

  const notifyChanged = (paths: string[], structureChanged: boolean) =>
    changedCbs.forEach((cb) => cb({ paths, structureChanged }));

  const matcher = (q: SearchQuery): RegExp => {
    let src = q.regex ? q.pattern : q.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (q.wholeWord) src = `\\b${src}\\b`;
    return new RegExp(src, q.caseSensitive ? "g" : "gi");
  };

  const included = (path: string, q: SearchQuery) =>
    !q.include || path.startsWith(q.include.replace(/\*.*$/, ""));

  return {
    async openProject(_root, m) {
      main = m ?? "main.typ";
      schedule();
      return { root: "/mock/projekt", main, files: files() };
    },
    async setMainFile(path) {
      if (!disk.has(path)) throw new Error(`file not found: ${path}`);
      main = path;
      return compileNow();
    },
    async listFiles() {
      return files();
    },
    async exportPdf() {
      return 1;
    },
    async readBinary(path) {
      if (path.endsWith(".pdf")) {
        const res = await fetch("/mock/sample.pdf");
        if (!res.ok) throw new Error(`${path}: not found`);
        return res.arrayBuffer();
      }
      const t = disk.get(path);
      if (t === undefined) throw new Error(`${path}: not found`);
      return new TextEncoder().encode(t).buffer as ArrayBuffer;
    },
    async readFile(path) {
      const t = disk.get(path);
      if (t === undefined) throw new Error(`${path}: not found`);
      return t;
    },
    async writeFile(path, t) {
      const isNew = !disk.has(path);
      disk.set(path, t);
      buffers.delete(path);
      notifyChanged([path], isNew);
      schedule();
    },
    async updateBuffer(path, t) {
      buffers.set(path, t);
      schedule();
    },
    async readDocState(path) {
      return docStates.get(path) ?? null;
    },
    async writeDocState(path, state) {
      docStates.set(path, state);
    },
    async reviewSummary() {
      const out: ReviewCount[] = [];
      for (const [path, state] of docStates) {
        if (!disk.has(path)) continue;
        const count = countDocState(path, state);
        if (count && openItems(count) > 0) out.push(count);
      }
      return out.sort((a, b) => a.path.localeCompare(b.path));
    },
    async clearBuffer(path) {
      buffers.delete(path);
      schedule();
    },
    async compile() {
      return compileNow();
    },
    async pdf() {
      if (pdfVersion === 0) return null;
      const res = await fetch("/mock/sample.pdf");
      return res.ok ? res.arrayBuffer() : null;
    },
    async jumpFromCursor(_path, pos: Pos): Promise<PdfPoint[]> {
      return [{ page: 0, x: 72, y: TOP + pos.line * LINE_HEIGHT }];
    },
    async jumpFromClick(point) {
      const line = Math.max(0, Math.round((point.y - TOP) / LINE_HEIGHT));
      const lines = (text(main) ?? "").split("\n").length;
      return { kind: "source", location: { path: main, pos: { line: Math.min(line, lines - 1), character: 0 } } };
    },
    async autocomplete(path, pos, explicit) {
      const line = (text(path) ?? "").split("\n")[pos.line] ?? "";
      const before = line.slice(0, pos.character);
      const m = /#(\w*)$/.exec(before);
      if (!m && !explicit) return null;
      const from = { line: pos.line, character: pos.character - (m ? m[1].length : 0) };
      return {
        from,
        items: [
          { label: "figure", kind: "func", apply: "figure(${body}, caption: [${}])", detail: "A figure with an optional caption." },
          { label: "image", kind: "func", apply: 'image("${}")', detail: "A raster or vector graphic." },
          { label: "table", kind: "func", apply: "table(${})", detail: "A table of items." },
          { label: "fig:messaufbau", kind: "label", apply: null, detail: "Abbildung 1" },
        ],
      };
    },
    async search(q) {
      const re = matcher(q);
      const hits: SearchHit[] = [];
      for (const [path] of disk) {
        if (!included(path, q)) continue;
        (text(path) ?? "").split("\n").forEach((lineText, line) => {
          for (const m of lineText.matchAll(re)) {
            const start = m.index ?? 0;
            hits.push({
              path,
              lineText,
              range: { start: { line, character: start }, end: { line, character: start + m[0].length } },
            });
          }
        });
      }
      return hits;
    },
    async replaceAll(q, replacement, paths) {
      const re = matcher(q);
      let replacements = 0;
      const changedPaths: string[] = [];
      for (const [path, t] of disk) {
        if (!included(path, q) || (paths && !paths.includes(path))) continue;
        const count = [...t.matchAll(re)].length;
        if (count === 0) continue;
        disk.set(path, t.replace(re, replacement));
        replacements += count;
        changedPaths.push(path);
      }
      if (changedPaths.length) {
        notifyChanged(changedPaths, false);
        schedule();
      }
      return { filesChanged: changedPaths.length, replacements, changedPaths };
    },
    async createFile(path) {
      if (exists(path)) throw new Error(t("pathExists", { path }));
      disk.set(path, "");
      notifyChanged([path], true);
    },
    async createDir(path) {
      if (exists(path)) throw new Error(t("pathExists", { path }));
      dirsMade.add(path);
      notifyChanged([path], true);
    },
    async renamePath(from, to) {
      if (!exists(from)) throw new Error(t("pathMissing", { path: from }));
      if (to !== from && exists(to)) throw new Error(t("pathExists", { path: to }));
      if (to.startsWith(`${from}/`)) throw new Error(t("moveIntoSelf", { path: from }));
      const move = (p: string) => (p === from ? to : `${to}${p.slice(from.length)}`);
      for (const [p, t] of [...disk]) if (under(p, from)) (disk.delete(p), disk.set(move(p), t));
      for (const p of [...dirsMade]) if (under(p, from)) (dirsMade.delete(p), dirsMade.add(move(p)));
      for (const p of [...buffers.keys()]) if (under(p, from)) buffers.delete(p);
      notifyChanged([from, to], true);
      schedule();
    },
    async trashPath(path) {
      if (!exists(path)) throw new Error(t("pathMissing", { path }));
      for (const p of [...disk.keys()]) if (under(p, path)) disk.delete(p);
      for (const p of [...dirsMade]) if (under(p, path)) dirsMade.delete(p);
      for (const p of [...buffers.keys()]) if (under(p, path)) buffers.delete(p);
      notifyChanged([path], true);
      schedule();
    },
    async updateEditorState() {},
    async hostReply() {},
    async mcpConnection() {
      return null;
    },
    onHostRequest(cb) {
      hostCbs.add(cb);
      return () => hostCbs.delete(cb);
    },
    onCompiled(cb) {
      compiledCbs.add(cb);
      return () => compiledCbs.delete(cb);
    },
    onFilesChanged(cb) {
      changedCbs.add(cb);
      return () => changedCbs.delete(cb);
    },
  };
}
