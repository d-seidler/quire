import "./margin.css";
import { relativeTime, t } from "./i18n";

export interface OverviewThread {
  id: string;
  path: string;
  author: { name: string; color: string; kind?: "human" | "ai" };
  quote: string;
  text: string;
  time: number;
  lastActivity: number;
  replyCount: number;
  resolved: boolean;
}

export interface ReviewOverviewSource {
  list(): Promise<OverviewThread[]>;
  onChange(cb: () => void): () => void;
  /** Opens the file and focuses the thread after the file is open. */
  open(path: string, id: string): void;
}

export function createReviewOverview(container: HTMLElement, { source }: { source: ReviewOverviewSource }) {
  const doc = container.ownerDocument;
  const root = doc.createElement("section");
  root.className = "review-overview";
  const filters = doc.createElement("div");
  filters.className = "review-overview-filters";
  const list = doc.createElement("div");
  list.className = "review-overview-list";
  root.append(filters, list);
  container.append(root);
  let filter: "open" | "resolvedFilter" | "all" = "open";
  let threads: OverviewThread[] = [];
  let status: "loading" | "loadError" | null = "loading";
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const buttons = (["open", "resolvedFilter", "all"] as const).map((key) => {
    const button = doc.createElement("button");
    button.type = "button";
    button.onclick = () => {
      filter = key;
      render();
    };
    filters.append(button);
    return { key, button };
  });

  function render() {
    for (const { key, button } of buttons) {
      button.textContent = t(key);
      button.setAttribute("aria-pressed", String(key === filter));
    }
    list.replaceChildren();
    const groups = new Map<string, OverviewThread[]>();
    for (const thread of threads) {
      if (filter !== "all" && thread.resolved !== (filter === "resolvedFilter")) continue;
      const group = groups.get(thread.path) ?? [];
      group.push(thread);
      groups.set(thread.path, group);
    }
    if (status || !groups.size) {
      const message = doc.createElement("p");
      message.setAttribute("role", "status");
      message.textContent = t(status ?? "empty");
      list.append(message);
      return;
    }
    for (const [path, group] of groups) {
      const section = doc.createElement("section");
      const heading = doc.createElement("h3");
      heading.textContent = path;
      section.append(heading);
      for (const thread of group) {
        const row = doc.createElement("button");
        row.type = "button";
        row.className = "review-overview-thread";
        row.style.setProperty("--card-color", thread.author.color);
        const meta = doc.createElement("strong");
        const quote = doc.createElement("q");
        const body = doc.createElement("span");
        meta.textContent = [thread.author.name, thread.author.kind === "ai" ? t("ai") : "",
          relativeTime(thread.lastActivity), t("replies", { count: thread.replyCount }),
          thread.resolved ? t("resolvedFilter") : ""].filter(Boolean).join(" · ");
        quote.textContent = thread.quote;
        body.textContent = thread.text;
        row.append(meta);
        if (thread.quote) row.append(quote);
        row.append(body);
        row.onclick = () => source.open(path, thread.id);
        section.append(row);
      }
      list.append(section);
    }
  }

  async function reload() {
    clearTimeout(timer);
    const request = ++generation;
    if (!threads.length) {
      status = "loading";
      render();
    }
    try {
      const result = await source.list();
      if (request !== generation) return;
      threads = [...result].sort((a, b) => b.lastActivity - a.lastActivity);
      status = null;
    } catch {
      if (request !== generation) return;
      status = "loadError";
    }
    render();
  }

  const unsubscribe = source.onChange(() => {
    clearTimeout(timer);
    timer = setTimeout(reload, 300);
  });
  void reload();
  return {
    reload,
    relabel: render,
    destroy() {
      generation++;
      clearTimeout(timer);
      unsubscribe();
      root.remove();
    },
  };
}
