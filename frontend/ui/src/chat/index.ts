// Project chat panel: messages grouped by day and author, own messages on the right, older
// messages load when scrolled to the top. The app injects the API (no fetch here).
import "./chat.css";
import type { ChatMessage } from "../api/server-types";
import { getLocale } from "../i18n";
import { t } from "./i18n";

export type { ChatMessage } from "../api/server-types";

export interface ChatApi {
  /** Messages oldest → newest; with `before` (Unix ms) only older ones. Empty = no more. */
  list(before?: number): Promise<ChatMessage[]>;
  post(body: string): Promise<ChatMessage>;
  /** Live messages of the project (own ones included); returns the unsubscribe function. */
  onMessage(cb: (m: ChatMessage) => void): () => void;
}

export interface ChatOptions {
  api: ChatApi;
  me: () => { id: string };
  /** Unread count while the panel is hidden (0 when shown again). */
  onUnread?(count: number): void;
}

export interface ChatHandle {
  focus(): void;
  setVisible(v: boolean): void;
  relabel(): void;
  destroy(): void;
}

/** Longest message body (server limit). */
export const MAX_BODY = 4000;
/** Distance from the top (px) that loads older messages. */
const TOP_THRESHOLD = 24;
/** Distance from the bottom (px) within which new messages keep the list scrolled down. */
const STICKY_BOTTOM = 48;

function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** "Heute", "Gestern" or the date in the current language. */
export function dayLabel(ms: number, now = Date.now()): string {
  if (dayKey(ms) === dayKey(now)) return t("today");
  if (dayKey(ms) === dayKey(now - 86_400_000)) return t("yesterday");
  return new Date(ms).toLocaleDateString(getLocale(), { day: "numeric", month: "long", year: "numeric" });
}

function timeLabel(ms: number): string {
  return new Date(ms).toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
}

export interface ChatGroup {
  day: string;
  authorId: string;
  messages: ChatMessage[];
}

/** Consecutive messages of the same author on the same day form one group. */
export function groupMessages(messages: ChatMessage[]): ChatGroup[] {
  const groups: ChatGroup[] = [];
  for (const m of messages) {
    const day = dayKey(m.createdAt);
    const last = groups[groups.length - 1];
    if (last && last.day === day && last.authorId === m.author.id) last.messages.push(m);
    else groups.push({ day, authorId: m.author.id, messages: [m] });
  }
  return groups;
}

