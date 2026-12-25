import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Notification } from "@quire/ui/notify";
import type { MenuItem } from "@quire/ui/shell";
import { createMockApi, MOCK_ADMIN_ID } from "../api/mock";
import type { User } from "../api/types";
import type { PageContext } from "../context";

// The workspace itself is tested in @quire/ui/workspace; here only what the page hands it.
const ws = vi.hoisted(() => ({
  options: null as Record<string, unknown> | null,
  attached: [] as { name?: string; main: string }[],
  focused: [] as [string, string][],
  names: [] as string[],
  destroyed: 0,
}));

vi.mock("@quire/ui/workspace", () => ({
  mountWorkspace: (_el: HTMLElement, options: Record<string, unknown>) => {
    ws.options = options;
    return {
      attach: async (info: { main: string }, view: { name?: string }) => void ws.attached.push({ name: view.name, main: info.main }),
      focusThread: async (path: string, id: string) => void ws.focused.push([path, id]),
      setProjectName: (name: string) => void ws.names.push(name),
      refreshRole() {},
      reportError() {},
      margin: null,
      destroy: () => void ws.destroyed++,
    };
  },
}));

const { notificationPath, renderProject } = await import("./project");
const { openMockProject } = await import("./project-mock");
const { takeFlash } = await import("./flash");

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

let api: ReturnType<typeof createMockApi>;
let me: User;
let go: ReturnType<typeof vi.fn>;

function context(path = "/project/p-thesis"): PageContext {
  return { api, me, path, go, setMe() {} } as PageContext;
}

beforeEach(async () => {
  api = createMockApi();
  me = (await api.me()).user;
  go = vi.fn();
  Object.assign(ws, { options: null, attached: [], focused: [], names: [], destroyed: 0 });
});

afterEach(() => {
  document.body.replaceChildren();
});

describe("project page", () => {
  it("shows an error with a way back when the project cannot be opened", async () => {
    const page = renderProject(context(), "p-thesis", { open: () => Promise.reject(new Error("kaputt")) });
    await flush();
    expect(page.querySelector(".w-project-error .w-form-error")?.textContent).toBe("kaputt");
    expect(page.querySelector<HTMLAnchorElement>(".w-project-error a")?.getAttribute("href")).toBe("/projects");
    expect(ws.options).toBeNull();
  });

  it("opens the mock project in the workspace", async () => {
    const opened: Awaited<ReturnType<typeof openMockProject>>[] = [];
    const page = renderProject(context("/project/p-thesis?thread=t-1&path=main.typ"), "p-thesis", {
      open: async (c, id) => {
        const p = await openMockProject(c.api, id, c.me!);
        opened.push(p);
        return p;
      },
    });
    document.body.append(page);
    await flush();
    const o = ws.options!;
    expect(ws.attached).toEqual([{ name: "Masterarbeit", main: "main.typ" }]);
    expect(ws.focused).toEqual([["main.typ", "t-1"]]);
    expect(o.chat).toBeDefined();
    expect(o.trackChanges).toBeDefined();
    expect((o.mentionCandidates as () => unknown[])().length).toBe(2);
    const menu = (o.menu as (d: MenuItem[]) => MenuItem[])([]);
    expect(menu.map((i) => i.id)).toEqual(["projects", "account", "zip"]);
    menu.find((i) => i.id === "account")!.run();
    expect(go).toHaveBeenCalledWith("/account");
    const topBar = o.topBar as HTMLElement[];
    expect(topBar.some((b) => b.classList.contains("w-project-share"))).toBe(true);
    expect(topBar.some((b) => b.classList.contains("w-menu-wrap"))).toBe(true);

    // Notifications of other projects navigate.
    const notify = o.notify as { projectId(): string; onOpen(n: Notification): void };
    expect(notify.projectId()).toBe("p-thesis");
    const n = (await opened[0].notify.list()).find((x) => x.projectId === "p-paper" && x.kind === "reply")!;
    notify.onOpen(n);
    expect(go).toHaveBeenCalledWith("/project/p-paper?thread=t-paper&path=paper.typ");

    // Connection hint, project changes, removal.
    const offline = topBar.find((b) => b.classList.contains("w-project-offline"))!;
    expect(offline.hidden).toBe(true);
    opened[0].emitConnection(false);
    expect(offline.hidden).toBe(false);
    opened[0].emitProjectChange({ ...opened[0].project(), name: "Neu" });
    expect(ws.names).toContain("Neu");
    opened[0].emitRemoved();
    expect(go).toHaveBeenCalledWith("/projects");
    expect(takeFlash()).toContain("Neu");

    page.destroy?.();
    expect(ws.destroyed).toBe(1);
  });

  it("builds links for notifications", () => {
    const base = { id: "n", projectId: "p 1", projectName: "P", actor: null, createdAt: 0, readAt: null };
    expect(notificationPath({ ...base, kind: "shared", role: "edit" })).toBe("/project/p%201");
    expect(notificationPath({ ...base, kind: "mention", path: "a/b.typ", threadId: "t", excerpt: "" })).toBe(
      "/project/p%201?thread=t&path=a%2Fb.typ",
    );
  });
});

describe("mock project", () => {
  it("has members, chat, notifications and a seeded review", async () => {
    const p = await openMockProject(api, "p-thesis", me);
    try {
      expect(p.me.id).toBe(`u:${MOCK_ADMIN_ID}`);
      expect(p.members().map((m) => m.name)).toEqual(["Dennis Seidler", "Mara Lindqvist"]);
      expect((await p.chat.list()).length).toBeGreaterThan(2);
      const notes = await p.notify.list();
      expect(notes.filter((n) => n.kind === "mention")).toHaveLength(1);

      const doc = p.collab.docs.open("main.typ");
      await doc.ready;
      const items = doc.review!.items().map((x) => x.item);
      expect(items.map((i) => i.kind).sort()).toEqual(["comment", "insert"]);
      const comment = items.find((i) => i.kind === "comment")!;
      expect(comment.kind === "comment" && comment.mentions).toEqual([p.me.id]);
      expect(doc.review!.replies(comment.id)).toHaveLength(1);
      const mention = notes.find((n) => n.kind === "mention");
      expect(mention?.kind === "mention" && mention.threadId).toBe(comment.id);
      p.collab.docs.release("main.typ");

      p.trackChanges.set({ everyone: true, users: {} });
      expect(p.trackChanges.get().everyone).toBe(true);
      expect((await p.overview(() => {}).list()).length).toBe(3);
    } finally {
      p.destroy();
    }
  });
});
