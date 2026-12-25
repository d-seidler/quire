// In-memory `WebProject` for mode "mock" (screenshots, `vite --mode mock`) and tests: the mock
// backend with local documents, two members, a chat history, notifications, a comment thread
// with a reply and @mentions, one suggestion, track changes and the review overview.

import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import type { Backend } from "@quire/ui/api/backend";
import { createMockBackend, MOCK_FILES } from "@quire/ui/api/mock";
import type { ChatApi, ChatMessage } from "@quire/ui/chat";
import { createLocalDocs, type Collab, type ProjectRoom } from "@quire/ui/collab/client";
import {
  TEXT_KEY,
  TRACK_CHANGES_OFF,
  type CollabUser,
  type HistoryApi,
  type MentionCandidate,
  type ShareStatus,
  type TrackChanges,
  type TreeEntry,
  type Version,
} from "@quire/ui/collab/types";
import type { Notification, NotifyApi } from "@quire/ui/notify";
import { createReviewStore } from "@quire/ui/review";
import type { OverviewThread } from "@quire/ui/review/overview";
import samplePdf from "../../../desktop/public/mock/sample.pdf?url";
import type { ApiClient } from "../api/client";
import type { Project, User, UserRef } from "../api/types";
import type { WebProject } from "../backend";

const MAIN = "main.typ";
const MINUTE = 60_000;

/** A colleague for projects without other members (so mentions and presence show something). */
const FALLBACK: UserRef = { id: "u-mara", name: "Mara Lindqvist", email: "mara@example.org", color: "#db2777" };

const asCollabUser = (u: Pick<UserRef, "id" | "name" | "color">): CollabUser => ({
  id: `u:${u.id}`,
  name: u.name,
  color: u.color,
  kind: "human",
});
const asCandidate = ({ id, name, color }: CollabUser): MentionCandidate => ({ id, name, color });

/** Hooks for tests: fire the page's project events. */
export interface MockWebProject extends WebProject {
  emitRemoved(): void;
  emitConnection(online: boolean): void;
  emitProjectChange(project: Project): void;
}

function listeners<A extends unknown[]>() {
  const set = new Set<(...args: A) => void>();
  return {
    add(cb: (...args: A) => void) {
      set.add(cb);
      return () => void set.delete(cb);
    },
    emit: (...args: A) => set.forEach((cb) => cb(...args)),
  };
}

/** Text of main.typ with a suggested insertion and a comment thread on the formula. */
function seedMain(me: CollabUser, other: CollabUser) {
  const base = MOCK_FILES[MAIN];
  const doc = new Y.Doc();
  const store = createReviewStore(doc);
  const ytext = doc.getText(TEXT_KEY);
  ytext.insert(0, base);
  const inserted = "kurzes ";
  const at = base.indexOf("Testdokument");
  ytext.insert(at, inserted);
  store.record([{ at, inserted: inserted.length, deleted: "" }], other, []);
  const text = ytext.toString();
  const formula = text.indexOf("$E = m c^2$");
  const candidates = [asCandidate(me), asCandidate(other)];
  const threadId = store.addComment(
    formula,
    formula + "$E = m c^2$".length,
    `@${me.name} stimmt die Formel so, oder fehlt hier der Faktor?`,
    other,
    candidates,
  );
  store.reply(threadId, `Passt so – danke @${other.name}, ich ergänze noch eine Quelle.`, me, candidates);
  const state = Y.encodeStateAsUpdate(doc);
  store.destroy();
  doc.destroy();
  return { text, state, threadId };
}

/** The mock backend; the PDF comes from the desktop app's mock folder. */
function mockBackend(files: Record<string, string>): Backend {
  const backend = createMockBackend(files);
  const fetchPdf = async () => {
    const res = await fetch(samplePdf);
    if (!res.ok) throw new Error("sample.pdf: not found");
    return res.arrayBuffer();
  };
  return {
    ...backend,
    pdf: () => fetchPdf().catch(() => null),
    readBinary: (path) => (path.endsWith(".pdf") ? fetchPdf() : backend.readBinary(path)),
    async exportPdf() {
      throw new Error("exportPdf is not available in the browser");
    },
  };
}

