import { afterEach, beforeEach, describe as group, expect, it, vi } from "vitest";
import type { Notification } from "../api/server-types";
import { checkBundles, setLocale } from "../i18n";
import { type NotifyApi, badgeText, createNotificationBell, describe, relativeTime } from "./index";

const NOW = Date.now();
const olga = { id: "u1", name: "Olga", email: "o@example.org", color: "#123456" };

let seq = 0;
function note(kind: "mention" | "reply" | "shared", extra: Partial<Notification> = {}): Notification {
  const base = {
    id: `n${++seq}`,
    projectId: "p1",
    projectName: "Paper",
    actor: olga,
    createdAt: NOW - seq * 60_000,
    readAt: null,
  };
  const body =
    kind === "shared"
      ? { kind, role: "edit" as const }
      : { kind, path: "main.typ", threadId: "c1", excerpt: "Bitte prüfen" };
  return { ...base, ...body, ...extra } as Notification;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

class FakeApi implements NotifyApi {
  items: Notification[] = [];
  marked: (string[] | "all")[] = [];
  listeners = new Set<(n: Notification) => void>();
  async list() {
    return this.items;
  }
  async markRead(ids: string[] | "all") {
    this.marked.push(ids);
  }
  onNotification(cb: (n: Notification) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  push(n: Notification) {
    for (const cb of this.listeners) cb(n);
  }
}

group("notify helpers", () => {
  beforeEach(() => setLocale("de"));

  it("formats the badge", () => {
    expect(badgeText(0)).toBe("");
    expect(badgeText(7)).toBe("7");
    expect(badgeText(120)).toBe("99+");
  });

  it("describes each kind", () => {
    expect(describe(note("mention"))).toBe("Olga hat dich in main.typ erwähnt");
    expect(describe(note("reply", { actor: null }))).toBe("Jemand hat in main.typ geantwortet");
    expect(describe(note("shared"))).toBe("Olga hat das Projekt mit dir geteilt (Bearbeiten)");
    setLocale("en");
    expect(describe(note("mention"))).toBe("Olga mentioned you in main.typ");
  });

  it("formats relative times", () => {
    expect(relativeTime(NOW - 10_000, NOW)).toBe("gerade eben");
    expect(relativeTime(NOW - 5 * 60_000, NOW)).toBe("vor 5 Minuten");
    expect(relativeTime(NOW - 2 * 3600_000, NOW)).toBe("vor 2 Stunden");
  });

  it("has texts in both languages", () => {
    expect(checkBundles()).toEqual([]);
  });
});

group("createNotificationBell", () => {
  let container: HTMLElement;
  let api: FakeApi;

  beforeEach(() => {
    setLocale("de");
    container = document.createElement("div");
    document.body.append(container);
    api = new FakeApi();
  });
  afterEach(() => container.remove());

  const badge = () => container.querySelector<HTMLElement>(".nb-badge")!;
  const bell = () => container.querySelector<HTMLButtonElement>(".nb-button")!;
  const panel = () => container.querySelector<HTMLElement>(".nb-panel")!;

  it("shows the unread count and the list", async () => {
    api.items = [note("mention", { createdAt: NOW - 60_000 }), note("reply"), note("shared", { readAt: NOW })];
    createNotificationBell(container, { api, onOpen: () => {} });
    await flush();
    expect(badge().textContent).toBe("2");
    expect(badge().hidden).toBe(false);
    expect(bell().getAttribute("aria-label")).toBe("Benachrichtigungen (2 ungelesen)");
    expect(panel().hidden).toBe(true);
    bell().click();
    expect(panel().hidden).toBe(false);
    const rows = container.querySelectorAll(".nb-item");
    expect(rows).toHaveLength(3);
    expect(rows[0].classList.contains("nb-unread")).toBe(true);
    expect(rows[2].classList.contains("nb-unread")).toBe(false);
    expect(rows[0].querySelector(".nb-what")?.textContent).toBe("Olga hat dich in main.typ erwähnt");
    expect(rows[0].querySelector(".nb-project")?.textContent).toBe("Paper");
    expect(rows[0].querySelector(".nb-excerpt")?.textContent).toBe("Bitte prüfen");
    expect(rows[0].querySelector(".nb-time")?.textContent).toBe("vor 1 Minute");
    expect(rows[2].querySelector(".nb-excerpt")).toBeNull();
  });

  it("marks read and opens on click", async () => {
    const first = note("mention");
    api.items = [first, note("reply")];
    const onOpen = vi.fn();
    createNotificationBell(container, { api, onOpen });
    await flush();
    bell().click();
    container.querySelector<HTMLElement>(`.nb-item[data-id="${first.id}"]`)!.click();
    expect(api.marked).toEqual([[first.id]]);
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: first.id }));
    expect(panel().hidden).toBe(true);
    expect(badge().textContent).toBe("1");
  });

  it("marks all as read", async () => {
    api.items = [note("mention"), note("reply")];
    createNotificationBell(container, { api, onOpen: () => {} });
    await flush();
    bell().click();
    container.querySelector<HTMLButtonElement>(".nb-mark-all")!.click();
    expect(api.marked).toEqual(["all"]);
    expect(badge().hidden).toBe(true);
    expect(container.querySelectorAll(".nb-unread")).toHaveLength(0);
    expect(container.querySelector<HTMLButtonElement>(".nb-mark-all")!.disabled).toBe(true);
  });

  it("adds live notifications once", async () => {
    createNotificationBell(container, { api, onOpen: () => {} });
    await flush();
    expect(badge().hidden).toBe(true);
    const n = note("reply");
    api.push(n);
    api.push(n);
    expect(badge().textContent).toBe("1");
    bell().click();
    expect(container.querySelectorAll(".nb-item")).toHaveLength(1);
  });

  it("closes on outside click and Escape", async () => {
    createNotificationBell(container, { api, onOpen: () => {} });
    await flush();
    bell().click();
    document.body.click();
    expect(panel().hidden).toBe(true);
    bell().click();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(panel().hidden).toBe(true);
    expect(container.querySelector(".nb-empty")?.textContent).toBe("Keine Benachrichtigungen");
  });

  it("relabels and cleans up", async () => {
    const handle = createNotificationBell(container, { api, onOpen: () => {} });
    await flush();
    setLocale("en");
    handle.relabel();
    expect(container.querySelector(".nb-mark-all")?.textContent).toBe("Mark all as read");
    handle.destroy();
    expect(api.listeners.size).toBe(0);
    expect(container.childElementCount).toBe(0);
  });
});
