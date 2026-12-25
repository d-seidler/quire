// Client side of the collaboration server: shared documents (Yjs over
// y-websocket), the project room (tree, presence) and the HTTP APIs.
// Without a server (browser mock, tests) documents live only in memory and are
// saved through the Backend (`createLocalDocs`).

import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { WebsocketProvider } from "y-websocket";
import type { Backend } from "../api/backend";
import { createReviewStore, type ReviewStore } from "../review";
import {
  PROJECT_ROOM,
  TEXT_KEY,
  fileRoom,
  type CollabUser,
  type FileDiff,
  type HistoryApi,
  type ShareStatus,
  type TreeEntry,
  type Version,
} from "./types";

/** One text file as a shared Yjs document, reference counted by the editor. */
export interface SharedDoc {
  readonly path: string;
  readonly doc: Y.Doc;
  readonly ytext: Y.Text;
  readonly awareness: Awareness;
  /** Null while the review module is not available. */
  readonly review: ReviewStore | null;
  /** Resolves once the initial content arrived (server) or was read (local). */
  readonly ready: Promise<void>;
  /** True while local changes are not yet persisted (local docs only). */
  pending(): boolean;
  /** Persists pending changes now (local docs); no-op with a server. */
  flush(): Promise<void>;
  /** Content changed on disk (local docs only; with a server the server applies it). */
  applyExternal(text: string): void;
  /** Whether a server keeps this document (false = local fallback). */
  readonly live: boolean;
}

export interface DocProvider {
  /** Opens (or reuses) the document; each open needs one `release`. */
  open(path: string): SharedDoc;
  release(path: string): void;
  /** A file was renamed: open documents move along (local docs) or are reopened. */
  destroy(): void;
}

/** Smallest single change turning `from` into `to` (UTF-16 offsets). */
export function minimalChange(from: string, to: string) {
  let start = 0;
  const max = Math.min(from.length, to.length);
  while (start < max && from.charCodeAt(start) === to.charCodeAt(start)) start++;
  let end = 0;
  while (end < max - start && from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end)) end++;
  return { from: start, to: from.length - end, insert: to.slice(start, to.length - end) };
}

/** Applies `text` to `ytext` as one minimal change with `origin`. */
export function setText(ytext: Y.Text, text: string, origin: unknown) {
  const current = ytext.toString();
  if (current === text) return;
  const c = minimalChange(current, text);
  ytext.doc!.transact(() => {
    if (c.to > c.from) ytext.delete(c.from, c.to - c.from);
    if (c.insert) ytext.insert(c.from, c.insert);
  }, origin);
}

function tryReview(doc: Y.Doc): ReviewStore | null {
  try {
    return createReviewStore(doc);
  } catch {
    return null;
  }
}

/** Origin of changes that come from disk (not recorded as anyone's edit). */
export const EXTERNAL_ORIGIN = { external: true };

export const awarenessUser = (me: CollabUser) => ({
  name: me.name,
  color: me.color,
  colorLight: `${me.color}33`,
  id: me.id,
  kind: me.kind,
});

interface Entry {
  doc: SharedDoc;
  refs: number;
  dispose: () => void;
}

/**
 * Local documents (no server): text saved via `backend.writeFile`, the Yjs
 * state with review data via `backend.writeDocState` (`.quire/collab/`, the
 * same place a cloud server uses). If the file was changed outside Quire, the
 * file wins and is applied as a minimal change, so review anchors survive.
 */
