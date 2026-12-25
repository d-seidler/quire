// Notification bell: unread badge and a dropdown of mentions, replies and shared projects.
// The app injects the API (no fetch here) and decides what opening a notification means.
import "./notify.css";
import type { Notification } from "../api/server-types";
import { getLocale } from "../i18n";
import { t } from "./i18n";

export type { Notification } from "../api/server-types";

export interface NotifyApi {
  /** Newest first. */
  list(): Promise<Notification[]>;
  markRead(ids: string[] | "all"): Promise<void>;
  /** Live notifications; returns the unsubscribe function. */
  onNotification(cb: (n: Notification) => void): () => void;
}

export interface BellOptions {
  api: NotifyApi;
  onOpen(n: Notification): void;
}

export interface BellHandle {
  relabel(): void;
  destroy(): void;
}

/** Badge text: the count, "99+" above 99, empty for none. */
export function badgeText(count: number): string {
  return count <= 0 ? "" : count > 99 ? "99+" : String(count);
}

/** "gerade eben", "vor 5 Minuten", "gestern", … in the current language. */
export function relativeTime(ms: number, now = Date.now()): string {
  const seconds = Math.round((ms - now) / 1000);
  if (Math.abs(seconds) < 60) return t("justNow");
  const rtf = new Intl.RelativeTimeFormat(getLocale(), { numeric: "auto" });
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["minute", 60],
    ["hour", 3600],
    ["day", 86_400],
    ["week", 604_800],
    ["month", 2_592_000],
    ["year", 31_536_000],
  ];
  let unit = units[0];
  for (const u of units) if (Math.abs(seconds) >= u[1]) unit = u;
  return rtf.format(Math.round(seconds / unit[1]), unit[0]);
}

/** The sentence describing a notification. */
export function describe(n: Notification): string {
  const actor = n.actor?.name ?? t("someone");
  switch (n.kind) {
    case "mention":
      return t("mention", { actor, path: n.path });
    case "reply":
      return t("reply", { actor, path: n.path });
    case "shared":
      return t("shared", { actor, role: t(`role_${n.role}`) });
  }
}

const BELL_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/>' +
  '<path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>';

export function createNotificationBell(container: HTMLElement, options: BellOptions): BellHandle {
  const { api } = options;
  container.classList.add("nb");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "nb-button";
  button.setAttribute("aria-haspopup", "true");
  button.setAttribute("aria-expanded", "false");
  button.innerHTML = BELL_SVG;
  const badge = document.createElement("span");
  badge.className = "nb-badge";
  button.append(badge);

  const panel = document.createElement("div");
  panel.className = "nb-panel";
  panel.hidden = true;
  const head = document.createElement("div");
  head.className = "nb-head";
  const title = document.createElement("span");
  title.className = "nb-title";
  const markAll = document.createElement("button");
  markAll.type = "button";
  markAll.className = "nb-mark-all";
  head.append(title, markAll);
  const list = document.createElement("div");
  list.className = "nb-list";
  list.setAttribute("role", "list");
  panel.append(head, list);
  container.replaceChildren(button, panel);

  let items: Notification[] = [];
  let state: "loading" | "failed" | "ready" = "loading";
  let destroyed = false;

  const unreadCount = () => items.filter((n) => n.readAt === null).length;

  const renderBadge = () => {
    const count = unreadCount();
    badge.textContent = badgeText(count);
    badge.hidden = count === 0;
    const label = count ? t("bellUnread", { count }) : t("bell");
    button.title = label;
    button.setAttribute("aria-label", label);
    markAll.disabled = count === 0;
  };

  const renderList = () => {
    if (!items.length) {
      const p = document.createElement("p");
      p.className = "nb-empty";
      p.textContent = t(state === "failed" ? "loadFailed" : "empty");
      list.replaceChildren(p);
      return;
    }
    const now = Date.now();
    list.replaceChildren(
      ...items.map((n) => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = n.readAt === null ? "nb-item nb-unread" : "nb-item";
        row.setAttribute("role", "listitem");
        row.dataset.id = n.id;
        const dot = document.createElement("span");
        dot.className = "nb-dot";
        if (n.readAt === null) dot.title = t("unread");
        const text = document.createElement("span");
        text.className = "nb-text";
        const what = document.createElement("span");
        what.className = "nb-what";
        what.textContent = describe(n);
        const project = document.createElement("span");
        project.className = "nb-project";
        project.textContent = n.projectName;
        text.append(what, project);
        if (n.kind !== "shared" && n.excerpt) {
          const ex = document.createElement("span");
          ex.className = "nb-excerpt";
          ex.textContent = n.excerpt;
          text.append(ex);
        }
        const time = document.createElement("time");
        time.className = "nb-time";
        time.dateTime = new Date(n.createdAt).toISOString();
        time.textContent = relativeTime(n.createdAt, now);
        text.append(time);
        row.append(dot, text);
        row.addEventListener("click", () => openItem(n.id));
        return row;
      }),
    );
  };

  const render = () => {
    renderBadge();
    renderList();
  };

  const markLocal = (ids: string[] | "all") => {
    const at = Date.now();
    items = items.map((n) => (n.readAt === null && (ids === "all" || ids.includes(n.id)) ? { ...n, readAt: at } : n));
  };

  const setOpen = (open: boolean) => {
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) renderList(); // fresh relative times
  };

  const openItem = (id: string) => {
    const n = items.find((x) => x.id === id);
    if (!n) return;
    if (n.readAt === null) {
      markLocal([id]);
      void api.markRead([id]).catch(() => {});
    }
    setOpen(false);
    render();
    options.onOpen(n);
  };

  button.addEventListener("click", () => setOpen(panel.hidden));
  markAll.addEventListener("click", () => {
    markLocal("all");
    render();
    void api.markRead("all").catch(() => {});
  });
  const onDocClick = (e: MouseEvent) => {
    if (!panel.hidden && !container.contains(e.target as Node)) setOpen(false);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !panel.hidden) {
      setOpen(false);
      button.focus();
    }
  };
  document.addEventListener("click", onDocClick);
  document.addEventListener("keydown", onKey);

  const unsubscribe = api.onNotification((n) => {
    if (destroyed || items.some((x) => x.id === n.id)) return;
    items = [n, ...items];
    render();
  });

  void api.list().then(
    (initial) => {
      if (destroyed) return;
      const known = new Set(items.map((n) => n.id));
      items = [...items, ...initial.filter((n) => !known.has(n.id))].sort((a, b) => b.createdAt - a.createdAt);
      state = "ready";
      render();
    },
    () => {
      if (destroyed) return;
      state = "failed";
      render();
    },
  );

  const relabel = () => {
    title.textContent = t("title");
    markAll.textContent = t("markAll");
    render();
  };
  relabel();

  return {
    relabel,
    destroy() {
      destroyed = true;
      unsubscribe();
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKey);
      container.classList.remove("nb");
      container.replaceChildren();
    },
  };
}
