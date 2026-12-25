// JSON types of quire-server used by shared UI modules (chat, notifications). Copy of the
// matching types in `frontend/web/src/api/types.ts` (mirror of `crates/quire-server/src/api.rs`);
// keep the field names identical.

export type Role = "read" | "review" | "edit" | "owner";
export type Millis = number;

export interface UserRef {
  id: string;
  name: string;
  email: string;
  color: string;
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
