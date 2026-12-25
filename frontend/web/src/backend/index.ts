// CONTRACT (fixed, wave 3): one open server project in the browser. The project page
// (`../pages/project.ts`) mounts the shared workspace (`@quire/ui/workspace`) with this.
// Implemented in wave 3 by "web-backend"; the page is built in parallel by "workspace" against
// this interface (with its own fake in mock mode).
//
// Server side: crates/quire-server/src/lib.rs (routes, WS rooms, SSE events).
// - Rooms: y-websocket at `ws(s)://<host><api.base>/projects/<id>/ws/<room>`, rooms `project`
//   and `file:<path>` (URL-encoded as one segment), authenticated by the session cookie.
// - Files: `GET /projects/<id>/files`, `GET /projects/<id>/file?path=`, `PUT …/file?path=`
//   (binary upload), `POST …/fs/mkdir|rename|trash`, `POST …/upload` (multipart).
// - History: `/projects/<id>/history…` (same shapes as `HistoryApi` in collab/types.ts).
// - Review index: `GET /projects/<id>/threads?status=&path=`; chat: `GET|POST /projects/<id>/chat`;
//   notifications: `GET /notifications`, `POST /notifications/read`; live: SSE `GET /events?project=`.

import type { Backend, Unsubscribe } from "@quire/ui/api/backend";
import type { CompileOutcome } from "@quire/ui/api/types";
import type { ChatApi } from "@quire/ui/chat";
import type { Collab } from "@quire/ui/collab/client";
import { canEdit, TRACK_CHANGES_KEY, TRACK_CHANGES_OFF } from "@quire/ui/collab/types";
import type { CollabUser, MentionCandidate, Role, TrackChanges } from "@quire/ui/collab/types";
import type { NotifyApi } from "@quire/ui/notify";
import type { ReviewOverviewSource } from "@quire/ui/review/overview";
import type { ApiClient } from "../api/client";
import type { ChatMessage, Notification, Project, ThreadSummary, User } from "../api/types";
import { createCompileClient, type CompileClient } from "../compile/client";
import { projectFiles } from "./files";
import { projectRequests, query } from "./requests";
import { connectRooms, serverRoomBase } from "./rooms";
import { fetchEventStream } from "./sse";

export interface WebProject {
  /** The project as last loaded or pushed by a `project` event. */
  project(): Project;
  /** The signed-in user as a collaborator: id `u:<uuid>`, account name and colour. */
  readonly me: CollabUser;
  /** My role in this project (follows `project` events). */
  role(): Role;

  /**
   * `Backend` for the shared UI. Files over REST; text files' content comes from the open Yjs
   * documents (`updateBuffer` is how the editor reports edits); compile, PDF, jumps and completion
   * in the compile worker. Local-only parts are inert: `readDocState` → null, `writeDocState` and
   * `updateEditorState`/`hostReply` → no-op, `mcpConnection` → null, `onHostRequest` never fires,
   * `exportPdf` throws (the page downloads `pdf()` itself). `onFilesChanged` follows the project
   * room's `tree`. `search`/`replaceAll` run in the browser over the project's text files;
   * `replaceAll` edits through the shared documents so collaborators see it live.
   */
  readonly backend: Backend;
  /** Current compiler entry point and most recent outcome, including the initial compile. */
  compileState?(): { mainFile: string; lastCompile: CompileOutcome | null };
  /** Compiles after loading changed files and reading synchronized editor buffers. */
  compileLive?(): Promise<CompileOutcome>;
  /**
   * Rooms and history of this project, same interface the desktop uses for a cloud project:
   * `status.mode` "remote", `status.role`/`status.me` as above, `serverUrl` = API base,
   * `wsUrl`/`token` as needed by the implementation; `docs`, `project` (tree, meta, presence),
   * `history`, `fetchFile`.
   */
  readonly collab: Collab;

  /** Project members as mention candidates (ids `u:<uuid>`), kept current by events. */
  members(): MentionCandidate[];
  onMembersChange(cb: () => void): Unsubscribe;

