// Desktop entry point for the shared workspace, local folders, server projects and MCP.

import "@quire/ui/styles.css";
import { getBackend, type Backend } from "@quire/ui/api/backend";
import type { EditorState, ProjectInfo } from "@quire/ui/api/types";
import { createLocalDocs, type DocProvider } from "@quire/ui/collab/client";
import { createLocalHistoryApi } from "@quire/ui/collab/local-history";
import { AI_USER, type CollabUser, type HistoryApi } from "@quire/ui/collab/types";
import type { ReviewStore } from "@quire/ui/review";
import type { MenuItem } from "@quire/ui/shell";
import { createShareDialog, type ShareDialogHandle } from "@quire/ui/share";
import { mountWorkspace, type WorkspaceHandle } from "@quire/ui/workspace";
import { openWebProject, type WebProject } from "../../web/src/backend";
import { createCompileClient } from "../../web/src/compile/client";
import { projectWorkspaceOptions, serverProjectInfo } from "../../web/src/pages/project-workspace";
import { authenticateServer, connectDialog, expireServerToken, projectPicker, SERVER_KEY, serverCredentials, watchServerFetch, type ServerConnection } from "./server-dialogs";
import { t } from "./i18n";
import { checkServerPermission, isServerRequest, serverMcp, type DesktopHostRequest } from "./server-mcp";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

interface App {
  backend: Backend;
  ws: WorkspaceHandle;
  /** History of local projects (null in the browser mock). */
  localHistory: HistoryApi | null;
  localDocs: DocProvider;
  user: CollabUser;
  mcpGeneration: number;
  profile?: ShareDialogHandle;
  /** MCP server of the app (null: not running or browser mock); adds a menu entry. */
  mcp: { url: string; command: string } | null;
  localProject: ProjectInfo | null;
  server: { project: WebProject; stop(): void } | null;
  serverOperation: number;
  serverChoice: AbortController | null;
}

/** Fallback identity without server (browser mock). */
const LOCAL_USER: CollabUser = { id: "local", name: "Ich", color: "#2f7ed8", kind: "human" };
const isTauri = () => "__TAURI_INTERNALS__" in window;

function setMcpTarget(app: App, kind: "local" | "server" | "none") {
  const generation = ++app.mcpGeneration;
  return isTauri() ? invoke<void>("set_mcp_target", { kind, generation }) : Promise.resolve();
}

function updateMcpEditor(app: App, editor: EditorState) {
  return isTauri() ? invoke<void>("update_editor_state", { editor, generation: app.mcpGeneration }) : Promise.resolve();
}

async function openProject(app: App, root: string) {
  ++app.serverOperation;
  app.ws.setStatus("Öffne Projekt …");
  await setMcpTarget(app, "none");
  let info: ProjectInfo;
  try {
    info = await app.backend.openProject(root);
  } catch (error) {
    await setMcpTarget(app, app.server ? "server" : app.localProject ? "local" : "none");
    throw error;
  }
  ++app.serverOperation;
  if (app.server) leaveServer(app);
  await attachProject(app, info);
}

async function attachProject(app: App, info: ProjectInfo) {
  app.localProject = info;
  const name = info.root.split(/[\\/]/).pop() ?? "";
  await setMcpTarget(app, "local");
  await app.ws.attach(info, { name, title: `${name} – Quire` });
}

