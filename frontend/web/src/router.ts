// Client-side routes of the web app (History API). The server answers unknown non-API paths
// with index.html, so every route below can be loaded directly.

export type Route =
  | { name: "login"; next: string | null }
  | { name: "register"; token: string }
  | { name: "invite"; token: string }
  | { name: "projects" }
  | { name: "project"; id: string }
  | { name: "admin" }
  | { name: "account" };

const DEFAULT_PATH = "/projects";

function segment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Route of a path (`/invite/abc?x=1`); unknown paths give the dashboard. */
export function parseRoute(path: string): Route {
  const url = new URL(path, "http://x");
  const parts = url.pathname.split("/").filter(Boolean).map(segment);
  const [a, b, c] = parts;
  if (a === "login" && parts.length === 1) return { name: "login", next: url.searchParams.get("next") };
  if (a === "invite" && b === "account" && c && parts.length === 3) return { name: "register", token: c };
  if (a === "invite" && b && b !== "account" && parts.length === 2) return { name: "invite", token: b };
  if (a === "project" && b && parts.length === 2) return { name: "project", id: b };
  if (a === "admin" && parts.length === 1) return { name: "admin" };
  if (a === "account" && parts.length === 1) return { name: "account" };
  return { name: "projects" };
}

export function routePath(route: Route): string {
  const enc = encodeURIComponent;
  switch (route.name) {
    case "login":
      return route.next ? loginPath(route.next) : "/login";
    case "register":
      return `/invite/account/${enc(route.token)}`;
    case "invite":
      return `/invite/${enc(route.token)}`;
    case "project":
      return `/project/${enc(route.id)}`;
    case "projects":
      return DEFAULT_PATH;
    default:
      return `/${route.name}`;
  }
}

/** Only same-origin app paths are followed after login (no `//evil`, no loop to /login). */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return DEFAULT_PATH;
  // URL parsing drops tabs/newlines and reads `\` as `/` (`/\t/evil` → `//evil`): only accept
  // what still resolves to this origin.
  if (/[\u0000-\u001f\u007f\\]/.test(next)) return DEFAULT_PATH;
  let url: URL;
  try {
    url = new URL(next, "http://x");
  } catch {
    return DEFAULT_PATH;
  }
  if (url.origin !== "http://x") return DEFAULT_PATH;
  if (parseRoute(next).name === "login") return DEFAULT_PATH;
  return next;
}

export function loginPath(next: string): string {
  const target = safeNext(next);
  return target === DEFAULT_PATH ? "/login" : `/login?next=${encodeURIComponent(target)}`;
}

/** Routes reachable without an account. */
export function isPublic(route: Route): boolean {
  return route.name === "login" || route.name === "register";
}

export interface Router {
  /** Current path with query (`/login?next=…`). */
  path(): string;
  route(): Route;
  go(path: string, opts?: { replace?: boolean }): void;
  start(): void;
  destroy(): void;
}

/** Calls `onRoute` on start, on `go` and on back/forward. Unknown paths are replaced by /projects. */
export function createRouter(onRoute: (route: Route, path: string) => void, win: Window = window): Router {
  const current = () => win.location.pathname + win.location.search;

  const emit = () => {
    const path = current();
    const route = parseRoute(path);
    if (route.name === "projects" && win.location.pathname !== DEFAULT_PATH) {
      win.history.replaceState(null, "", DEFAULT_PATH);
      onRoute(route, DEFAULT_PATH);
      return;
    }
    onRoute(route, path);
  };

  const onPop = () => emit();
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.("a");
    if (!a || a.target || a.hasAttribute("download")) return;
    const href = a.getAttribute("href");
    if (!href || !href.startsWith("/") || href.startsWith("//") || href.startsWith("/api/")) return;
    e.preventDefault();
    router.go(href);
  };

  const router: Router = {
    path: current,
    route: () => parseRoute(current()),
    go(path, opts) {
      if (path !== current()) {
        if (opts?.replace) win.history.replaceState(null, "", path);
        else win.history.pushState(null, "", path);
      }
      emit();
    },
    start() {
      win.addEventListener("popstate", onPop);
      win.document.addEventListener("click", onClick);
      emit();
    },
    destroy() {
      win.removeEventListener("popstate", onPop);
      win.document.removeEventListener("click", onClick);
    },
  };
  return router;
}
