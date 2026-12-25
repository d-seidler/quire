import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import * as encoding from "lib0/encoding";
import { writeSyncStep2 } from "y-protocols/sync";
import { REVIEW_KEY, TEXT_KEY, TRACK_CHANGES_OFF, type TreeEntry } from "@quire/ui/collab/types";
import type { SearchQuery } from "@quire/ui/api/types";
import type { ApiClient } from "../api/client";
import type { Project, User } from "../api/types";
import type { CompileClient } from "../compile/client";
import { openWebProject, type WebProject } from "./index";

class Socket extends EventTarget {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  onopen?: () => void;
  onmessage?: (event: { data: Uint8Array }) => void;
  onclose?: () => void;
  send = vi.fn();
  close = vi.fn(() => { this.readyState = 3; this.onclose?.(); });

  constructor(readonly url: string) {
    super();
    Socket.instances.push(this);
  }

  sync(doc: Y.Doc) {
    if (this.readyState !== Socket.OPEN) {
      this.readyState = Socket.OPEN;
      this.onopen?.();
    }
    const message = encoding.createEncoder();
    encoding.writeVarUint(message, 0);
    writeSyncStep2(message, doc);
    this.onmessage?.({ data: encoding.toUint8Array(message) });
  }
}

class Stream extends EventTarget {
  static instance: Stream;
  close = vi.fn();
  constructor(readonly url: string, readonly options: EventSourceInit) {
    super();
    Stream.instance = this;
  }
  emit(name: string, data?: unknown) {
    this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) }));
  }
}

const user: User = { id: "me", email: "me@example.com", name: "Me", color: "#123456", locale: "en", isAdmin: false };
const path = "chapters/a b.typ";
const content = "😀 Cat cat scatter\r\ncat";
const file = (name: string) => "/file?path=" + encodeURIComponent(name);
const entry = (path: string, mtime = 1, size = 1, isDir = false): TreeEntry => ({ path, mtime, size, isDir });
const initial = [entry("chapters", 1, 0, true), entry(path), entry("picture.png")];
const outcome = { ok: true, diagnostics: [], pdfVersion: 1, pageCount: 1, durationMs: 1 };
const scope = "/projects/p";
const filter = (pattern: string, extra?: Partial<SearchQuery>): SearchQuery => ({
  pattern, caseSensitive: false, regex: false, wholeWord: true, include: null, ...extra,
});
let opened: WebProject | undefined;

