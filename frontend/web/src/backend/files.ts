import type { Backend } from "@quire/ui/api/backend";
import type { CompileOutcome, FileEntry, FilesChanged } from "@quire/ui/api/types";
import type { Collab, SharedDoc } from "@quire/ui/collab/client";
import { canEdit, type TreeEntry } from "@quire/ui/collab/types";
import type { CompileClient } from "../compile/client";
import type { Project, ThreadSummary } from "../api/types";
import type { projectRequests } from "./requests";
import { isTextFile, projectSearch } from "./search";

const MAX_FILE_SIZE = 50 * 1024 * 1024;
const report = (error: unknown) => console.warn("Could not update the project compiler", error);

export function projectFiles(
  requests: ReturnType<typeof projectRequests>,
  worker: CompileClient,
  collab: Collab,
  lookup: (path: string) => SharedDoc | undefined,
  project: () => Project,
  projectId: string,
  compileDelay: number,
  patchMain: (path: string) => Promise<void>,
) {
  const { request, json, file, fetchFile } = requests;
  const { tree } = collab.project;
  let entries = new Map<string, TreeEntry>();
  const loads = new Map<string, Promise<void>>();
  const compiled = new Set<(outcome: CompileOutcome) => void>();
  const changed = new Set<(event: FilesChanged) => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let roomTree = false;
  let opening = false;
  let initialized = false;
  let mainFile = "main.typ";
  let lastCompile: CompileOutcome | null = null;
  /** Open shared documents whose initial content arrived. */
  const synced = new WeakSet<SharedDoc>();

  const files = (): FileEntry[] => [...entries.values()]
    .map(({ path, isDir }) => ({ path, isDir }))
    .sort((a, b) => a.path.localeCompare(b.path));

  async function compile() {
    clearTimeout(timer);
    timer = undefined;
    const outcome = await worker.compile();
    lastCompile = outcome;
    if (!stopped) for (const cb of compiled) cb(outcome);
    return outcome;
  }

  function schedule() {
    if (stopped || opening || !initialized) return;
    clearTimeout(timer);
    timer = setTimeout(() => void compile().catch(error => { if (!stopped) report(error); }), compileDelay);
  }

  async function openText(path: string) {
    const doc = lookup(path);
    if (!doc) return undefined;
    await doc.ready;
    return lookup(path) === doc ? doc.ytext.toString() : undefined;
  }

  const readFile = async (path: string) => (await openText(path)) ?? (await request("GET", file(path))).text();

  function load(path: string, entry?: TreeEntry, force = false) {
    if (stopped) return Promise.resolve();
    if (entry && entry.size > MAX_FILE_SIZE) {
      loads.delete(path);
      console.warn(`Skipping ${path}: exceeds the compiler's 50 MB file limit`);
      worker.remove(path);
      schedule();
      return Promise.resolve();
    }
    const doc = force ? undefined : lookup(path);
    if (doc) {
      // An open document is the newer source; until it synced, `docs.open` below hands it over.
      if (synced.has(doc)) setBuffer(path, doc.ytext.toString());
      return Promise.resolve();
    }
    const text = isTextFile(path);
    const job: Promise<void> = Promise.resolve().then(async () => {
      try {
        const response = await request("GET", file(path));
        const content = text ? await response.text() : await response.arrayBuffer();
        if (stopped || loads.get(path) !== job || (!force && lookup(path))) return;
        if (typeof content === "string") worker.setText(path, content);
        else worker.setBinary(path, content);
        schedule();
      } catch (error) {
        if (!stopped && loads.get(path) === job) throw error;
      } finally {
        if (loads.get(path) === job) loads.delete(path);
      }
    });
    loads.set(path, job);
    return job;
  }

  function reconcile(next: Map<string, TreeEntry>) {
    const previous = entries;
    entries = next;
    const paths = new Set<string>();
    const jobs: Promise<void>[] = [];
    let structureChanged = false;
    for (const [path, old] of previous) {
      if (next.get(path)?.isDir === old.isDir) continue;
      paths.add(path);
      structureChanged = true;
      loads.delete(path);
      if (!old.isDir) {
        worker.remove(path);
        schedule();
      }
    }
    for (const [path, entry] of next) {
      const old = previous.get(path);
      const added = !old || old.isDir !== entry.isDir;
      if (!added && old.size === entry.size && old.mtime === entry.mtime) continue;
      paths.add(path);
      structureChanged ||= added;
      // A path that came back (e.g. the room's tree was replaced) is reloaded even while open.
      if (!entry.isDir && (added || !lookup(path))) jobs.push(load(path, entry));
    }
    if (paths.size && initialized) {
      for (const cb of changed) cb({ paths: [...paths], structureChanged });
    }
    return Promise.all(jobs);
  }

  function treeChanged() {
    roomTree = true;
    void reconcile(new Map(tree.entries())).catch(report);
  }
  tree.observe(treeChanged);

  function setBuffer(path: string, text: string) {
    if (stopped) return;
    loads.delete(path);
    worker.setText(path, text);
    schedule();
  }

  // An open shared document replaces the disk file in the compiler (`load` skips it), and the
  // editor reports only edits. Hand over its content once it arrived, or the first compile after
  // opening a project sees a stale or empty file until somebody types.
  const { docs } = collab;
  const openDoc = docs.open.bind(docs);
  docs.open = (path) => {
    const doc = openDoc(path);
    void doc.ready.then(() => {
      synced.add(doc);
      if (!stopped && lookup(path) === doc) setBuffer(path, doc.ytext.toString());
    });
    return doc;
  };

  const backend: Backend = {
    async openProject(_root, main) {
      opening = true;
      try {
        const disk = await json<TreeEntry[]>("GET", "/files");
        if (!roomTree) await reconcile(new Map(disk.map(entry => [entry.path, entry])));
        while (loads.size) await Promise.all(loads.values());
        const info = files();
        const selected = main ?? project().mainFile
          ?? info.find(entry => !entry.isDir && /\.typ$/i.test(entry.path))?.path ?? "main.typ";
        worker.setMain(selected);
        mainFile = selected;
        initialized = true;
        opening = false;
        await compile();
        return { root: projectId, main: selected, files: info };
      } finally {
        opening = false;
      }
    },
    async setMainFile(path) {
      if (canEdit(collab.status.role)) await patchMain(path);
      worker.setMain(path);
      mainFile = path;
      return compile();
    },
    listFiles: async () => files(),
    readFile,
    async readBinary(path) {
      const text = await openText(path);
      return text === undefined ? fetchFile(path) : new TextEncoder().encode(text).buffer;
    },
    async writeFile(path, text) {
      await request("PUT", file(path), text);
      if (!lookup(path)) setBuffer(path, text);
      else schedule();
    },
    async updateBuffer(path, text) {
      setBuffer(path, text);
    },
    async clearBuffer(path) {
      await load(path, entries.get(path), true);
    },
    compile,
    pdf: () => worker.pdf(),
    jumpFromCursor: (path, pos) => worker.jumpFromCursor(path, pos),
    jumpFromClick: point => worker.jumpFromClick(point),
    autocomplete: (path, pos, explicit) => worker.autocomplete(path, pos, explicit),
    ...projectSearch(files, readFile, collab.docs, () => !stopped && canEdit(collab.status.role), setBuffer),
    async createFile(path) {
      if (entries.has(path)) throw new Error(`File already exists: ${path}`);
      await request("PUT", file(path), "");
    },
    async createDir(path) { await request("POST", "/fs/mkdir", { path }); },
    async uploadFiles(dir, list) {
      const form = new FormData();
      form.append("dir", dir);
      for (const { path, data } of list) form.append("files", data, path);
      await request("POST", "/upload", form);
    },
    async renamePath(from, to) { await request("POST", "/fs/rename", { from, to }); },
    async trashPath(path) { await request("POST", "/fs/trash", { path }); },
    async reviewSummary() {
      const counts = new Map<string, number>();
      for (const { path } of await json<ThreadSummary[]>("GET", "/threads?status=open")) {
        counts.set(path, (counts.get(path) ?? 0) + 1);
      }
      return [...counts].map(([path, comments]) => ({ path, comments, suggestions: 0, ai: 0 }));
    },
    readDocState: async () => null,
    writeDocState: async () => {},
    updateEditorState: async () => {},
    hostReply: async () => {},
    mcpConnection: async () => null,
    onHostRequest: () => () => {},
    exportPdf: async () => { throw new Error("Export to a local path is unavailable in the browser. Download the PDF instead."); },
    onCompiled(cb) {
      compiled.add(cb);
      return () => { compiled.delete(cb); };
    },
    onFilesChanged(cb) {
      changed.add(cb);
      return () => { changed.delete(cb); };
    },
  };
  return {
    backend,
    compileState: () => ({ mainFile, lastCompile }),
    async compileLive() {
      while (loads.size) await Promise.all(loads.values());
      for (const { path, isDir } of files()) {
        if (isDir) continue;
        const doc = lookup(path);
        if (doc && synced.has(doc)) setBuffer(path, doc.ytext.toString());
      }
      return compile();
    },
    treeChanged,
    destroy() {
      stopped = true;
      docs.open = openDoc;
      tree.unobserve(treeChanged);
      clearTimeout(timer);
      loads.clear();
      compiled.clear();
      changed.clear();
      worker.dispose();
    },
  };
}