export function createChatPanel(container: HTMLElement, options: ChatOptions): ChatHandle {
  const { api } = options;
  container.classList.add("chat");
  const list = document.createElement("div");
  list.className = "chat-list";
  list.setAttribute("role", "log");
  list.setAttribute("aria-live", "polite");
  const status = document.createElement("p");
  status.className = "chat-status";
  const form = document.createElement("form");
  form.className = "chat-form";
  const input = document.createElement("textarea");
  input.className = "chat-input";
  input.rows = 2;
  input.maxLength = MAX_BODY;
  const send = document.createElement("button");
  send.type = "submit";
  send.className = "chat-send";
  const error = document.createElement("p");
  error.className = "chat-error";
  error.hidden = true;
  form.append(input, send);
  container.replaceChildren(list, error, form);

  let messages: ChatMessage[] = [];
  let state: "loading" | "failed" | "ready" = "loading";
  let loadingOlder = false;
  let noMore = false;
  let visible = true;
  let unread = 0;
  let destroyed = false;
  let errorKey: string | null = null;

  const atBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight <= STICKY_BOTTOM;
  const scrollToBottom = () => {
    list.scrollTop = list.scrollHeight;
  };

  const render = () => {
    if (state !== "ready" || !messages.length) {
      status.textContent = t(state === "loading" ? "loading" : state === "failed" ? "loadFailed" : "empty");
      list.replaceChildren(status);
      return;
    }
    const me = options.me().id;
    const nodes: HTMLElement[] = [];
    let day: string | null = null;
    for (const g of groupMessages(messages)) {
      if (g.day !== day) {
        day = g.day;
        const sep = document.createElement("div");
        sep.className = "chat-day";
        sep.textContent = dayLabel(g.messages[0].createdAt);
        nodes.push(sep);
      }
      const own = g.authorId === me;
      const group = document.createElement("div");
      group.className = own ? "chat-group chat-own" : "chat-group";
      const author = g.messages[0].author;
      const head = document.createElement("div");
      head.className = "chat-author";
      head.style.color = author.color;
      head.textContent = own ? t("you") : author.name;
      head.title = author.email;
      group.style.setProperty("--chat-author", author.color);
      group.append(head);
      for (const m of g.messages) {
        const msg = document.createElement("div");
        msg.className = "chat-msg";
        msg.dataset.id = m.id;
        const body = document.createElement("span");
        body.className = "chat-body";
        body.textContent = m.body;
        const time = document.createElement("time");
        time.className = "chat-time";
        time.dateTime = new Date(m.createdAt).toISOString();
        time.textContent = timeLabel(m.createdAt);
        msg.append(body, time);
        group.append(msg);
      }
      nodes.push(group);
    }
    list.replaceChildren(...nodes);
  };

  const setUnread = (n: number) => {
    if (n === unread) return;
    unread = n;
    options.onUnread?.(n);
  };

  /** Adds messages (deduplicated by id), keeps the order by time. */
  const merge = (incoming: ChatMessage[]) => {
    const known = new Set(messages.map((m) => m.id));
    const fresh = incoming.filter((m) => !known.has(m.id));
    if (!fresh.length) return 0;
    messages = [...messages, ...fresh].sort((a, b) => a.createdAt - b.createdAt);
    return fresh.length;
  };

  const loadOlder = async () => {
    if (state !== "ready" || loadingOlder || noMore || !messages.length) return;
    loadingOlder = true;
    const before = messages[0].createdAt;
    const height = list.scrollHeight;
    try {
      const older = await api.list(before);
      if (destroyed) return;
      if (!older.length) noMore = true;
      merge(older);
    } catch {
      // try again on the next scroll
    } finally {
      loadingOlder = false;
    }
    if (destroyed) return;
    render();
    // Keep the message that was on top in place.
    list.scrollTop += list.scrollHeight - height;
  };

  list.addEventListener("scroll", () => {
    if (list.scrollTop <= TOP_THRESHOLD) void loadOlder();
  });

  const showError = (key: string | null) => {
    errorKey = key;
    error.hidden = key === null;
    error.textContent = key ? t(key) : "";
  };

  const submit = async () => {
    const body = input.value.trim();
    if (!body) return;
    send.disabled = true;
    showError(null);
    try {
      const m = await api.post(body);
      if (destroyed) return;
      input.value = "";
      if (state !== "ready") state = "ready";
      merge([m]);
      render();
      scrollToBottom();
    } catch {
      if (!destroyed) showError("sendFailed");
    } finally {
      send.disabled = false;
    }
  };

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void submit();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void submit();
    }
  });

  const unsubscribe = api.onMessage((m) => {
    if (destroyed) return;
    const stick = atBottom();
    if (!merge([m])) return;
    if (state !== "ready") state = "ready";
    render();
    if (stick || m.author.id === options.me().id) scrollToBottom();
    if (!visible && m.author.id !== options.me().id) setUnread(unread + 1);
  });

  void api.list().then(
    (initial) => {
      if (destroyed) return;
      merge(initial);
      state = "ready";
      render();
      scrollToBottom();
    },
    () => {
      if (destroyed) return;
      if (!messages.length) state = "failed";
      render();
    },
  );

  const relabel = () => {
    input.placeholder = t("placeholder");
    input.setAttribute("aria-label", t("placeholder"));
    send.textContent = t("send");
    showError(errorKey);
    render();
  };
  relabel();

  return {
    focus() {
      input.focus();
    },
    setVisible(v) {
      visible = v;
      if (v) {
        setUnread(0);
        scrollToBottom();
      }
    },
    relabel,
    destroy() {
      destroyed = true;
      unsubscribe();
      container.classList.remove("chat");
      container.replaceChildren();
    },
  };
}