function mockHistory(me: CollabUser, other: CollabUser, now: number): HistoryApi {
  const versions: Version[] = [
    { rev: "r3", time: now - 25 * MINUTE, authors: [other.name], message: "Kommentar in main.typ", labels: [], files: [] },
    { rev: "r2", time: now - 3 * 60 * MINUTE, authors: [me.name], message: "", labels: ["Entwurf 1"], files: [] },
    { rev: "r1", time: now - 26 * 60 * MINUTE, authors: [me.name], message: "Projekt angelegt", labels: [], files: [] },
  ];
  return {
    list: async (limit, before) => {
      const from = before ? versions.findIndex((v) => v.rev === before) + 1 : 0;
      return versions.slice(from, from + limit);
    },
    version: async (rev) => versions.find((v) => v.rev === rev) ?? versions[0],
    diff: async () => [],
    fileAt: async () => null,
    snapshot: async () => null,
    label: async () => {},
    unlabel: async () => {},
    restore: async () => null,
    note: async () => {},
  };
}

/** Opens project `id` of the mock API as a fake `WebProject`. */
export async function openMockProject(api: ApiClient, id: string, user: User, now = Date.now()): Promise<MockWebProject> {
  let project = await api.getProject(id);
  const meRef: UserRef = { id: user.id, name: user.name, email: user.email, color: user.color };
  const otherRef = project.members.map((m) => m.user).find((u) => u.id !== user.id) ?? FALLBACK;
  const me = asCollabUser(meRef);
  const other = asCollabUser(otherRef);
  const members = (): MentionCandidate[] => {
    const list = project.members.map((m) => asCandidate(asCollabUser(m.user)));
    if (!list.some((m) => m.id === other.id)) list.push(asCandidate(other));
    if (!list.some((m) => m.id === me.id)) list.unshift(asCandidate(me));
    return list;
  };

  const seed = seedMain(me, other);
  const backend = mockBackend({ ...MOCK_FILES, [MAIN]: seed.text });
  await backend.writeDocState(MAIN, seed.state);
  await backend.openProject("/mock/projekt", MAIN);
  project = { ...project, mainFile: MAIN };

  // ---- project room with a second person present ----
  const roomDoc = new Y.Doc();
  const awareness = new Awareness(roomDoc);
  awareness.setLocalStateField("user", me);
  const tree = roomDoc.getMap<TreeEntry>("tree");
  const meta = roomDoc.getMap<unknown>("meta");
  meta.set("main", MAIN);
  const otherAwareness = new Awareness(new Y.Doc());
  const showOther = () => {
    otherAwareness.setLocalState({ user: other, file: "kapitel/grundlagen.typ" });
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(otherAwareness, [otherAwareness.clientID]), "mock");
  };
  showOther();
  // Remote states time out after 30 s without an update.
  const keepAlive = setInterval(showOther, 15_000);
  const room: ProjectRoom = {
    doc: roomDoc,
    awareness,
    tree,
    meta,
    destroy() {
      clearInterval(keepAlive);
      otherAwareness.destroy();
      awareness.destroy();
      roomDoc.destroy();
    },
  };
  const docs = createLocalDocs(backend, () => me);
  const role = () => project.role;
  const collab: Collab = {
    get status(): ShareStatus {
      return { mode: "remote", serverUrl: api.base, wsUrl: "", token: "", role: role(), me, invites: [], peers: [] };
    },
    docs,
    project: room,
    history: mockHistory(me, other, now),
    fetchFile: (path) => backend.readBinary(path),
    destroy() {
      docs.destroy();
      room.destroy();
    },
  };

  // ---- track changes ----
  let tracking: TrackChanges = TRACK_CHANGES_OFF;
  const trackingChanged = listeners<[]>();

  // ---- overview ----
  const author = (u: CollabUser) => ({ name: u.name, color: u.color, kind: u.kind });
  const threads: OverviewThread[] = [
    {
      id: seed.threadId,
      path: MAIN,
      author: author(other),
      quote: "$E = m c^2$",
      text: `@${me.name} stimmt die Formel so, oder fehlt hier der Faktor?`,
      time: now - 40 * MINUTE,
      lastActivity: now - 25 * MINUTE,
      replyCount: 1,
      resolved: false,
    },
    {
      id: "mock-thread-2",
      path: "kapitel/grundlagen.typ",
      author: author(me),
      quote: "Linienarray",
      text: "Begriff einmal definieren?",
      time: now - 2 * 86_400_000,
      lastActivity: now - 2 * 86_400_000,
      replyCount: 0,
      resolved: false,
    },
    {
      id: "mock-thread-3",
      path: "kapitel/grundlagen.typ",
      author: author(other),
      quote: "Messaufbau",
      text: "Bild ist ersetzt.",
      time: now - 5 * 86_400_000,
      lastActivity: now - 4 * 86_400_000,
      replyCount: 2,
      resolved: true,
    },
  ];

  // ---- chat ----
  const ref = (u: CollabUser): UserRef => (u.id === me.id ? meRef : otherRef);
  let chatSeq = 0;
  const message = (from: CollabUser, body: string, createdAt: number): ChatMessage => ({
    id: `m-${++chatSeq}`,
    projectId: id,
    author: ref(from),
    body,
    createdAt,
  });
  const messages: ChatMessage[] = [
    message(other, "Ich habe Kapitel 2 durchgesehen, sieht gut aus.", now - 26 * 60 * MINUTE),
    message(me, "Super, danke! Ich kümmere mich heute um die Einleitung.", now - 25 * 60 * MINUTE),
    message(other, "Hab dir einen Kommentar zur Formel dagelassen.", now - 40 * MINUTE),
    message(other, "Kurzer Satz in der Einleitung ist als Vorschlag drin.", now - 39 * MINUTE),
    message(me, "Gesehen, schaue ich mir gleich an.", now - 10 * MINUTE),
  ];
  const chatMessages = listeners<[ChatMessage]>();
  const chat: ChatApi = {
    list: async (before) => messages.filter((m) => before === undefined || m.createdAt < before),
    async post(body) {
      const m = message(me, body, Date.now());
      messages.push(m);
      chatMessages.emit(m);
      return m;
    },
    onMessage: chatMessages.add,
  };

  // ---- notifications ----
  let notifications: Notification[] = [
    {
      kind: "mention",
      path: MAIN,
      threadId: seed.threadId,
      excerpt: "stimmt die Formel so, oder fehlt hier der Faktor?",
      id: "n-1",
      projectId: id,
      projectName: project.name,
      actor: otherRef,
      createdAt: now - 40 * MINUTE,
      readAt: null,
    },
    {
      kind: "reply",
      path: "paper.typ",
      threadId: "t-paper",
      excerpt: "Den Absatz würde ich kürzen.",
      id: "n-2",
      projectId: "p-paper",
      projectName: "Paper: Kollaboratives Schreiben",
      actor: otherRef,
      createdAt: now - 3 * 60 * MINUTE,
      readAt: null,
    },
    {
      kind: "shared",
      role: "review",
      id: "n-3",
      projectId: "p-paper",
      projectName: "Paper: Kollaboratives Schreiben",
      actor: otherRef,
      createdAt: now - 3 * 86_400_000,
      readAt: now - 2 * 86_400_000,
    },
  ];
  const notified = listeners<[Notification]>();
  const notify: NotifyApi = {
    list: async () => notifications,
    async markRead(ids) {
      notifications = notifications.map((n) => (ids === "all" || ids.includes(n.id) ? { ...n, readAt: n.readAt ?? Date.now() } : n));
    },
    onNotification: notified.add,
  };

  const projectChanged = listeners<[Project]>();
  const removed = listeners<[]>();
  const connection = listeners<[boolean]>();

  return {
    project: () => project,
    me,
    role,
    backend,
    collab,
    members,
    onMembersChange: () => () => {},
    trackChanges: {
      get: () => tracking,
      set(next) {
        tracking = next;
        trackingChanged.emit();
      },
      onChange: trackingChanged.add,
    },
    overview: (open) => ({ list: async () => threads, onChange: () => () => {}, open }),
    chat,
    notify,
    onProjectChange: projectChanged.add,
    onRemoved: removed.add,
    onConnection: connection.add,
    destroy: () => collab.destroy(),
    emitRemoved: () => removed.emit(),
    emitConnection: (online) => connection.emit(online),
    emitProjectChange(next) {
      project = next;
      projectChanged.emit(next);
    },
  };
}
