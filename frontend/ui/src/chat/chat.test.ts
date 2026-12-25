import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../api/server-types";
import { checkBundles, setLocale } from "../i18n";
import { type ChatApi, createChatPanel, dayLabel, groupMessages } from "./index";

const DAY = 86_400_000;
const NOW = new Date(2026, 11, 8, 12, 0).getTime();

const user = (id: string, name = id) => ({ id, name, email: `${id}@example.org`, color: "#123456" });

let seq = 0;
const msg = (author: string, body: string, createdAt: number): ChatMessage => ({
  id: `m${++seq}`,
  projectId: "p1",
  author: user(author, author.toUpperCase()),
  body,
  createdAt,
});

const flush = () => new Promise((r) => setTimeout(r, 0));

class FakeApi implements ChatApi {
  pages: ChatMessage[][] = [];
  calls: (number | undefined)[] = [];
  posted: string[] = [];
  failPost = false;
  listeners = new Set<(m: ChatMessage) => void>();

  async list(before?: number) {
    this.calls.push(before);
    return this.pages.shift() ?? [];
  }
  async post(body: string) {
    if (this.failPost) throw new Error("offline");
    this.posted.push(body);
    return msg("me", body, NOW + this.posted.length);
  }
  onMessage(cb: (m: ChatMessage) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  push(m: ChatMessage) {
    for (const cb of this.listeners) cb(m);
  }
}

describe("chat helpers", () => {
  beforeEach(() => setLocale("de"));

  it("groups consecutive messages by author and day", () => {
    const groups = groupMessages([
      msg("a", "1", NOW - DAY),
      msg("a", "2", NOW),
      msg("a", "3", NOW + 1000),
      msg("b", "4", NOW + 2000),
      msg("a", "5", NOW + 3000),
    ]);
    expect(groups.map((g) => [g.authorId, g.messages.map((m) => m.body).join()])).toEqual([
      ["a", "1"],
      ["a", "2,3"],
      ["b", "4"],
      ["a", "5"],
    ]);
  });

  it("labels today and yesterday", () => {
    expect(dayLabel(NOW, NOW)).toBe("Heute");
    expect(dayLabel(NOW - DAY, NOW)).toBe("Gestern");
    expect(dayLabel(NOW - 5 * DAY, NOW)).toContain("2026");
  });

  it("has texts in both languages", () => {
    expect(checkBundles()).toEqual([]);
  });
});

describe("createChatPanel", () => {
  let container: HTMLElement;
  let api: FakeApi;

  beforeEach(() => {
    setLocale("de");
    container = document.createElement("div");
    document.body.append(container);
    api = new FakeApi();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    container.remove();
  });

  const open = (onUnread?: (n: number) => void) =>
    createChatPanel(container, { api, me: () => ({ id: "me" }), onUnread });

  it("renders groups, own messages right and authors in colour", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    api.pages = [[msg("bob", "Hallo", NOW - DAY), msg("me", "Hi", NOW), msg("me", "Na?", NOW + 1)]];
    open();
    await flush();
    const groups = container.querySelectorAll(".chat-group");
    expect(groups).toHaveLength(2);
    expect(groups[0].classList.contains("chat-own")).toBe(false);
    expect(groups[0].querySelector(".chat-author")?.textContent).toBe("BOB");
    expect((groups[0].querySelector(".chat-author") as HTMLElement).style.color).toBe("rgb(18, 52, 86)");
    expect(groups[1].classList.contains("chat-own")).toBe(true);
    expect(groups[1].querySelectorAll(".chat-msg")).toHaveLength(2);
    expect([...container.querySelectorAll(".chat-day")].map((d) => d.textContent)).toEqual(["Gestern", "Heute"]);
  });

  it("shows an empty state", async () => {
    open();
    await flush();
    expect(container.querySelector(".chat-status")?.textContent).toBe("Noch keine Nachrichten");
  });

  it("sends with Enter, not with Shift+Enter, and trims", async () => {
    api.pages = [[]];
    open();
    await flush();
    const input = container.querySelector("textarea")!;
    input.value = "  Zeile 1";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
    await flush();
    expect(api.posted).toEqual([]);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(api.posted).toEqual(["Zeile 1"]);
    expect(input.value).toBe("");
    expect(container.querySelectorAll(".chat-msg")).toHaveLength(1);
    // The same message arriving live is not shown twice.
    const own = container.querySelector<HTMLElement>(".chat-msg")!.dataset.id!;
    api.push({ ...msg("me", "Zeile 1", NOW), id: own });
    expect(container.querySelectorAll(".chat-msg")).toHaveLength(1);
  });

  it("keeps the text and shows an error when sending fails", async () => {
    api.failPost = true;
    open();
    await flush();
    const input = container.querySelector("textarea")!;
    input.value = "wichtig";
    container.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(input.value).toBe("wichtig");
    const error = container.querySelector<HTMLElement>(".chat-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe("Nachricht konnte nicht gesendet werden");
  });

  it("counts unread messages of others while hidden", async () => {
    const onUnread = vi.fn();
    const chat = open(onUnread);
    await flush();
    chat.setVisible(false);
    api.push(msg("bob", "1", NOW));
    api.push(msg("me", "eigene", NOW + 1));
    api.push(msg("bob", "2", NOW + 2));
    expect(onUnread).toHaveBeenLastCalledWith(2);
    chat.setVisible(true);
    expect(onUnread).toHaveBeenLastCalledWith(0);
    api.push(msg("bob", "3", NOW + 3));
    expect(onUnread).toHaveBeenLastCalledWith(0);
    expect(container.querySelectorAll(".chat-msg")).toHaveLength(4);
  });

  it("loads older messages when scrolled to the top, until there are none", async () => {
    const first = msg("bob", "neu", NOW);
    api.pages = [[first], [msg("bob", "alt", NOW - 1000)], []];
    open();
    await flush();
    const list = container.querySelector<HTMLElement>(".chat-list")!;
    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
    await flush();
    expect(api.calls).toEqual([undefined, first.createdAt]);
    expect([...container.querySelectorAll(".chat-body")].map((b) => b.textContent)).toEqual(["alt", "neu"]);
    list.dispatchEvent(new Event("scroll"));
    await flush();
    list.dispatchEvent(new Event("scroll"));
    await flush();
    expect(api.calls).toHaveLength(3);
  });

  it("relabels and cleans up", async () => {
    const chat = open();
    await flush();
    setLocale("en");
    chat.relabel();
    expect(container.querySelector("button")?.textContent).toBe("Send");
    expect(container.querySelector(".chat-status")?.textContent).toBe("No messages yet");
    chat.destroy();
    expect(api.listeners.size).toBe(0);
    expect(container.childElementCount).toBe(0);
  });
});