export function createLocalDocs(backend: Backend, me: () => CollabUser, saveDelay = 500): DocProvider {
  const entries = new Map<string, Entry>();

  return {
    open(path) {
      const existing = entries.get(path);
      if (existing) {
        existing.refs++;
        return existing.doc;
      }
      const doc = new Y.Doc();
      const ytext = doc.getText(TEXT_KEY);
      const awareness = new Awareness(doc);
      awareness.setLocalStateField("user", awarenessUser(me()));
      let timer: ReturnType<typeof setTimeout> | null = null;
      let saved = "";
      let loaded = false;
      // Saves in flight and texts this document wrote itself. The file watcher
      // reports every save, often late and with what was on disk at that moment;
      // such an echo of an earlier save must not undo newer edits.
      let saving = 0;
      const ownWrites: string[] = [];
      let queue: Promise<void> = Promise.resolve();
      const save = () => {
        timer = null;
        const run = async () => {
          const text = ytext.toString();
          if (text !== saved) {
            ownWrites.push(text);
            if (ownWrites.length > 20) ownWrites.shift();
            await backend.writeFile(path, text);
            saved = text;
          }
          await backend.writeDocState(path, Y.encodeStateAsUpdate(doc)).catch(() => {});
        };
        saving++;
        const done = queue.then(run).finally(() => saving--);
        queue = done.catch(() => {});
        return done;
      };
      const onUpdate = (_u: Uint8Array, origin: unknown) => {
        if (!loaded) return;
        // Outside changes only need the state saved (the file is already current).
        if (origin === EXTERNAL_ORIGIN && ytext.toString() === saved) {
          if (!timer) timer = setTimeout(() => void save().catch(() => {}), saveDelay);
          return;
        }
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => void save().catch(() => {}), saveDelay);
      };
      doc.on("update", onUpdate);
      const ready = Promise.all([backend.readFile(path), backend.readDocState(path).catch(() => null)]).then(
        ([text, state]) => {
          if (state) {
            try {
              Y.applyUpdate(doc, state, EXTERNAL_ORIGIN);
            } catch {
              /* damaged state: start from the file */
            }
          }
          saved = text;
          setText(ytext, text, EXTERNAL_ORIGIN);
          loaded = true;
        },
      );
      const shared: SharedDoc = {
        path,
        doc,
        ytext,
        awareness,
        review: tryReview(doc),
        ready,
        live: false,
        pending: () => timer !== null && ytext.toString() !== saved,
        async flush() {
          if (timer) clearTimeout(timer);
          timer = null;
          await save();
        },
        applyExternal(text) {
          if (text === ytext.toString()) {
            saved = text;
            ownWrites.length = 0;
            return;
          }
          if (timer || saving > 0) return; // local changes win until saved
          if (ownWrites.includes(text)) return; // late echo of an earlier save
          ownWrites.length = 0;
          saved = text;
          setText(ytext, text, EXTERNAL_ORIGIN);
        },
      };
      entries.set(path, {
        doc: shared,
        refs: 1,
        dispose: () => {
          if (timer) {
            clearTimeout(timer);
            void save().catch(() => {});
          }
          doc.off("update", onUpdate);
          shared.review?.destroy();
          awareness.destroy();
          doc.destroy();
        },
      });
      return shared;
    },
    release(path) {
      const e = entries.get(path);
      if (!e || --e.refs > 0) return;
      entries.delete(path);
      e.dispose();
    },
    destroy() {
      for (const e of entries.values()) e.dispose();
      entries.clear();
    },
  };
}

// ---- server connection ------------------------------------------------------

export interface ProjectRoom {
  doc: Y.Doc;
  awareness: Awareness;
  tree: Y.Map<TreeEntry>;
  meta: Y.Map<unknown>;
  destroy(): void;
}

export interface Collab {
  readonly status: ShareStatus;
  readonly docs: DocProvider;
  readonly project: ProjectRoom;
  readonly history: HistoryApi;
  /** Raw file of the project on the server (guests use it to refresh their copy). */
  fetchFile(path: string): Promise<ArrayBuffer>;
  destroy(): void;
}

const providerParams = (status: ShareStatus) => ({
  token: status.token,
  user: status.me.name,
  color: status.me.color,
});