async function pickFolder(app: App) {
  if (!isTauri()) {
    await openProject(app, "/mock/projekt");
    return;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const dir = await open({ directory: true, multiple: false, title: "Typst-Projekt öffnen" });
  if (typeof dir === "string") await openProject(app, dir);
}

/** Saves the current PDF: Tauri with a save dialog, in the browser as a download. */
async function exportierePdf(app: App) {
  const project = app.ws.project();
  if (!isTauri() || !project) return app.ws.downloadPdf();
  const name = (project.main.split("/").pop() ?? "dokument.typ").replace(/\.typ$/i, "") + ".pdf";
  const { save } = await import("@tauri-apps/plugin-dialog");
  const ziel = await save({
    title: "PDF exportieren",
    defaultPath: `${project.root}/${name}`,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (!ziel) return;
  const seiten = await app.backend.exportPdf(ziel.toLowerCase().endsWith(".pdf") ? ziel : `${ziel}.pdf`);
  const hinweis = app.ws.compileOk() ? "" : " (Stand der letzten fehlerfreien Kompilierung)";
  app.ws.setStatus(`PDF exportiert: ${ziel} (${seiten} Seite${seiten === 1 ? "" : "n"})${hinweis}`);
}

/** Führt eine Anfrage eines MCP-Clients im Editor aus und antwortet dem Backend. */
async function ausfuehren(app: App, req: DesktopHostRequest) {
  const { backend, ws, server } = app;
  const { editor, bus } = ws;
  try {
    if (req.generation !== app.mcpGeneration) throw new Error("Das Projekt wurde gewechselt.");
    if (server) checkServerPermission(server.project, req);
    if (isServerRequest(req)) {
      if (!server) throw new Error("In Quire ist kein Serverprojekt geöffnet.");
      const data = await serverMcp(server.project, req);
      await backend.hostReply(req.id, { ok: true, data });
      return;
    }
    ws.preview.hide();
    if (req.kind === "edit") {
      const n = await editor.applyEdit(req.path, req.oldString, req.newString, req.replaceAll);
      await backend.hostReply(req.id, { ok: true, replacements: n });
      ws.setStatus(`Claude hat ${req.path} geändert (${n}×): als Vorschlag im Review annehmen oder ablehnen`);
    } else if (req.kind === "write") {
      await editor.writeText(req.path, req.text);
      await backend.hostReply(req.id, { ok: true });
      ws.setStatus(`Claude hat ${req.path} geschrieben: als Vorschlag im Review annehmen oder ablehnen`);
    } else if (req.kind === "review") {
      const data = await withReview(ws, req.path, (store, text) => reviewSummary(store, text));
      await backend.hostReply(req.id, { ok: true, data });
    } else if (req.kind === "comment") {
      const id = await withReview(ws, req.path, (store, text) => {
        if (req.generation !== app.mcpGeneration) throw new Error("Das Projekt wurde gewechselt.");
        if (server) checkServerPermission(server.project, req);
        if (req.replyTo) {
          if (!store.get(req.replyTo)) throw new Error(`Kommentar ${req.replyTo} nicht gefunden`);
          return store.reply(req.replyTo, req.text, AI_USER);
        }
        const at = text.indexOf(req.quote);
        if (at < 0) throw new Error(`„${req.quote.slice(0, 60)}“ kommt in ${req.path} nicht vor`);
        return store.addComment(at, at + req.quote.length, req.text, AI_USER);
      });
      void (server?.project.collab.history ?? app.localHistory)
        ?.note(AI_USER.name, `Kommentar in ${req.path}`).catch(() => {});
      await backend.hostReply(req.id, { ok: true, data: id });
      ws.setStatus(`Claude hat ${req.path} kommentiert`);
    } else {
      const pos = { line: Math.max(0, req.line - 1), character: 0 };
      await editor.open(req.path, pos);
      if (req.showPdf) bus.emit("forward-sync", { path: req.path, pos });
      await backend.hostReply(req.id, { ok: true });
    }
  } catch (err) {
    await backend.hostReply(req.id, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Runs `fn` with the review data of a file without disturbing the editor. */
async function withReview<T>(ws: WorkspaceHandle, path: string, fn: (store: ReviewStore, text: string) => T): Promise<T> {
  const docs = ws.docs();
  const doc = docs.open(path);
  try {
    await doc.ready;
    if (!doc.review) throw new Error("Review ist nicht verfügbar");
    return fn(doc.review, doc.ytext.toString());
  } finally {
    docs.release(path);
  }
}

/** Open suggestions and comments as plain JSON for MCP clients. */
function reviewSummary(store: ReviewStore, text: string) {
  const line = (offset: number) => text.slice(0, offset).split("\n").length;
  return store.items({ resolved: true }).map(({ item, from, to }) => ({
    id: item.id,
    kind: item.kind,
    author: item.author.name,
    ai: item.author.kind === "ai",
    line: line(from),
    text: item.kind === "insert" ? text.slice(from, to) : item.text,
    quote: item.kind === "comment" ? text.slice(from, to) || item.quote : undefined,
    resolved: item.kind === "comment" ? item.resolved : undefined,
    replies: item.kind === "comment" ? store.replies(item.id).map((r) => ({ author: r.author.name, text: r.text })) : undefined,
  }));
}

const MCP_HINT =
  "Quire ist automatisch bei Claude Code und Claude Desktop eingetragen " +
  "(Claude nach dem ersten Start von Quire einmal neu starten)";

/** MCP-Eintrag im Menü: zeigt, dass der Server läuft und Quire bei Claude Code und Claude Desktop
 *  automatisch eingetragen ist; kopiert als Rückfallweg den Befehl für Claude Code. */
async function initMcp(app: App) {
  const verbindung = await app.backend.mcpConnection().catch(() => null);
  if (!verbindung) return;
  app.mcp = verbindung;
  app.ws.refreshMenu();
}

async function copyMcpCommand(app: App) {
  if (!app.mcp) return;
  try {
    await navigator.clipboard.writeText(app.mcp.command);
    app.ws.setStatus(`${MCP_HINT}. MCP-Server: ${app.mcp.url}. Befehl für die manuelle Einrichtung kopiert.`);
  } catch {
    app.ws.setStatus(`${MCP_HINT}. Manuell: ${app.mcp.command}`);
  }
}

/** Desktop entries around the workspace's menu: "Open folder" first, "MCP setup" last. */
function buildMenu(app: App, defaults: MenuItem[]): MenuItem[] {
  const run = (fn: () => Promise<void>) => () => void fn().catch(err => app.ws.reportError(err));
  const items: MenuItem[] = [
    { id: "open-folder", section: "file", label: t("openFolder"), shortcut: "⌘O", run: run(() => pickFolder(app)) },
    { id: "connect-server", section: "file", label: t("connectServer"), run: run(() => chooseServerProject(app, true)) },
    ...defaults,
  ];
  if (serverCredentials()) {
    items.splice(2, 0,
      { id: "server-projects", section: "file", label: t("serverProjects"), run: run(() => chooseServerProject(app, false)) },
      { id: "server-sign-out", section: "file", label: t("signOutServer"), run: run(async () => {
        localStorage.removeItem(SERVER_KEY);
        ++app.serverOperation;
        if (app.server) await restoreLocal(app);
        else app.ws.refreshMenu();
      }) },
    );
  }
  if (app.mcp) items.push({ id: "mcp", section: "help", label: t("mcpSetup"), run: run(() => copyMcpCommand(app)) });
  return items;
}

const workspaceHost = () => document.querySelector<HTMLElement>("#shell")!;

function mountLocal(app: App) {
  app.ws = mountWorkspace(workspaceHost(), {
    backend: { ...app.backend, updateEditorState: editor => updateMcpEditor(app, editor) },
    docs: () => app.localDocs,
    me: () => app.user,
    role: () => "owner",
    history: () => app.localHistory,
    canEditHistory: () => !!app.localHistory,
    menu: defaults => buildMenu(app, [
      ...defaults,
      { id: "local-profile", section: "settings", label: t("localProfile"), run: () => {
        void app.profile?.open().catch(app.ws.reportError);
      } },
    ]),
    exportPdf: { label: () => t("exportPdf"), run: () => exportierePdf(app) },
    // Locally only oneself and the AI can be mentioned.
    mentionCandidates: () => [app.user, AI_USER].map(({ id, name, color }) => ({ id, name, color })),
  });
  app.profile = createShareDialog({
    status: async () => ({ me: app.user }),
    async setUser(name, color) {
      app.user = isTauri()
        ? await invoke<CollabUser>("set_user", { name, color })
        : { ...app.user, name, color };
      return app.user;
    },
  }, app.ws.bus);
}

function leaveServer(app: App) {
  app.server?.stop();
  app.server = null;
  mountLocal(app);
  document.title = "Quire";
  updateWindowTitle(app);
}

function updateWindowTitle(app: App) {
  if (!isTauri()) return;
  void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
    getCurrentWindow().setTitle(app.server ? document.title : "Quire"),
  ).catch(err => app.ws.reportError(err));
}

async function restoreLocal(app: App) {
  const clearing = setMcpTarget(app, "none");
  leaveServer(app);
  if (app.localProject) await attachProject(app, app.localProject);
  await clearing;
}

function reopenServerSignIn(app: App, url: string) {
  void chooseServerProject(app, true, url).catch(err => app.ws.reportError(err));
}

async function chooseServerProject(app: App, configure: boolean, expiredUrl?: string) {
  if (app.serverChoice && !expiredUrl) return;
  app.serverChoice?.abort();
  const choice = new AbortController();
  app.serverChoice = choice;
  const operation = ++app.serverOperation;
  let connection: ServerConnection | null = null;
  let id: string | null = null;
  try {
    if (expiredUrl) {
      if (app.server) await restoreLocal(app);
      else app.ws.refreshMenu();
    }
    if (operation !== app.serverOperation) return;
    const saved = serverCredentials();
    connection = configure || !saved
      ? await connectDialog(saved, { expiredUrl, signal: choice.signal })
      : await authenticateServer(saved.url, saved.token);
    if (!connection || operation !== app.serverOperation) return;
    localStorage.setItem(SERVER_KEY, JSON.stringify(connection.credentials));
    app.ws.refreshMenu();
    const projects = await connection.api.listProjects();
    if (operation !== app.serverOperation) return;
    id = await projectPicker(projects, choice.signal);
  } catch (error) {
    if (!choice.signal.aborted) throw error;
  } finally {
    if (app.serverChoice === choice) app.serverChoice = null;
  }
  if (connection && id && operation === app.serverOperation) await openServerProject(app, connection, id);
}

async function openServerProject(app: App, connection: ServerConnection, id: string, thread?: { path: string; id: string }) {
  const operation = ++app.serverOperation;
  const { api, credentials, user } = connection;
  const project = await openWebProject(api, id, user, {
    accessToken: credentials.token,
    compile: () => {
      const worker = new Worker(new URL("./server-compile-worker.ts", import.meta.url), { type: "module" });
      worker.addEventListener("message", ({ data }) => {
        if (data?.type === "accessTokenRejected") {
          expireServerToken(credentials, url => reopenServerSignIn(app, url));
        }
      });
      worker.postMessage({ apiBase: api.base, token: credentials.token });
      return createCompileClient({ apiBase: api.base, worker });
    },
  });
  const offs: (() => void)[] = [];
  let workspace: WorkspaceHandle | undefined;
  let removed = false;
  const stop = () => {
    for (const off of offs.splice(0)) off();
    workspace?.destroy();
    project.destroy();
  };
  try {
    offs.push(project.onRemoved(() => {
      removed = true;
      if (app.server?.project === project) {
        void restoreLocal(app).then(() => app.ws.setStatus(t("serverProjectRemoved"), "error"))
          .catch(err => app.ws.reportError(err));
      }
    }));
    const info = await serverProjectInfo(project);
    info.main = project.compileState?.().mainFile ?? info.main;
    if (operation !== app.serverOperation) return stop();
    if (removed) throw new Error(t("serverProjectRemoved"));
    if (app.server) {
      app.server.stop();
    } else {
      app.localProject = app.ws.project();
      app.profile?.destroy();
      app.profile = undefined;
      app.ws.destroy();
    }
    const reconnecting = document.createElement("span");
    reconnecting.className = "quire-server-reconnecting";
    reconnecting.textContent = t("serverReconnecting");
    reconnecting.setAttribute("role", "status");
    const host = new URL(credentials.url).host;
    const title = (name: string) => `${name} · ${host}`;
    const options = projectWorkspaceOptions(project, id, notification => {
      if (notification.projectId === id) return;
      const target = notification.kind === "shared" ? undefined : { path: notification.path, id: notification.threadId };
      void openServerProject(app, connection, notification.projectId, target).catch(err => app.ws.reportError(err));
    });
    workspace = mountWorkspace(workspaceHost(), {
      ...options,
      backend: {
        ...options.backend,
        updateEditorState: editor => app.server?.project === project
          ? updateMcpEditor(app, editor)
          : Promise.resolve(),
      },
      menu: defaults => buildMenu(app, [
        {
          id: "server-zip",
          section: "file",
          label: t("downloadZip"),
          run: () => void downloadServerZip(connection, project).catch(err => app.ws.reportError(err)),
        },
        ...defaults.map(item => item.id === "lang-de" || item.id === "lang-en" ? {
          ...item,
          run: () => {
            item.run();
            void api.updateMe({ locale: item.id === "lang-de" ? "de" : "en" }).catch(() => undefined);
          },
        } : item),
      ]),
      topBar: [reconnecting],
      onRelabel: () => { reconnecting.textContent = t("serverReconnecting"); },
      storageKey: "quire.desktop.server.shell",
    });
    const ws = workspace;
    app.ws = ws;
    app.server = { project, stop };
    const showProject = () => {
      const name = title(project.project().name);
      ws.setProjectName(name);
      document.title = name;
      updateWindowTitle(app);
      ws.refreshRole();
    };
    offs.push(
      project.onProjectChange(showProject),
      project.onMembersChange(() => ws.margin?.refresh()),
      project.onConnection(online => {
        reconnecting.hidden = online;
        // The WebSocket API does not expose handshake status to the client.
        if (!online) void api.me().catch(() => undefined);
      }),
    );
    const name = title(project.project().name);
    await setMcpTarget(app, "server");
    if (app.server?.project !== project) return;
    const attached = ws.attach(info, { name, title: name, compile: true });
    updateWindowTitle(app);
    await attached;
    if (thread && app.server?.project === project) await ws.focusThread(thread.path, thread.id);
  } catch (error) {
    if (app.server?.project === project) await restoreLocal(app);
    else stop();
    throw error;
  }
}

async function downloadServerZip(connection: ServerConnection, project: WebProject) {
  const { id, name } = project.project();
  const response = await connection.api.fetch("GET", `/projects/${encodeURIComponent(id)}/zip`);
  const href = URL.createObjectURL(await response.blob());
  const anchor = Object.assign(document.createElement("a"), { href, download: `${name}.zip` });
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

async function main() {
  const backend = await getBackend();
  const app = {
    backend,
    localHistory: null,
    mcp: null,
    mcpGeneration: isTauri() ? await invoke<number>("set_mcp_target", { kind: "none" }) : 0,
    user: isTauri() ? await invoke<CollabUser>("local_user").catch(() => LOCAL_USER) : LOCAL_USER,
    localProject: null,
    server: null,
    serverOperation: 0,
    serverChoice: null,
  } as unknown as App;
  window.fetch = watchServerFetch(window.fetch.bind(window), url => reopenServerSignIn(app, url));
  app.localDocs = createLocalDocs(backend, () => app.user);
  if (isTauri()) app.localHistory = await createLocalHistoryApi();
  mountLocal(app);
  const { ws } = app;
  if (isTauri()) {
    await listen<DesktopHostRequest>("host-request", ({ payload }) => void ausfuehren(app, payload));
  }
  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "o") {
      e.preventDefault();
      void pickFolder(app).catch(err => app.ws.reportError(err));
    }
  });
  // The server starts asynchronously with the app; ask a moment later.
  setTimeout(() => void initMcp(app), 1500);
  // Mock only: lets scripts/screenshot.mjs reach the app (e.g. to feed errors to the logs).
  if (import.meta.env.MODE === "mock") Object.assign(window, { quire: { ...app, ...ws, app } });
  if (!isTauri()) {
    await openProject(app, "/mock/projekt");
    return;
  }
  // `quire <ordner>` opens that project right away.
  const startup = await invoke<string | null>("startup_project");
  if (startup) await openProject(app, startup);
  else ws.setStatus("Ordner öffnen (⌘O)");
}

main().catch((err) => {
  const status = document.querySelector("#status");
  if (status) status.textContent = String(err instanceof Error ? err.message : err);
  console.error(err);
});
