import { getLocale } from "@quire/ui/i18n";
import { ApiError, createApiClient } from "../../web/src/api/client";
import type { ProjectSummary, Role, User } from "../../web/src/api/types";
import { t } from "./i18n";
import "./server-dialogs.css";

export const SERVER_KEY = "quire.server";

export interface ServerCredentials {
  url: string;
  token: string;
  /** Prefills the sign-in dialog (the password is never stored). */
  email?: string;
}

export function serverCredentials(): ServerCredentials | null {
  try {
    const saved = JSON.parse(localStorage.getItem(SERVER_KEY) ?? "null");
    if (typeof saved?.url === "string" && typeof saved.token === "string") {
      const email = typeof saved.email === "string" ? saved.email : undefined;
      return { url: normalizeServerUrl(saved.url), token: saved.token, ...(email ? { email } : {}) };
    }
  } catch {
    // An invalid saved connection can be replaced in the connection dialog.
  }
  return null;
}

function normalizeServerUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error(t("badServerUrl"));
  }
  // http: for local tests and intranet servers without HTTPS (docs/hosting.md, option C).
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(t("badServerUrl"));
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export function expireServerToken(credentials: ServerCredentials, onExpired: (url: string) => void) {
  const saved = serverCredentials();
  if (saved?.url === credentials.url && saved.token === credentials.token) {
    localStorage.removeItem(SERVER_KEY);
    onExpired(saved.url);
  }
}

/** Observe both the typed API client and direct requests such as the event stream. */
export function watchServerFetch(fetch: typeof globalThis.fetch, onExpired: (url: string) => void): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    if (response.status === 401) {
      const saved = serverCredentials();
      const url = input instanceof Request ? input.url : String(input);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (saved && url.startsWith(`${saved.url}/api/v1/`)
          && headers.get("Authorization") === `Bearer ${saved.token}`) {
        expireServerToken(saved, onExpired);
      }
    }
    return response;
  };
}

export async function authenticateServer(urlInput: string, tokenInput: string) {
  const url = normalizeServerUrl(urlInput);
  const token = tokenInput.trim();
  if (!token.startsWith("qt_") || token.length === 3 || /\s/.test(token)) {
    throw new Error(t("badServerToken"));
  }
  const api = createApiClient(`${url}/api/v1`, { token });
  let user: User;
  try {
    ({ user } = await api.me());
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) throw new Error(t("serverUnauthorized"));
    throw new Error(t("serverConnectFailed", { error: error instanceof Error ? error.message : String(error) }));
  }
  return { credentials: { url, token }, api, user };
}

export type ServerConnection = Awaited<ReturnType<typeof authenticateServer>>;

/** Name of the token the app creates for itself, e.g. "Quire Desktop (macOS)". */
function tokenName(): string {
  const ua = navigator.userAgent;
  const os = /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `Quire Desktop (${os})` : "Quire Desktop";
}

/**
 * Signs in with email and password: the server creates an access token for this app
 * (`POST /auth/token-login`, 365 days, revocable under Account on the web). The password is
 * only sent, never stored.
 */
export async function signInServer(urlInput: string, emailInput: string, password: string) {
  const url = normalizeServerUrl(urlInput);
  const email = emailInput.trim();
  if (!email.includes("@")) throw new Error(t("badServerEmail"));
  if (!password) throw new Error(t("badServerPassword"));
  const api = createApiClient(`${url}/api/v1`);
  let token: string;
  try {
    const res = await api.fetch("POST", "/auth/token-login", { email, password, name: tokenName() });
    ({ token } = (await res.json()) as { token: string });
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.code === "bad_credentials") throw new Error(t("serverBadCredentials"));
      if (error.code === "rate_limited") throw new Error(t("serverRateLimited"));
      if (error.code === "disabled") throw new Error(t("serverDisabled"));
    }
    throw new Error(t("serverConnectFailed", { error: error instanceof Error ? error.message : String(error) }));
  }
  const connection = await authenticateServer(url, token);
  return { ...connection, credentials: { ...connection.credentials, email } };
}