/** Connects to the server described by `status` (any mode). */
export function connectCollab(status: ShareStatus): Collab {
  const entries = new Map<string, Entry>();
  const params = providerParams(status);

  const projectDoc = new Y.Doc();
  const projectProvider = new WebsocketProvider(status.wsUrl, encodeURIComponent(PROJECT_ROOM), projectDoc, {
    params,
    disableBc: true,
  });
  projectProvider.awareness.setLocalStateField("user", status.me);

  const docs: DocProvider = {
    open(path) {
      const existing = entries.get(path);
      if (existing) {
        existing.refs++;
        return existing.doc;
      }
      const doc = new Y.Doc();
      const ytext = doc.getText(TEXT_KEY);
      const provider = new WebsocketProvider(status.wsUrl, encodeURIComponent(fileRoom(path)), doc, {
        params,
        disableBc: true,
      });
      provider.awareness.setLocalStateField("user", awarenessUser(status.me));
      const ready = new Promise<void>((resolve) => {
        if (provider.synced) resolve();
        else {
          const on = (synced: boolean) => {
            if (!synced) return;
            provider.off("sync", on);
            resolve();
          };
          provider.on("sync", on);
        }
      });
      const shared: SharedDoc = {
        path,
        doc,
        ytext,
        awareness: provider.awareness,
        review: tryReview(doc),
        ready,
        live: true,
        pending: () => false,
        flush: async () => {},
        applyExternal: () => {},
      };
      entries.set(path, {
        doc: shared,
        refs: 1,
        dispose: () => {
          shared.review?.destroy();
          provider.destroy();
          doc.destroy();
        },
      });
      return shared;
    },
    release(path) {
      const e = entries.get(path);
      if (!e || --e.refs > 0) return;
      entries.delete(path);
      e.dispose();
    },
    destroy() {
      for (const e of entries.values()) e.dispose();
      entries.clear();
    },
  };

  const project: ProjectRoom = {
    doc: projectDoc,
    awareness: projectProvider.awareness,
    tree: projectDoc.getMap<TreeEntry>("tree"),
    meta: projectDoc.getMap("meta"),
    destroy: () => {
      projectProvider.destroy();
      projectDoc.destroy();
    },
  };

  return {
    status,
    docs,
    project,
    history: createHistoryApi(status.serverUrl, status.token),
    fetchFile: (path) => http(status.serverUrl, status.token, `/api/file?path=${encodeURIComponent(path)}`).then((r) => r.arrayBuffer()),
    destroy() {
      docs.destroy();
      project.destroy();
    },
  };
}

// ---- HTTP -------------------------------------------------------------------

async function http(base: string, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(base + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      /* no JSON body */
    }
    throw new Error(message);
  }
  return res;
}

const q = (params: Record<string, string | number | undefined>) => {
  const s = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");
  return s ? `?${s}` : "";
};

export function createHistoryApi(base: string, token: string): HistoryApi {
  const get = <T>(path: string) => http(base, token, path).then((r) => r.json() as Promise<T>);
  const post = <T>(path: string, body: unknown) =>
    http(base, token, path, { method: "POST", body: JSON.stringify(body) }).then(async (r) => {
      const text = await r.text();
      return (text ? JSON.parse(text) : null) as T;
    });
  return {
    list: (limit, before) => get<Version[]>(`/api/history${q({ limit, before })}`),
    version: (rev) => get<Version>(`/api/history/version${q({ rev })}`),
    diff: (from, to, path) => get<FileDiff[]>(`/api/history/diff${q({ from, to, path })}`),
    fileAt: async (rev, path) => {
      try {
        return await http(base, token, `/api/history/file${q({ rev, path })}`).then((r) => r.arrayBuffer());
      } catch {
        return null;
      }
    },
    snapshot: (message) => post<Version | null>("/api/history/snapshot", { message }),
    label: (rev, name) => post<void>("/api/history/label", { rev, name }),
    unlabel: (rev, name) => post<void>("/api/history/unlabel", { rev, name }),
    restore: (rev, path) => post<Version | null>("/api/history/restore", { rev, path }),
    note: (author, text) => post<void>("/api/history/note", { author, text }),
  };
}
