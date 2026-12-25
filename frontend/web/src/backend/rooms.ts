import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { awarenessUser, type Collab, type SharedDoc } from "@quire/ui/collab/client";
import {
  fileRoom, PROJECT_ROOM, REPLIES_KEY, REVIEW_KEY, TEXT_KEY, type ShareStatus, type TreeEntry,
} from "@quire/ui/collab/types";
import { createReviewStore } from "@quire/ui/review";

export function serverRoomBase(apiBase: string, projectPath: string): string {
  const url = new URL(`${apiBase}${projectPath}/ws`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

export function connectRooms(
  status: ShareStatus,
  WebSocketPolyfill: typeof WebSocket,
  history: Collab["history"],
  fetchFile: Collab["fetchFile"],
  reviewChanged: () => void,
  connectionChanged: (online: boolean) => void,
) {
  let destroyed = false;
  const entries = new Map<string, { shared: SharedDoc; refs: number; dispose(): void }>();
  const room = (name: string, doc: Y.Doc) => {
    const provider = new WebsocketProvider(status.wsUrl, encodeURIComponent(name), doc, {
      WebSocketPolyfill,
      disableBc: true,
      connect: false,
      ...(status.token ? { params: { access_token: status.token } } : {}),
    });
    provider.awareness.setLocalStateField("user", awarenessUser(status.me));
    const dispose = () => {
      // The provider's close handler queues a reconnect even on intentional
      // shutdown. Detach this socket before destroying the provider.
      const socket = provider.ws;
      if (socket) {
        provider.ws = null;
        provider.wsconnected = false;
        socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
        socket.close();
      }
      provider.destroy();
      doc.destroy();
    };
    return { provider, dispose };
  };
  const projectDoc = new Y.Doc();
  const projectRoom = room(PROJECT_ROOM, projectDoc);
  const project = {
    doc: projectDoc,
    awareness: projectRoom.provider.awareness,
    tree: projectDoc.getMap<TreeEntry>("tree"),
    meta: projectDoc.getMap("meta"),
    destroy: projectRoom.dispose,
  };
  const collab: Collab = {
    status,
    project,
    history,
    fetchFile,
    docs: {
      open(path) {
        if (destroyed) throw new Error("Project rooms are closed");
        const existing = entries.get(path);
        if (existing) {
          existing.refs++;
          return existing.shared;
        }
        const doc = new Y.Doc();
        const ytext = doc.getText(TEXT_KEY);
        const { provider, dispose } = room(fileRoom(path), doc);
        const review = createReviewStore(doc);
        const reviewMap = doc.getMap(REVIEW_KEY);
        const replies = doc.getMap(REPLIES_KEY);
        reviewMap.observe(reviewChanged);
        replies.observe(reviewChanged);
        let finish: () => void;
        const ready = new Promise<void>(resolve => { finish = resolve; });
        const sync = (synced: boolean) => {
          if (!synced) return;
          provider.off("sync", sync);
          finish();
        };
        provider.on("sync", sync);
        const shared: SharedDoc = {
          path, doc, ytext, ready, review, awareness: provider.awareness, live: true,
          pending: () => false,
          flush: async () => {},
          applyExternal: () => {},
        };
        entries.set(path, {
          shared,
          refs: 1,
          dispose() {
            finish();
            reviewMap.unobserve(reviewChanged);
            replies.unobserve(reviewChanged);
            review.destroy();
            dispose();
          },
        });
        try {
          provider.connect();
        } catch (error) {
          collab.docs.release(path);
          throw error;
        }
        return shared;
      },
      release(path) {
        const entry = entries.get(path);
        if (!entry || --entry.refs > 0) return;
        entries.delete(path);
        entry.dispose();
      },
      destroy() {
        for (const entry of entries.values()) entry.dispose();
        entries.clear();
      },
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      collab.docs.destroy();
      project.destroy();
    },
  };
  projectRoom.provider.on("status", ({ status }) => connectionChanged(status === "connected"));
  return {
    collab,
    lookup: (path: string) => entries.get(path)?.shared,
    connect: () => projectRoom.provider.connect(),
    onSync(callback: () => void) {
      projectRoom.provider.on("sync", synced => { if (synced) callback(); });
    },
  };
}
