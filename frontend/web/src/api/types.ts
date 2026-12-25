// JSON types of the quire-server REST API. Mirror of `crates/quire-server/src/api.rs`
// (field names fixed); routes: `crates/quire-server/src/lib.rs`. Ids are UUID strings,
// times Unix milliseconds. All routes are under `/api/v1`.

export type Role = "read" | "review" | "edit" | "owner";
export type Locale = "de" | "en";
export type Millis = number;

export interface User {
  id: string;
  email: string;
  name: string;
  color: string;
  isAdmin: boolean;
  locale: Locale;
}

export interface UserRef {
  id: string;
  name: string;
  email: string;
  color: string;
}

export interface AuthState {
  user: User;
  /** Header `X-Quire-CSRF` for every non-GET request. */
  csrf: string;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface RegisterRequest {
  inviteToken?: string | null;
  email: string;
  name: string;
  password: string;
}

export interface UpdateMe {
  name?: string;
  color?: string;
  locale?: Locale;
}

export interface ChangePassword {
  current: string;
  new: string;
}

export interface AccountInviteInfo {
  email: string | null;
  expiresAt: Millis;
}

export interface AccessToken {
  id: string;
  name: string;
  createdAt: Millis;
  expiresAt: Millis;
  lastUsed: Millis | null;
}

export type TokenValidity = 30 | 90 | 365;

export interface CreatedToken extends AccessToken {
  token: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  role: Role;
  owner: UserRef;
  mainFile: string | null;
  sizeBytes: number;
  createdAt: Millis;
  updatedAt: Millis;
}

export interface Member {
  user: UserRef;
  role: Role;
}

export interface Project extends ProjectSummary {
  members: Member[];
}

export interface ProjectInvite {
  id: string;
  role: Role;
  email: string | null;
  /** Only in the answer to POST. */
  link: string | null;
  createdAt: Millis;
  expiresAt: Millis;
  maxUses: number | null;
  uses: number;
}

export interface CreateProjectInvite {
  role: Exclude<Role, "owner">;
  email?: string | null;
  expiresInDays?: number | null;
  maxUses?: number | null;
}

export interface ProjectInviteInfo {
  projectName: string;
  role: Role;
  invitedBy: UserRef | null;
}

export interface AdminUser extends User {
  disabled: boolean;
  createdAt: Millis;
  projectCount: number;
}

export interface AdminUpdateUser {
  name?: string;
  isAdmin?: boolean;
  disabled?: boolean;
}

export interface AccountInvite {
  id: string;
  email: string | null;
  makeAdmin: boolean;
  link: string | null;
  createdAt: Millis;
  expiresAt: Millis;
}

export interface CreateAccountInvite {
  email?: string | null;
  makeAdmin?: boolean;
  expiresInDays?: number | null;
}

// ---- wave 2 ----------------------------------------------------------------

export interface ThreadSummary {
  id: string;
  path: string;
  author: UserRef;
  quote: string;
  text: string;
  replyCount: number;
  createdAt: Millis;
  resolvedAt: Millis | null;
  resolvedBy: UserRef | null;
  lastActivity: Millis;
}

export interface ChatMessage {
  id: string;
  projectId: string;
  author: UserRef;
  body: string;
  createdAt: Millis;
}

export type NotificationKind =
  | { kind: "mention"; path: string; threadId: string; excerpt: string }
  | { kind: "reply"; path: string; threadId: string; excerpt: string }
  | { kind: "shared"; role: Role };

export type Notification = NotificationKind & {
  id: string;
  projectId: string;
  projectName: string;
  actor: UserRef | null;
  createdAt: Millis;
  readAt: Millis | null;
};

export interface FontInfo {
  family: string;
  file: string;
  url: string;
}

export type ErrorCode =
  | "invalid"
  | "unauthenticated"
  | "unauthorized"
  | "bad_credentials"
  | "csrf"
  | "forbidden"
  | "disabled"
  | "not_found"
  | "conflict"
  | "expired"
  | "too_large"
  | "rate_limited"
  | "registration_closed"
  | "internal";

/** Error body of every 4xx/5xx answer. */
export interface ErrorBody {
  error: { code: ErrorCode; message: string };
}
