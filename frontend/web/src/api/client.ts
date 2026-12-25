// Typed client of the quire-server REST API (routes: `crates/quire-server/src/lib.rs`).
// Keeps the CSRF token from login/register/`me` and sends it as `X-Quire-CSRF` on every
// non-GET request. Errors throw `ApiError` with the server's error code.

import type {
  AccessToken,
  AccountInvite,
  AccountInviteInfo,
  AdminUpdateUser,
  AdminUser,
  AuthState,
  ChangePassword,
  CreateAccountInvite,
  CreatedToken,
  CreateProjectInvite,
  ErrorBody,
  ErrorCode,
  LoginRequest,
  Member,
  Project,
  ProjectInvite,
  ProjectInviteInfo,
  ProjectSummary,
  RegisterRequest,
  Role,
  TokenValidity,
  UpdateMe,
  User,
} from "./types";

export const CSRF_HEADER = "X-Quire-CSRF";

export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface UpdateProject {
  name?: string;
  mainFile?: string;
}

/** One method per route of "Routes, wave 1" plus the ZIP routes of wave 2. */
export interface ApiClient {
  /** Called on `unauthenticated`, or any 401 when using a bearer token. */
  onUnauthenticated: (() => void) | null;

  login(req: LoginRequest): Promise<AuthState>;
  logout(): Promise<void>;
  me(): Promise<AuthState>;
  updateMe(patch: UpdateMe): Promise<User>;
  changePassword(req: ChangePassword): Promise<void>;
  accountInvite(token: string): Promise<AccountInviteInfo>;
  register(req: RegisterRequest): Promise<AuthState>;
  listTokens(): Promise<AccessToken[]>;
  createToken(name: string, expiresInDays?: TokenValidity): Promise<CreatedToken>;
  deleteToken(id: string): Promise<void>;

  listProjects(): Promise<ProjectSummary[]>;
  createProject(name: string): Promise<Project>;
  getProject(id: string): Promise<Project>;
  updateProject(id: string, patch: UpdateProject): Promise<Project>;
  deleteProject(id: string): Promise<void>;
  addMember(id: string, email: string, role: Role): Promise<Member>;
  setRole(id: string, userId: string, role: Role): Promise<Member>;
  removeMember(id: string, userId: string): Promise<void>;
  listInvites(id: string): Promise<ProjectInvite[]>;
  createInvite(id: string, req: CreateProjectInvite): Promise<ProjectInvite>;
  revokeInvite(id: string, inviteId: string): Promise<void>;
  inviteInfo(token: string): Promise<ProjectInviteInfo>;
  acceptInvite(token: string): Promise<ProjectSummary>;

  adminUsers(): Promise<AdminUser[]>;
  adminUpdateUser(id: string, patch: AdminUpdateUser): Promise<AdminUser>;
  adminAccountInvites(): Promise<AccountInvite[]>;
  adminCreateAccountInvite(req: CreateAccountInvite): Promise<AccountInvite>;
  adminRevokeAccountInvite(id: string): Promise<void>;

  /** The API base path, e.g. "/api/v1" (for EventSource and WebSocket URLs). */
  readonly base: string;
  /**
   * Any other route (wave 3: files, history, threads, chat, notifications). `path` is relative to
   * `base`. Sends the CSRF header on non-GET requests; a plain object body is sent as JSON, a
   * string, Blob, ArrayBuffer or FormData as is. A non-2xx answer throws `ApiError` (and calls
   * `onUnauthenticated` on 401), like every other method.
   */
  fetch(method: string, path: string, body?: unknown): Promise<Response>;

  /** URL of `GET /projects/{id}/zip` (for a download link). */
  zipUrl(id: string): string;
  importZip(name: string, file: Blob): Promise<Project>;
}

const STATUS_CODES: Record<number, ErrorCode> = {
  400: "invalid",
  401: "unauthenticated",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  410: "expired",
  413: "too_large",
  422: "invalid",
  429: "rate_limited",
};