afterEach(() => {
  opened?.destroy();
  opened = undefined;
  Socket.instances.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup(role: Project["role"] = "edit", accessToken?: string) {
  vi.useFakeTimers();
  const project: Project = {
    id: "p", name: "Project", owner: user, role, mainFile: null, sizeBytes: 0,
    createdAt: 0, updatedAt: 0, members: [{ user, role }],
  };
  const routes = new Map<string, () => Response>([
    [`GET ${scope}`, () => Response.json(project)],
    [`GET ${scope}/files`, () => Response.json(initial)],
    [`GET ${scope}${file(path)}`, () => new Response(content)],
    [`GET ${scope}${file("picture.png")}`, () => new Response(new Uint8Array([1, 2]))],
  ]);
  const fetch = vi.fn(async (method: string, path: string, _body?: unknown) => {
    const route = routes.get(`${method} ${path}`);
    if (!route) throw new Error(`Unexpected request: ${method} ${path}`);
    return route();
  });
  const worker = {
    setMain: vi.fn(), setText: vi.fn(), setBinary: vi.fn<CompileClient["setBinary"]>(), remove: vi.fn(), dispose: vi.fn(),
    compile: vi.fn(async () => outcome), pdf: vi.fn(async () => null),
    jumpFromCursor: vi.fn(async () => []), jumpFromClick: vi.fn(async () => null), autocomplete: vi.fn(async () => null),
  } satisfies CompileClient;
  if (accessToken) vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
  const base = accessToken ? "https://quire.example/api/v1" : "/api/v1";
  opened = await openWebProject({ base, fetch } as unknown as ApiClient, "p", user, {
    accessToken,
    compile: () => worker, WebSocket: Socket as unknown as typeof WebSocket,
    EventSource: Stream as unknown as typeof EventSource,
  });
  const web = opened;
  return { web, backend: web.backend, worker, project, route: (route: string, response: () => Response) => routes.set(route, response), fetch };
}

function syncFile(text: string) {
  const doc = new Y.Doc();
  doc.getText(TEXT_KEY).insert(0, text);
  Socket.instances.at(-1)!.sync(doc);
  doc.destroy();
}

describe("openWebProject", () => {
  it("opens project and file rooms on the remote host with the encoded access token", async () => {
    const { web } = await setup("edit", "qt_a+b");
    web.collab.docs.open(path);
    const base = "wss://quire.example/api/v1/projects/p/ws/";
    expect(Socket.instances.map(socket => socket.url)).toEqual([
      base + "project?access_token=qt_a%2Bb",
      base + encodeURIComponent("file:" + path) + "?access_token=qt_a%2Bb",
    ]);
  });

  it("loads the file tree, feeds the worker and opens cookie-authenticated rooms", async () => {
    const { web, backend, worker, fetch } = await setup();
    expect(fetch.mock.calls.map(([method, path]) => [method, path])).toEqual([
      ["GET", scope], ["GET", scope + "/files"], ["GET", scope + file(path)], ["GET", scope + file("picture.png")],
    ]);
    expect(worker.setMain).toHaveBeenCalledWith(path);
    expect(worker.setText).toHaveBeenCalledWith(path, content);
    expect(new Uint8Array(worker.setBinary.mock.calls[0][1])).toEqual(new Uint8Array([1, 2]));
    expect(worker.compile).toHaveBeenCalledTimes(1);
    expect(await backend.openProject("ignored", "custom.typ")).toEqual({
      root: "p", main: "custom.typ", files: initial.map(({ path, isDir }) => ({ path, isDir })),
    });
    const ws = `ws://${location.host}/api/v1${scope}/ws`;
    expect(Socket.instances[0].url).toBe(ws + "/project");
    const shared = web.collab.docs.open(path);
    expect(Socket.instances[1].url).toBe(ws + "/" + encodeURIComponent("file:" + path));
    expect(web.collab.project.awareness.getLocalState()?.user).toMatchObject({ id: "u:me", colorLight: "#12345633" });
    syncFile("in the room");
    expect(await backend.readFile(path)).toBe("in the room");
    expect(new TextDecoder().decode(await backend.readBinary(path))).toBe("in the room");
    expect(web.collab.docs.open(path)).toBe(shared);
    web.collab.docs.release(path);
    expect(Socket.instances[1].close).not.toHaveBeenCalled();
    web.collab.docs.release(path);
    expect(Socket.instances[1].close).toHaveBeenCalledOnce();
  });

  it("maps file reads, mutations and buffer clears to REST and delegates compiler queries", async () => {
    const { backend, worker, route, fetch } = await setup();
    const actions = [
      ["PUT", file(path), "saved"],
      ["PUT", file("new.typ"), ""],
      ["POST", "/fs/mkdir", { path: "new" }],
      ["POST", "/fs/rename", { from: "new.typ", to: "new/b.typ" }],
      ["POST", "/fs/trash", { path: "new" }],
    ] as const;
    for (const [method, suffix] of actions) route(`${method} ${scope}${suffix}`, () => new Response(null, { status: 204 }));
    expect(await backend.listFiles()).toHaveLength(3);
    expect(await backend.readFile(path)).toBe(content);
    expect(new Uint8Array(await backend.readBinary("picture.png"))).toEqual(new Uint8Array([1, 2]));
    fetch.mockClear();
    await backend.writeFile(path, "saved");
    await backend.createFile("new.typ");
    await backend.createDir("new");
    await backend.renamePath("new.typ", "new/b.typ");
    await backend.trashPath("new");
    expect(fetch.mock.calls).toEqual(actions.map(([method, suffix, body]) => [method, scope + suffix, body]));
    route(`POST ${scope}/upload`, () => new Response("[]"));
    await backend.uploadFiles!("bilder", [{ path: "roh/a.png", data: new Blob(["x"]) }]);
    const form = fetch.mock.calls.at(-1)![2] as FormData;
    // The server wants the folder first.
    expect([...form.keys()]).toEqual(["dir", "files"]);
    expect(form.get("dir")).toBe("bilder");
    expect((form.get("files") as File).name).toBe("roh/a.png");
    await backend.clearBuffer(path);
    expect(fetch).toHaveBeenLastCalledWith("GET", scope + file(path), undefined);
    expect(worker.setText).toHaveBeenLastCalledWith(path, content);
    const pos = { line: 0, character: 1 };
    const point = { page: 0, x: 1, y: 1 };
    await backend.pdf();
    await backend.jumpFromCursor(path, pos);
    await backend.jumpFromClick(point);
    await backend.autocomplete(path, pos, true);
    expect(worker.pdf).toHaveBeenCalledOnce();
    expect(worker.jumpFromCursor).toHaveBeenCalledWith(path, pos);
    expect(worker.jumpFromClick).toHaveBeenCalledWith(point);
    expect(worker.autocomplete).toHaveBeenCalledWith(path, pos, true);
    await expect(backend.exportPdf("out.pdf")).rejects.toThrow("unavailable in the browser");
  });

  it("debounces compiles and reconciles added, changed, open and removed files", async () => {
    const { web, backend, worker, route, fetch } = await setup();
    const compiled = vi.fn();
    const changed = vi.fn();
    backend.onCompiled(compiled);
    backend.onFilesChanged(changed);
    await backend.updateBuffer(path, "draft");
    await vi.advanceTimersByTimeAsync(399);
    await backend.updateBuffer(path, "draft two");
    await vi.advanceTimersByTimeAsync(399);
    expect(compiled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(compiled).toHaveBeenCalledWith(outcome);
    const tree = web.collab.project.tree;
    web.collab.project.doc.transact(() => initial.forEach(item => tree.set(item.path, item)));
    route(`GET ${scope}${file(path)}`, () => new Response("changed elsewhere"));
    route(`GET ${scope}${file("added.bib")}`, () => new Response("@book{}"));
    web.collab.project.doc.transact(() => {
      tree.set(path, entry(path, 2));
      tree.set("added.bib", entry("added.bib"));
      tree.delete("picture.png");
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(worker.remove).toHaveBeenCalledWith("picture.png");
    expect(worker.setText).toHaveBeenCalledWith(path, "changed elsewhere");
    expect(worker.setText).toHaveBeenCalledWith("added.bib", "@book{}");
    expect(changed).toHaveBeenCalledWith({
      paths: expect.arrayContaining([path, "added.bib", "picture.png"]), structureChanged: true,
    });
    web.collab.docs.open(path);
    fetch.mockClear();
    tree.set(path, entry(path, 3));
    await vi.advanceTimersByTimeAsync(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(changed).toHaveBeenLastCalledWith({ paths: [path], structureChanged: false });
  });

  it("hands an open document's synced text to the compiler, also when its path comes back", async () => {
    const { web, backend, worker, fetch } = await setup();
    const compiled = vi.fn();
    backend.onCompiled(compiled);
    web.collab.docs.open(path);
    syncFile("live text");
    await vi.advanceTimersByTimeAsync(0);
    expect(worker.setText).toHaveBeenLastCalledWith(path, "live text");
    await vi.advanceTimersByTimeAsync(400);
    expect(compiled).toHaveBeenCalledWith(outcome);
    const tree = web.collab.project.tree;
    web.collab.project.doc.transact(() => initial.forEach(item => tree.set(item.path, item)));
    tree.delete(path);
    expect(worker.remove).toHaveBeenCalledWith(path);
    fetch.mockClear();
    worker.setText.mockClear();
    tree.set(path, entry(path, 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(worker.setText).toHaveBeenCalledWith(path, "live text");
  });

  it("compiles current shared text before the editor buffer debounce", async () => {
    const { web, worker } = await setup();
    const doc = web.collab.docs.open(path);
    syncFile("initial room text");
    await doc.ready;
    await vi.advanceTimersByTimeAsync(0);
    doc.ytext.insert(0, "new ");
    expect(worker.setText).toHaveBeenLastCalledWith(path, "initial room text");
    expect(await web.compileLive!()).toEqual(outcome);
    expect(worker.setText).toHaveBeenLastCalledWith(path, "new initial room text");
    expect(web.compileState!()).toEqual({ mainFile: path, lastCompile: outcome });
    expect(worker.compile).toHaveBeenCalledTimes(2);
  });

  it("skips oversized files and releases a room opened solely for replacement", async () => {
    const { web, backend, worker, fetch } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      web.collab.project.doc.transact(() => {
        for (const item of initial) web.collab.project.tree.set(item.path, item);
        web.collab.project.tree.set("large.zip", entry("large.zip", 1, 50 * 1024 * 1024 + 1));
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("large.zip"));
      expect(fetch).not.toHaveBeenCalledWith("GET", scope + file("large.zip"), undefined);
      expect(worker.setBinary).toHaveBeenCalledTimes(1);
      const replacement = backend.replaceAll(filter("cat"), "$1", [path]);
      await vi.advanceTimersByTimeAsync(0);
      expect(Socket.instances).toHaveLength(2);
      syncFile(content);
      expect(await replacement).toEqual({ changedPaths: [path], filesChanged: 1, replacements: 3 });
      expect(worker.setText).toHaveBeenLastCalledWith(path, "😀 $1 $1 scatter\r\n$1");
      expect(Socket.instances[1].close).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it("searches with case, whole word and regex options and replaces through a synced room", async () => {
    const { web, backend, worker, fetch } = await setup();
    expect(await backend.search(filter("cat"))).toMatchObject([
      { path, range: { start: { line: 0, character: 3 } } },
      { path, range: { start: { line: 0, character: 7 } } },
      { path, range: { start: { line: 1, character: 0 } } },
    ]);
    expect(await backend.search(filter("cat", { caseSensitive: true, wholeWord: false }))).toHaveLength(3);
    const regex = filter("(c)at", { regex: true, include: "chapters/**/*.typ" });
    const shared = web.collab.docs.open(path);
    syncFile(content);
    fetch.mockClear();
    expect(await backend.replaceAll(regex, "${1}ow", [path])).toEqual({
      filesChanged: 1, replacements: 3, changedPaths: [path],
    });
    expect(shared.ytext.toString()).toBe("😀 Cow cow scatter\r\ncow");
    expect(worker.setText).toHaveBeenLastCalledWith(path, shared.ytext.toString());
    expect(fetch).not.toHaveBeenCalled();
    web.collab.docs.release(path);
    expect(Socket.instances[1].close).toHaveBeenCalledOnce();
  });

  it("uses project events to update permissions and routes live events by project", async () => {
    const { web, backend, worker, project, route, fetch } = await setup("review");
    const stream = Stream.instance;
    expect(stream.url).toBe("/api/v1/events?project=p");
    expect(stream.options.withCredentials).toBe(false);
    const projectChanged = vi.fn();
    const membersChanged = vi.fn();
    const removed = vi.fn();
    const message = vi.fn();
    const notification = vi.fn();
    const trackChanged = vi.fn();
    const online = vi.fn();
    web.onProjectChange(projectChanged);
    web.onMembersChange(membersChanged);
    web.onRemoved(removed);
    web.chat.onMessage(message);
    web.notify.onNotification(notification);
    web.trackChanges.onChange(trackChanged);
    web.onConnection(online);
    const tracking = { everyone: true, users: { "u:me": false } };
    expect(web.trackChanges.get()).toEqual(TRACK_CHANGES_OFF);
    web.trackChanges.set(tracking);
    expect(trackChanged).not.toHaveBeenCalled();
    fetch.mockClear();
    await backend.setMainFile("local.typ");
    expect(fetch).not.toHaveBeenCalled();
    expect(worker.setMain).toHaveBeenLastCalledWith("local.typ");
    const candidate = { ...user, id: "other", name: "Other" };
    const elevated = { ...project, members: [{ user, role: "edit" }, { user: candidate, role: "read" }] };
    stream.emit("project", elevated);
    expect(web.project()).toEqual(elevated);
    expect(web.role()).toBe("edit");
    expect(web.collab.status.role).toBe("edit");
    expect(web.members()).toContainEqual({ id: "u:other", name: "Other", color: user.color });
    expect(projectChanged).toHaveBeenCalledWith(elevated);
    expect(membersChanged).toHaveBeenCalledOnce();
    web.trackChanges.set(tracking);
    expect(web.trackChanges.get()).toEqual(tracking);
    expect(trackChanged).toHaveBeenCalledOnce();
    route("PATCH " + scope, () => Response.json({ ...elevated, mainFile: path }));
    await backend.setMainFile(path);
    expect(fetch).toHaveBeenLastCalledWith("PATCH", scope, { mainFile: path });
    expect(worker.setMain).toHaveBeenLastCalledWith(path);
    stream.emit("chat", { projectId: "other" });
    stream.emit("chat", { projectId: "p", body: "Hello" });
    expect(message.mock.calls).toEqual([[{ projectId: "p", body: "Hello" }]]);
    stream.emit("notification", { projectId: "other" });
    expect(notification).toHaveBeenCalledWith({ projectId: "other" });
    stream.emit("removed", { projectId: "other" });
    stream.emit("removed", { projectId: "p" });
    expect(removed).toHaveBeenCalledOnce();
    stream.emit("open");
    const doc = new Y.Doc();
    Socket.instances[0].sync(doc);
    doc.destroy();
    stream.emit("error");
    expect(online.mock.calls).toEqual([[false], [true], [false]]);
  });

  it("maps history, review, chat and notification requests and stops all owned resources", async () => {
    const { web, backend, worker, route, fetch } = await setup();
    const thread = {
      id: "t", path, author: user, quote: "quote", text: "comment", replyCount: 1,
      createdAt: 123, lastActivity: 456, resolvedAt: 234,
    };
    route("GET " + scope + "/threads?status=open", () => Response.json([thread, thread]));
    route("GET " + scope + "/threads?status=all", () => Response.json([thread]));
    expect(await backend.reviewSummary()).toEqual([{ path, comments: 2, suggestions: 0, ai: 0 }]);
    const open = vi.fn();
    const overview = web.overview(open);
    overview.open(path, "t");
    expect(open).toHaveBeenCalledWith(path, "t");
    expect(await overview.list()).toEqual([{
      id: "t", path, author: { name: user.name, color: user.color }, quote: "quote", text: "comment",
      time: 123, resolved: true, lastActivity: 456, replyCount: 1,
    }]);
    const actions = [
      ["GET", scope + "/history?limit=5&before=r%201", undefined],
      ["GET", scope + "/history/version?rev=r%201", undefined],
      ["GET", scope + "/history/diff?from=r%201&to=r2&path=" + encodeURIComponent(path), undefined],
      ["GET", scope + "/history/file?rev=r%201&path=" + encodeURIComponent(path), undefined],
      ["POST", scope + "/history/snapshot", { message: "save" }],
      ["POST", scope + "/history/label", { rev: "r1", name: "label" }],
      ["POST", scope + "/history/unlabel", { rev: "r1", name: "label" }],
      ["POST", scope + "/history/restore", { rev: "r1", path }],
      ["POST", scope + "/history/note", { author: "Me", text: "note" }],
      ["GET", scope + "/chat?before=123&limit=50", undefined],
      ["POST", scope + "/chat", { body: "Hello" }],
      ["GET", "/notifications?limit=50"],
      ["POST", "/notifications/read", { ids: ["n"] }],
      ["POST", "/notifications/read", { all: true }],
    ] as const;
    for (const [method, suffix] of actions) route(`${method} ${suffix}`, () => Response.json(null));
    fetch.mockClear();
    const history = web.collab.history;
    await history.list(5, "r 1");
    await history.version("r 1");
    await history.diff("r 1", "r2", path);
    expect(new TextDecoder().decode((await history.fileAt("r 1", path))!)).toBe("null");
    await history.snapshot("save");
    await history.label("r1", "label");
    await history.unlabel("r1", "label");
    await history.restore("r1", path);
    await history.note("Me", "note");
    await web.chat.list(123);
    await web.chat.post("Hello");
    await web.notify.list();
    await web.notify.markRead(["n"]);
    await web.notify.markRead("all");
    expect(fetch.mock.calls).toEqual(actions);
    const update = vi.fn();
    overview.onChange(update);
    const shared = web.collab.docs.open(path);
    syncFile(content);
    shared.doc.getMap(REVIEW_KEY).set("t", {
      kind: "comment", id: "t", start: Y.createRelativePositionFromTypeIndex(shared.ytext, 0),
      end: Y.createRelativePositionFromTypeIndex(shared.ytext, 1),
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(update).not.toHaveBeenCalled();
    Stream.instance.emit("notification", { projectId: "p" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(update).toHaveBeenCalledOnce();
    // Opening and syncing the room compiled its text once more; nothing compiles after destroy.
    expect(worker.compile).toHaveBeenCalledTimes(2);
    await backend.updateBuffer(path, "unsent");
    Stream.instance.emit("notification", { projectId: "p" });
    web.destroy();
    expect(Stream.instance.close).toHaveBeenCalledOnce();
    expect(worker.dispose).toHaveBeenCalledOnce();
    expect(Socket.instances.every(socket => socket.close.mock.calls.length === 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(worker.compile).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledOnce();
  });
});