function modal(title: string, content: HTMLFormElement, signal?: AbortSignal) {
  const dialog = document.createElement("dialog");
  dialog.className = "quire-server-dialog";
  const heading = document.createElement("h2");
  heading.id = "quire-server-dialog-title";
  heading.textContent = title;
  dialog.setAttribute("aria-labelledby", heading.id);
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = t("cancel");
  dialog.append(heading, content, cancel);
  document.body.append(dialog);
  const close = () => {
    if (!dialog.isConnected) return;
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    dialog.remove();
    signal?.removeEventListener("abort", close);
    resolve();
  };
  let resolve!: () => void;
  const closed = new Promise<void>(done => { resolve = done; });
  cancel.onclick = close;
  dialog.oncancel = event => {
    event.preventDefault();
    close();
  };
  if (typeof dialog.showModal === "function") dialog.showModal();
  else {
    dialog.open = true;
    dialog.onkeydown = event => {
      if (event.key === "Escape") close();
    };
  }
  content.querySelector("input")?.focus();
  if (signal?.aborted) close();
  else signal?.addEventListener("abort", close, { once: true });
  return { dialog, close, closed };
}

export function connectDialog(
  saved: ServerCredentials | null,
  options?: { expiredUrl?: string; signal?: AbortSignal },
): Promise<ServerConnection | null> {
  const form = document.createElement("form");
  const input = (name: string, type: string, value = "") => {
    const node = document.createElement("input");
    node.name = name;
    node.type = type;
    node.value = value;
    return node;
  };
  const address = input("url", "text", options?.expiredUrl ?? saved?.url ?? "");
  address.inputMode = "url";
  address.placeholder = "https://quire.example.org";
  const email = input("email", "email", saved?.email ?? "");
  email.autocomplete = "username";
  const password = input("password", "password");
  password.autocomplete = "current-password";
  const hint = document.createElement("small");
  hint.textContent = t("serverSignInHint");
  // Alternative for scripts and special cases: a token created on the web.
  const advanced = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = t("serverUseToken");
  const token = input("token", "password");
  token.autocomplete = "off";
  const tokenHint = document.createElement("small");
  tokenHint.textContent = t("serverTokenHint");
  const error = document.createElement("p");
  error.setAttribute("role", "alert");
  if (options?.expiredUrl) error.textContent = t("serverTokenExpired");
  const submit = document.createElement("button");
  submit.textContent = t("connect");
  const label = (name: string, node: HTMLInputElement) => {
    const wrap = document.createElement("label");
    wrap.append(name, node);
    return wrap;
  };
  advanced.append(summary, label(t("serverToken"), token), tokenHint);
  form.append(
    label(t("serverUrl"), address), label(t("serverEmail"), email), label(t("serverPassword"), password),
    hint, advanced, error, submit,
  );
  const { dialog, close, closed } = modal(t("connectServer"), form, options?.signal);
  if (address.value) (email.value ? password : email).focus();
  let connection: ServerConnection | null = null;
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    error.textContent = "";
    submit.disabled = true;
    try {
      const authenticated = token.value.trim()
        ? await authenticateServer(address.value, token.value)
        : await signInServer(address.value, email.value, password.value);
      if (!dialog.isConnected) return;
      connection = authenticated;
      close();
    } catch (err) {
      error.textContent = (err as Error).message;
      submit.disabled = false;
    } finally {
      password.value = "";
    }
  };
  return closed.then(() => connection);
}

const roleLabels = { owner: "roleOwner", edit: "roleEdit", review: "roleReview", read: "roleRead" } as const;
const roleLabel = (role: Role) => t(roleLabels[role]);

export function projectPicker(projects: ProjectSummary[], signal?: AbortSignal): Promise<string | null> {
  const form = document.createElement("form");
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = t("searchProjects");
  search.setAttribute("aria-label", t("searchProjects"));
  const table = document.createElement("table");
  const headers = table.createTHead().insertRow();
  for (const key of ["projectName", "projectOwner", "projectRole", "projectUpdated"] as const) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = t(key);
    headers.append(th);
  }
  const body = table.createTBody();
  const empty = document.createElement("p");
  empty.textContent = t("noServerProjects");
  empty.setAttribute("role", "status");
  form.append(search, table, empty);
  form.onsubmit = event => event.preventDefault();
  const { close, closed } = modal(t("serverProjects"), form, signal);
  const date = new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium", timeStyle: "short" });
  let id: string | null = null;
  function render() {
    const query = search.value.trim().toLocaleLowerCase();
    body.replaceChildren();
    for (const project of projects) {
      if (!`${project.name} ${project.owner.name}`.toLocaleLowerCase().includes(query)) continue;
      const row = body.insertRow();
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = project.name;
      button.onclick = () => {
        id = project.id;
        close();
      };
      row.insertCell().append(button);
      row.insertCell().textContent = project.owner.name;
      row.insertCell().textContent = roleLabel(project.role);
      row.insertCell().textContent = date.format(project.updatedAt);
    }
    empty.hidden = !!body.rows.length;
  }
  search.oninput = render;
  render();
  return closed.then(() => id);
}