  /** Track-changes settings in the project room (`meta.trackChanges`); `set` only for owner/edit. */
  readonly trackChanges: {
    get(): TrackChanges;
    set(next: TrackChanges): void;
    onChange(cb: () => void): Unsubscribe;
  };

  /** Threads of all files from the server's review index; `open` is the page's navigation. */
  overview(open: (path: string, id: string) => void): ReviewOverviewSource;
  /** This project's chat (live messages from the event stream). */
  readonly chat: ChatApi;
  /** The user's notifications across projects (live from the event stream). */
  readonly notify: NotifyApi;

  /** Name, main file, members or my role changed. */
  onProjectChange(cb: (project: Project) => void): Unsubscribe;
  /** I was removed from the project or it was deleted: the page leaves. */
  onRemoved(cb: () => void): Unsubscribe;
  /** Connection state of the rooms and the event stream (for a "reconnecting …" hint). */
  onConnection(cb: (online: boolean) => void): Unsubscribe;

  /** Closes rooms, event stream and worker. */
  destroy(): void;
}

export interface WebProjectOptions {
  accessToken?: string;
  /** For tests: the compile worker client (default: `createCompileClient()`). */
  compile?: () => CompileClient;
  /** For tests: WebSocket implementation for y-websocket (default: the browser's). */
  WebSocket?: typeof WebSocket;
  /** For tests: EventSource implementation (default: the browser's). */
  EventSource?: typeof EventSource;
  /** Debounce of compiles after edits, ms (default 400). */
  compileDelay?: number;
}

function signal<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    subscribe(cb: (value: T) => void) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    emit(value: T) { for (const cb of listeners) cb(value); },
    clear() { listeners.clear(); },
  };
}

