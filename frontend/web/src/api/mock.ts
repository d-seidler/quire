// In-memory implementation of `ApiClient` for `vite --mode mock`, screenshots and tests.
// Two users, three projects with members and invites; follows the server's role rules.

import { ApiError, type ApiClient } from "./client";
import type {
  AccessToken,
  AccountInvite,
  AdminUser,
  ErrorCode,
  Member,
  Project,
  ProjectInvite,
  Role,
  User,
  UserRef,
} from "./types";

const DAY = 86_400_000;
const ORIGIN = "https://quire.example.org";

interface MockUser extends AdminUser {
  password: string;
}

interface MockProject {
  id: string;
  name: string;
  ownerId: string;
  members: { userId: string; role: Role }[];
  mainFile: string | null;
  sizeBytes: number;
  createdAt: number;
  updatedAt: number;
}

export interface MockOptions {
  /** Start signed in as this user id (default: the admin); null starts signed out. */
  signedInAs?: string | null;
  now?: number;
}

const fail = (code: ErrorCode, status: number, message: string = code): never => {
  throw new ApiError(code, status, message);
};

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export const MOCK_ADMIN_ID = "u-dennis";
export const MOCK_USER_ID = "u-mara";

export function createMockApi(opts: MockOptions = {}): ApiClient {
  const now = opts.now ?? Date.now();
  let seq = 100;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;

  const users: MockUser[] = [
    {
      id: MOCK_ADMIN_ID,
      email: "dennis@example.org",
      name: "Dennis Seidler",
      color: "#2563eb",
      isAdmin: true,
      locale: "de",
      disabled: false,
      createdAt: now - 120 * DAY,
      projectCount: 0,
      password: "passwort123",
    },
    {
      id: MOCK_USER_ID,
      email: "mara@example.org",
      name: "Mara Lindqvist",
      color: "#db2777",
      isAdmin: false,
      locale: "en",
      disabled: false,
      createdAt: now - 40 * DAY,
      projectCount: 0,
      password: "passwort123",
    },
  ];
  const projects: MockProject[] = [
    {
      id: "p-thesis",
      name: "Masterarbeit",
      ownerId: MOCK_ADMIN_ID,
      members: [{ userId: MOCK_USER_ID, role: "edit" }],
      mainFile: "main.typ",
      sizeBytes: 2_480_000,
      createdAt: now - 90 * DAY,
      updatedAt: now - 25 * 60_000,
    },
    {
      id: "p-paper",
      name: "Paper: Kollaboratives Schreiben",
      ownerId: MOCK_USER_ID,
      members: [{ userId: MOCK_ADMIN_ID, role: "review" }],
      mainFile: "paper.typ",
      sizeBytes: 640_000,
      createdAt: now - 30 * DAY,
      updatedAt: now - 3 * 3_600_000,
    },
    {
      id: "p-cv",
      name: "Bewerbung 2027",
      ownerId: MOCK_ADMIN_ID,
      members: [],
      mainFile: "main.typ",
      sizeBytes: 38_000,
      createdAt: now - 12 * DAY,
      updatedAt: now - 6 * DAY,
    },
  ];
  const invites = new Map<string, (ProjectInvite & { token: string })[]>([
    [
      "p-thesis",
      [
        {
          id: "i-1",
          token: "tok-thesis",
          role: "review",
          email: null,
          link: null,
          createdAt: now - 2 * DAY,
          expiresAt: now + 12 * DAY,
          maxUses: 5,
          uses: 1,
        },
      ],
    ],
  ]);
  const accountInvites: (AccountInvite & { token: string })[] = [
    {
      id: "ai-1",
      token: "demo",
      email: "neu@example.org",
      makeAdmin: false,
      link: null,
      createdAt: now - DAY,
      expiresAt: now + 13 * DAY,
    },
  ];
  const tokens: AccessToken[] = [
    { id: "t-1", name: "Laptop (Desktop-App)", createdAt: now - 20 * DAY, expiresAt: now + 70 * DAY, lastUsed: now - 2 * 3_600_000 },
  ];

  let meId: string | null = opts.signedInAs === undefined ? MOCK_ADMIN_ID : opts.signedInAs;
  const done = <T>(v: T): Promise<T> => Promise.resolve(clone(v));

  const toUser = (u: MockUser): User => ({
    id: u.id,
    email: u.email,
    name: u.name,
    color: u.color,
    isAdmin: u.isAdmin,
    locale: u.locale,
  });
  const toRef = (id: string): UserRef => {
    const u = users.find((x) => x.id === id)!;
    return { id: u.id, name: u.name, email: u.email, color: u.color };
  };
  const toAdmin = (u: MockUser): AdminUser => ({
    ...toUser(u),
    disabled: u.disabled,
    createdAt: u.createdAt,
    projectCount: projects.filter((p) => p.ownerId === u.id).length,
  });

  const me = (): MockUser => {
    const u = users.find((x) => x.id === meId);
    if (!u) {
      api.onUnauthenticated?.();
      return fail("unauthenticated", 401);
    }
    return u;
  };
  const admin = (): MockUser => {
    const u = me();
    return u.isAdmin ? u : fail("forbidden", 403);
  };
  const roleOf = (p: MockProject, userId: string): Role | null =>
    p.ownerId === userId ? "owner" : (p.members.find((m) => m.userId === userId)?.role ?? null);
  const project = (id: string): { p: MockProject; role: Role } => {
    const p = projects.find((x) => x.id === id);
    const role = p ? roleOf(p, me().id) : null;
    if (!p || !role) return fail("not_found", 404);
    return { p, role };
  };
  const owned = (id: string): MockProject => {
    const { p, role } = project(id);
    return role === "owner" ? p : fail("forbidden", 403);
  };
  const summary = (p: MockProject, userId: string) => ({
    id: p.id,
    name: p.name,
    role: roleOf(p, userId)!,
    owner: toRef(p.ownerId),
    mainFile: p.mainFile,
    sizeBytes: p.sizeBytes,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  });
  const full = (p: MockProject): Project => ({
    ...summary(p, me().id),
    members: [
      { user: toRef(p.ownerId), role: "owner" as Role },
      ...p.members.map((m) => ({ user: toRef(m.userId), role: m.role })),
    ],
  });
  const newProject = (name: string): Project => {
    const trimmed = name.trim();
    if (!trimmed) fail("invalid", 400, "name must not be empty");
    const p: MockProject = {
      id: nextId("p"),
      name: trimmed,
      ownerId: me().id,
      members: [],
      mainFile: "main.typ",
      sizeBytes: 120,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    projects.push(p);
    return full(p);
  };
  const auth = (u: MockUser) => ({ user: toUser(u), csrf: "mock-csrf" });

  const api: ApiClient = {
    onUnauthenticated: null,
    base: "/api/v1",
    // The mock covers only the typed routes; the project page builds its mock project itself.
    fetch: (method, path) => Promise.reject(new ApiError("not_found", 404, `mock: no route ${method} ${path}`)),

    login({ email, password }) {
      const u = users.find((x) => x.email === email.trim().toLowerCase());
      if (!u || !password) return Promise.reject(new ApiError("bad_credentials", 401, "bad credentials"));
      if (u.disabled) return Promise.reject(new ApiError("disabled", 403, "disabled"));
      meId = u.id;
      return done(auth(u));
    },
    logout() {
      meId = null;
      return done(undefined);
    },
    async me() {
      return clone(auth(me()));
    },
    async updateMe(patch) {
      const u = me();
      if (patch.name !== undefined) u.name = patch.name.trim() || fail("invalid", 400);
      if (patch.color !== undefined) u.color = patch.color;
      if (patch.locale !== undefined) u.locale = patch.locale;
      return clone(toUser(u));
    },
    async changePassword(req) {
      const u = me();
      if (req.current !== u.password) fail("bad_credentials", 401);
      if (req.new.length < 10) fail("invalid", 400, "password too short");
      u.password = req.new;
    },
    async accountInvite(token) {
      const inv = accountInvites.find((i) => i.token === token);
      if (!inv) fail("not_found", 404);
      return { email: inv!.email, expiresAt: inv!.expiresAt };
    },
    async register(req) {
      const inv = accountInvites.find((i) => i.token === req.inviteToken);
      if (!inv) return fail("registration_closed", 403);
      const email = (inv.email ?? req.email).trim().toLowerCase();
      if (users.some((u) => u.email === email)) fail("conflict", 409, "email taken");
      if (req.password.length < 10) fail("invalid", 400, "password too short");
      const u: MockUser = {
        id: nextId("u"),
        email,
        name: req.name.trim(),
        color: "#0d9488",
        isAdmin: inv.makeAdmin,
        locale: "de",
        disabled: false,
        createdAt: Date.now(),
        projectCount: 0,
        password: req.password,
      };
      users.push(u);
      accountInvites.splice(accountInvites.indexOf(inv), 1);
      meId = u.id;
      return clone(auth(u));
    },
    async listTokens() {
      me();
      return clone(tokens);
    },
    async createToken(name, expiresInDays = 90) {
      me();
      const createdAt = Date.now();
      const t: AccessToken = { id: nextId("t"), name: name.trim() || fail("invalid", 400), createdAt, expiresAt: createdAt + expiresInDays * DAY, lastUsed: null };
      tokens.push(t);
      return { ...clone(t), token: `qt_mock${seq}x7Kp2vR9sLq4` };
    },
    async deleteToken(id) {
      me();
      const i = tokens.findIndex((t) => t.id === id);
      if (i < 0) fail("not_found", 404);
      tokens.splice(i, 1);
    },

    async listProjects() {
      const id = me().id;
      return clone(
        projects
          .filter((p) => roleOf(p, id))
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((p) => summary(p, id)),
      );
    },
    async createProject(name) {
      return clone(newProject(name));
    },
    async getProject(id) {
      return clone(full(project(id).p));
    },
    async updateProject(id, patch) {
      const { p, role } = project(id);
      if (role === "read" || role === "review") fail("forbidden", 403);
      if (patch.name !== undefined) {
        if (role !== "owner") fail("forbidden", 403);
        p.name = patch.name.trim() || fail("invalid", 400);
      }
      if (patch.mainFile !== undefined) p.mainFile = patch.mainFile;
      p.updatedAt = Date.now();
      return clone(full(p));
    },
    async deleteProject(id) {
      const p = owned(id);
      projects.splice(projects.indexOf(p), 1);
    },
    async addMember(id, email, role) {
      const p = owned(id);
      const u = users.find((x) => x.email === email.trim().toLowerCase());
      if (!u) return fail("not_found", 404, "no account with this email");
      if (roleOf(p, u.id)) fail("conflict", 409, "already a member");
      if (role === "owner") fail("invalid", 400);
      p.members.push({ userId: u.id, role });
      return clone<Member>({ user: toRef(u.id), role });
    },
    async setRole(id, userId, role) {
      const p = owned(id);
      const m = p.members.find((x) => x.userId === userId);
      if (!m) return fail("not_found", 404);
      if (role === "owner") {
        p.members = p.members.filter((x) => x !== m);
        p.members.push({ userId: p.ownerId, role: "edit" });
        p.ownerId = userId;
      } else {
        m.role = role;
      }
      return clone<Member>({ user: toRef(userId), role });
    },
    async removeMember(id, userId) {
      const { p, role } = project(id);
      const self = userId === me().id;
      if (self && role === "owner") fail("conflict", 409, "the owner cannot leave");
      if (!self && role !== "owner") fail("forbidden", 403);
      p.members = p.members.filter((m) => m.userId !== userId);
    },
    async listInvites(id) {
      owned(id);
      return clone((invites.get(id) ?? []).map(({ token: _t, ...rest }) => rest));
    },
    async createInvite(id, req) {
      owned(id);
      const token = `tok${++seq}`;
      const inv = {
        id: nextId("i"),
        token,
        role: req.role,
        email: req.email || null,
        link: null,
        createdAt: Date.now(),
        expiresAt: Date.now() + (req.expiresInDays ?? 14) * DAY,
        maxUses: req.maxUses ?? null,
        uses: 0,
      };
      invites.set(id, [...(invites.get(id) ?? []), inv]);
      const { token: _t, ...rest } = inv;
      return clone({ ...rest, link: `${ORIGIN}/invite/${token}` });
    },
    async revokeInvite(id, inviteId) {
      owned(id);
      invites.set(id, (invites.get(id) ?? []).filter((i) => i.id !== inviteId));
    },
    async inviteInfo(token) {
      me();
      for (const [pid, list] of invites) {
        const inv = list.find((i) => i.token === token);
        const p = projects.find((x) => x.id === pid);
        if (inv && p) return { projectName: p.name, role: inv.role, invitedBy: toRef(p.ownerId) };
      }
      return fail("not_found", 404);
    },
    async acceptInvite(token) {
      const u = me();
      for (const [pid, list] of invites) {
        const inv = list.find((i) => i.token === token);
        const p = projects.find((x) => x.id === pid);
        if (!inv || !p) continue;
        if (inv.maxUses !== null && inv.uses >= inv.maxUses) fail("expired", 410);
        inv.uses++;
        if (!roleOf(p, u.id)) p.members.push({ userId: u.id, role: inv.role });
        return clone(summary(p, u.id));
      }
      return fail("not_found", 404);
    },

    async adminUsers() {
      admin();
      return clone(users.map(toAdmin));
    },
    async adminUpdateUser(id, patch) {
      const self = admin();
      const u = users.find((x) => x.id === id) ?? fail("not_found", 404);
      if (u.id === self.id && (patch.isAdmin === false || patch.disabled === true)) fail("forbidden", 403);
      if (patch.name !== undefined) u.name = patch.name;
      if (patch.isAdmin !== undefined) u.isAdmin = patch.isAdmin;
      if (patch.disabled !== undefined) u.disabled = patch.disabled;
      return clone(toAdmin(u));
    },
    async adminAccountInvites() {
      admin();
      return clone(accountInvites.map(({ token: _t, ...rest }) => rest));
    },
    async adminCreateAccountInvite(req) {
      admin();
      const token = `acc${++seq}`;
      const inv = {
        id: nextId("ai"),
        token,
        email: req.email || null,
        makeAdmin: req.makeAdmin ?? false,
        link: null,
        createdAt: Date.now(),
        expiresAt: Date.now() + (req.expiresInDays ?? 14) * DAY,
      };
      accountInvites.push(inv);
      const { token: _t, ...rest } = inv;
      return clone({ ...rest, link: `${ORIGIN}/invite/account/${token}` });
    },
    async adminRevokeAccountInvite(id) {
      admin();
      const i = accountInvites.findIndex((x) => x.id === id);
      if (i >= 0) accountInvites.splice(i, 1);
    },

    zipUrl: (id) => `data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==#${id}`,
    async importZip(name, file) {
      if (file.size === 0) fail("invalid", 400, "empty file");
      return clone(newProject(name));
    },
  };
  return api;
}