async function toApiError(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as Partial<ErrorBody>;
    if (body.error && typeof body.error.code === "string") {
      return new ApiError(body.error.code, res.status, body.error.message ?? "");
    }
  } catch {
    // not JSON (proxy error page and the like)
  }
  return new ApiError(STATUS_CODES[res.status] ?? "internal", res.status, res.statusText || `HTTP ${res.status}`);
}

const enc = encodeURIComponent;

export function createApiClient(base = "/api/v1", opts?: { token?: string }): ApiClient {
  let csrf: string | null = null;
  const token = opts?.token;

  async function send(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;
    else if (method !== "GET" && csrf) headers[CSRF_HEADER] = csrf;
    let payload: BodyInit | undefined;
    if (body instanceof FormData || body instanceof Blob || body instanceof ArrayBuffer || typeof body === "string") {
      payload = body;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await fetch(base + path, {
        method, headers, body: payload, credentials: token === undefined ? "same-origin" : "omit",
      });
    } catch (err) {
      throw new ApiError("internal", 0, err instanceof Error ? err.message : String(err));
    }
    if (!res.ok) {
      const err = await toApiError(res);
      if (err.code === "unauthenticated" || (token !== undefined && res.status === 401)) {
        csrf = null;
        client.onUnauthenticated?.();
      }
      throw err;
    }
    return res;
  }

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await send(method, path, body);
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  const auth = async (p: Promise<AuthState>): Promise<AuthState> => {
    const state = await p;
    csrf = state.csrf;
    return state;
  };

  const client: ApiClient = {
    onUnauthenticated: null,
    base,
    fetch: send,

    login: (req) => auth(request("POST", "/auth/login", req)),
    async logout() {
      await request<void>("POST", "/auth/logout");
      csrf = null;
    },
    me: () => auth(request("GET", "/auth/me")),
    updateMe: (patch) => request("PATCH", "/auth/me", patch),
    changePassword: (req) => request("POST", "/auth/password", req),
    accountInvite: (token) => request("GET", `/auth/account-invites/${enc(token)}`),
    register: (req) => auth(request("POST", "/auth/register", req)),
    listTokens: () => request("GET", "/auth/tokens"),
    createToken: (name, expiresInDays) => request("POST", "/auth/tokens", { name, expiresInDays }),
    deleteToken: (id) => request("DELETE", `/auth/tokens/${enc(id)}`),

    listProjects: () => request("GET", "/projects"),
    createProject: (name) => request("POST", "/projects", { name }),
    getProject: (id) => request("GET", `/projects/${enc(id)}`),
    updateProject: (id, patch) => request("PATCH", `/projects/${enc(id)}`, patch),
    deleteProject: (id) => request("DELETE", `/projects/${enc(id)}`),
    addMember: (id, email, role) => request("POST", `/projects/${enc(id)}/members`, { email, role }),
    setRole: (id, userId, role) => request("PUT", `/projects/${enc(id)}/members/${enc(userId)}`, { role }),
    removeMember: (id, userId) => request("DELETE", `/projects/${enc(id)}/members/${enc(userId)}`),
    listInvites: (id) => request("GET", `/projects/${enc(id)}/invites`),
    createInvite: (id, req) => request("POST", `/projects/${enc(id)}/invites`, req),
    revokeInvite: (id, inviteId) => request("DELETE", `/projects/${enc(id)}/invites/${enc(inviteId)}`),
    inviteInfo: (token) => request("GET", `/invites/${enc(token)}`),
    acceptInvite: (token) => request("POST", `/invites/${enc(token)}/accept`),

    adminUsers: () => request("GET", "/admin/users"),
    adminUpdateUser: (id, patch) => request("PATCH", `/admin/users/${enc(id)}`, patch),
    adminAccountInvites: () => request("GET", "/admin/account-invites"),
    adminCreateAccountInvite: (req) => request("POST", "/admin/account-invites", req),
    adminRevokeAccountInvite: (id) => request("DELETE", `/admin/account-invites/${enc(id)}`),

    zipUrl: (id) => `${base}/projects/${enc(id)}/zip`,
    importZip(name, file) {
      const form = new FormData();
      form.append("name", name);
      form.append("file", file);
      return request("POST", "/projects/import", form);
    },
  };
  return client;
}
