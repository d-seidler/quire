// Outline panel: headings of the main file and of everything it includes, in document order.
import "./outline.css";
import type { Pos } from "../api/types";
import { t } from "./i18n";
import { resolvePath, scan } from "./scan";

export { resolvePath, scan, type ScanItem } from "./scan";

export interface OutlineOptions {
  readFile(path: string): Promise<string>;
  /** Project-relative path of the main file, null without project. */
  main(): string | null;
  onJump(path: string, pos: Pos): void;
  /** localStorage key: the header folds the list away and the choice is remembered. */
  collapseKey?: string;
}

export interface OutlineHandle {
  /** Reads the main file and its includes again. */
  refresh(): Promise<void>;
  /** Folded to its header (then nothing needs to be refreshed). */
  collapsed(): boolean;
  relabel(): void;
  destroy(): void;
}

export interface Heading {
  level: number;
  text: string;
  path: string;
  pos: Pos;
}

/** Deepest include nesting followed (guards against pathological projects). */
const MAX_DEPTH = 32;

/** Headings of `main` and its includes (recursively, each include chain at most once). */
export async function collectHeadings(main: string, readFile: (path: string) => Promise<string>): Promise<Heading[]> {
  const out: Heading[] = [];
  const visit = async (path: string, chain: Set<string>) => {
    let text: string;
    try {
      text = await readFile(path);
    } catch {
      return; // missing include: the compiler reports it
    }
    for (const item of scan(text)) {
      if (item.kind === "heading") {
        out.push({ level: item.level, text: item.text, path, pos: { line: item.line, character: item.character } });
      } else {
        const target = resolvePath(path, item.target);
        if (chain.has(target) || chain.size >= MAX_DEPTH) continue;
        await visit(target, new Set(chain).add(target));
      }
    }
  };
  await visit(main, new Set([main]));
  return out;
}

export function createOutline(container: HTMLElement, options: OutlineOptions): OutlineHandle {
  container.classList.add("ol");
  const header = document.createElement("div");
  header.className = "ol-header";
  const title = document.createElement(options.collapseKey ? "button" : "span");
  title.className = "ol-title";
  const reload = document.createElement("button");
  reload.type = "button";
  reload.className = "ol-reload";
  reload.textContent = "↻";
  reload.addEventListener("click", () => void handle.refresh());
  header.append(title, reload);
  const list = document.createElement("div");
  list.className = "ol-list";
  list.setAttribute("role", "tree");
  container.replaceChildren(header, list);

  let collapsed = false;
  const fold = (next: boolean) => {
    collapsed = next;
    container.classList.toggle("ol-collapsed", collapsed);
    title.setAttribute("aria-expanded", String(!collapsed));
  };
  if (options.collapseKey) {
    const key = options.collapseKey;
    (title as HTMLButtonElement).type = "button";
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(key);
    } catch {
      // no storage: starts open
    }
    fold(stored === "1");
    title.addEventListener("click", () => {
      fold(!collapsed);
      try {
        localStorage.setItem(key, collapsed ? "1" : "0");
      } catch {
        // not remembered
      }
      if (!collapsed) void handle.refresh();
    });
  }

  let headings: Heading[] | null = null;
  let state: "idle" | "loading" | "noMain" = "idle";
  let generation = 0;

  const render = () => {
    if (state === "noMain" || (state === "loading" && !headings) || (headings && !headings.length)) {
      const p = document.createElement("p");
      p.className = "ol-empty";
      p.textContent = t(state === "noMain" ? "noMain" : state === "loading" ? "loading" : "empty");
      list.replaceChildren(p);
      return;
    }
    const min = Math.min(...(headings ?? []).map((h) => h.level));
    list.replaceChildren(
      ...(headings ?? []).map((h) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "ol-item";
        b.setAttribute("role", "treeitem");
        b.setAttribute("aria-level", String(h.level));
        b.dataset.level = String(h.level);
        b.style.paddingLeft = `${14 + (h.level - min) * 14}px`;
        b.textContent = h.text;
        b.title = t("jump", { path: h.path, line: h.pos.line + 1 });
        b.addEventListener("click", () => options.onJump(h.path, h.pos));
        return b;
      }),
    );
  };

  const relabel = () => {
    title.textContent = t("title");
    reload.title = t("refresh");
    reload.setAttribute("aria-label", t("refresh"));
    render();
  };

  const handle: OutlineHandle = {
    async refresh() {
      const gen = ++generation;
      const main = options.main();
      if (!main) {
        state = "noMain";
        headings = null;
        render();
        return;
      }
      state = "loading";
      if (!headings) render();
      const found = await collectHeadings(main, options.readFile);
      if (gen !== generation) return;
      headings = found;
      state = "idle";
      render();
    },
    collapsed: () => collapsed,
    relabel,
    destroy() {
      generation++;
      container.classList.remove("ol", "ol-collapsed");
      container.replaceChildren();
    },
  };
  relabel();
  return handle;
}