/** Loads the project, connects rooms and events, starts the worker and compiles once. */
export async function openWebProject(
  api: ApiClient,
  projectId: string,
  user: User,
  options: WebProjectOptions = {},
): Promise<WebProject> {
  const requests = projectRequests(api, projectId);
  const { base, json } = requests;
  let project = await json<Project>("GET", "");
  const me: CollabUser = { id: `u:${user.id}`, name: user.name, color: user.color, kind: "human" };
  const memberRole = () => project.members.find(member => member.user.id === user.id)?.role ?? "read";
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const projectChange = signal<Project>();
  const membersChange = signal<void>();
  const removed = signal<void>();
  const chat = signal<ChatMessage>();
  const notifications = signal<Notification>();
  const connection = signal<boolean>();
  const reviews = signal<void>();
  const track = signal<void>();
  let reviewTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let streamOnline = false;
  let roomOnline = false;
  let online = false;
  let projectRevision = 0;
  const updateConnection = () => {
    const next = roomOnline && streamOnline;
    if (online === next) return;
    online = next;
    connection.emit(online);
  };
  const reviewChanged = () => {
    clearTimeout(reviewTimer);
    reviewTimer = setTimeout(() => reviews.emit(), 1000);
  };

  const token = options.accessToken;
  const rooms = connectRooms({
    mode: "remote", serverUrl: api.base,
    wsUrl: token === undefined ? `${scheme}//${location.host}${api.base}${base}/ws` : serverRoomBase(api.base, base),
    role: memberRole(), token: token ?? "", me, invites: [], peers: [],
  }, options.WebSocket ?? WebSocket, requests.history, requests.fetchFile, reviewChanged, connected => {
    roomOnline = connected;
    updateConnection();
  });
  const { collab } = rooms;
  function updateProject(next: Project) {
    if (stopped) return;
    projectRevision++;
    project = next;
    collab.status.role = memberRole();
    projectChange.emit(project);
    membersChange.emit();
  }

  const { meta } = collab.project;
  const metaChanged: Parameters<typeof meta.observe>[0] = event => {
    if (event.keysChanged.has(TRACK_CHANGES_KEY)) track.emit();
  };
  let stream: (EventTarget & { close(): void }) | undefined;
  let files: ReturnType<typeof projectFiles> | undefined;
  const streamListeners: [string, EventListener][] = [];
  function listen(type: string, handler: EventListener) {
    stream?.addEventListener(type, handler);
    streamListeners.push([type, handler]);
  }
  function event<T>(type: string, handler: (data: T) => void) {
    listen(type, raw => {
      if (!stopped) handler(JSON.parse((raw as MessageEvent<string>).data) as T);
    });
  }
  function destroy() {
    if (stopped) return;
    stopped = true;
    clearTimeout(reviewTimer);
    for (const [type, handler] of streamListeners) stream?.removeEventListener(type, handler);
    stream?.close();
    meta.unobserve(metaChanged);
    files?.destroy();
    collab.destroy();
    for (const updates of [projectChange, membersChange, removed, chat, notifications, connection, reviews, track]) {
      updates.clear();
    }
  }

  try {
    const worker = options.compile?.() ?? createProjectCompiler(api.base, token);
    files = projectFiles(requests, worker, collab, rooms.lookup, () => project, projectId,
      options.compileDelay ?? 400, async mainFile => {
        const revision = projectRevision;
        const next = await json<Project>("PATCH", "", { mainFile });
        if (revision === projectRevision) updateProject(next);
      });
    meta.observe(metaChanged);
    rooms.onSync(files.treeChanged);
    const streamUrl = `${api.base}/events${query({ project: projectId })}`;
    if (token === undefined) {
      const Source = options.EventSource ?? EventSource;
      stream = new Source(streamUrl, { withCredentials: false });
    } else {
      stream = fetchEventStream(streamUrl, token);
    }
    listen("open", () => { streamOnline = true; updateConnection(); });
    listen("error", () => { streamOnline = false; updateConnection(); });
    event<ChatMessage>("chat", message => { if (message.projectId === projectId) chat.emit(message); });
    event<Notification>("notification", notification => {
      if (notification.projectId === projectId) reviewChanged();
      notifications.emit(notification);
    });
    event<Project>("project", next => { if (next.id === projectId) updateProject(next); });
    event<{ projectId: string }>("removed", data => { if (data.projectId === projectId) removed.emit(); });
    rooms.connect();
    await files.backend.openProject(projectId);
    return {
      project: () => project,
      me,
      role: memberRole,
      backend: files.backend,
      compileState: files.compileState,
      compileLive: files.compileLive,
      collab,
      members: () => project.members.map(({ user }) => ({ id: `u:${user.id}`, name: user.name, color: user.color })),
      onMembersChange: membersChange.subscribe,
      trackChanges: {
        get: () => (meta.get(TRACK_CHANGES_KEY) as TrackChanges | undefined) ?? TRACK_CHANGES_OFF,
        set(next) { if (!stopped && canEdit(memberRole())) meta.set(TRACK_CHANGES_KEY, next); },
        onChange: track.subscribe,
      },
      overview: open => ({
        async list() {
          const threads = await json<ThreadSummary[]>("GET", "/threads?status=all");
          return threads.map(({ author, createdAt, resolvedAt, id, path, text, quote, replyCount, lastActivity }) => ({
            id, path, text, quote, replyCount, lastActivity, time: createdAt, resolved: resolvedAt != null,
            author: { name: author.name, color: author.color },
          }));
        },
        onChange: reviews.subscribe,
        open,
      }),
      chat: {
        list: before => json("GET", `/chat${query({ before, limit: 50 })}`),
        post: body => json("POST", "/chat", { body }),
        onMessage: chat.subscribe,
      },
      notify: {
        list: async () => (await api.fetch("GET", "/notifications?limit=50")).json(),
        async markRead(ids) {
          await api.fetch("POST", "/notifications/read", ids === "all" ? { all: true } : { ids });
        },
        onNotification: notifications.subscribe,
      },
      onProjectChange: projectChange.subscribe,
      onRemoved: removed.subscribe,
      onConnection(cb) {
        const off = connection.subscribe(cb);
        cb(online);
        return off;
      },
      destroy,
    };
  } catch (error) {
    destroy();
    throw error;
  }
}

function createProjectCompiler(apiBase: string, token: string | undefined): CompileClient {
  if (token === undefined) return createCompileClient({ apiBase });
  const worker = new Worker(new URL("./server-compile-worker.ts", import.meta.url), { type: "module" });
  worker.postMessage({ apiBase, token });
  return createCompileClient({ apiBase, worker });
}
