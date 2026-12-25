// Shared types of collaboration, review and history.
// Mirror of `crates/quire-collab/src/lib.rs` and `crates/quire-history/src/lib.rs`
// (JSON field names are fixed). Protocol: docs/zusammenarbeit.md.

/** What a token allows. Read < Review < Edit < Owner. */
import { storedAiSuffix } from "./i18n";

export type Role = "read" | "review" | "edit" | "owner";

export const ROLE_RANK: Record<Role, number> = { read: 0, review: 1, edit: 2, owner: 3 };

/** Can change text directly (otherwise only suggestions/comments or nothing). */
export const canEdit = (role: Role) => ROLE_RANK[role] >= ROLE_RANK.edit;
/** Can suggest and comment. */
export const canReview = (role: Role) => ROLE_RANK[role] >= ROLE_RANK.review;

/** Author of changes, comments and suggestions. */
export interface CollabUser {
  /**
   * Stable id: "u:<uuid>" for accounts of a quire-server, random per installation for local
   * humans, "ai:<name>" for AI agents.
   */
  id: string;
  name: string;
  /** CSS colour, e.g. "#2f7ed8". */
  color: string;
  kind: "human" | "ai";
}

/** The AI agent (Claude via MCP). Its changes are always attributed to this user. */
export const AI_USER: CollabUser = { id: "ai:claude", name: `Claude${storedAiSuffix}`, color: "#8b5cf6", kind: "ai" };

// ---- Yjs schema (per text file: room "file:<path>") ----------------------
// Schema version 2 only ADDS optional fields to version 1:
// `mentions`, `edited`, `resolvedBy`, `resolvedAt` on comments and replies, and the project
// meta key `trackChanges`. Old data stays valid; old clients ignore the new fields.
// doc.getText(TEXT_KEY)       content
// doc.getMap(REVIEW_KEY)      id -> ReviewItem (plain JSON object, replaced as a whole)
// doc.getMap(REPLIES_KEY)     id -> Reply (plain JSON object)
// Project room "project": doc.getMap("tree") path -> TreeEntry, doc.getMap("meta") { main }.

export const TEXT_KEY = "text";
export const REVIEW_KEY = "review";
export const REPLIES_KEY = "replies";
export const PROJECT_ROOM = "project";
export const fileRoom = (path: string) => `file:${path}`;

/** `Y.relativePositionToJSON(...)` result (opaque here). */
export type RelPosJSON = unknown;

interface ItemBase {
  id: string;
  author: CollabUser;
  /** Unix ms. */
  time: number;
}

/**
 * Suggested insertion: the text between `start` and `end` is in the document
 * (and in the PDF) but not yet accepted. Accept = drop the item, reject =
 * delete the text. `start` uses assoc 0 (first inserted char), `end` assoc -1
 * (last inserted char).
 */
export interface InsertItem extends ItemBase {
  kind: "insert";
  start: RelPosJSON;
  end: RelPosJSON;
}

/**
 * Suggested deletion: `text` was removed from the document at `at` (it is not
 * in the PDF any more). Accept = drop the item, reject = insert `text` at `at`.
 */
export interface DeleteItem extends ItemBase {
  kind: "delete";
  at: RelPosJSON;
  text: string;
}

/** Comment on a text range; replies live in REPLIES_KEY with `parent` = this id. */
export interface CommentItem extends ItemBase {
  kind: "comment";
  start: RelPosJSON;
  end: RelPosJSON;
  text: string;
  /** Commented text at the time of commenting (shown if the range is gone). */
  quote: string;
  resolved: boolean;
  /** v2: CollabUser ids mentioned with @ in `text` (notifications on the server). */
  mentions?: string[];
  /** v2: Unix ms of the last edit of `text`. */
  edited?: number;
  /** v2: who resolved it and when (set with `resolved`, removed when reopened). */
  resolvedBy?: CollabUser;
  resolvedAt?: number;
}

export type ReviewItem = InsertItem | DeleteItem | CommentItem;

export interface Reply {
  id: string;
  parent: string;
  author: CollabUser;
  time: number;
  text: string;
  /** v2: CollabUser ids mentioned with @. */
  mentions?: string[];
  /** v2: Unix ms of the last edit. */
  edited?: number;
}

// ---- track changes (v2) ------------------------------------------------------
// Project room: doc.getMap("meta").get(TRACK_CHANGES_KEY) is a TrackChanges object (plain JSON,
// replaced as a whole). Written by owner/edit only. Local projects keep it in the app.

export const TRACK_CHANGES_KEY = "trackChanges";

/** Like Overleaf: on for everyone, or per person (overrides `everyone`). */
export interface TrackChanges {
  everyone: boolean;
  /** CollabUser id -> on/off. */
  users: Record<string, boolean>;
}

export const TRACK_CHANGES_OFF: TrackChanges = { everyone: false, users: {} };

/** Whether `userId` with `role` records suggestions. The review role always does. */
export function isTracking(tc: TrackChanges | null | undefined, userId: string, role: Role): boolean {
  if (role === "review") return true;
  const t = tc ?? TRACK_CHANGES_OFF;
  return t.users[userId] ?? t.everyone;
}

/** Someone who can be @mentioned (project members; locally only the AI and oneself). */
export interface MentionCandidate {
  id: string;
  name: string;
  color: string;
}

// ---- server (crates/quire-collab) ------------------------------------------

export interface TreeEntry {
  path: string;
  isDir: boolean;
  size: number;
  /** Unix ms. */
  mtime: number;
}

export interface ServerInfo {
  project: string;
  protocol: number;
  role: Role;
  main: string | null;
  history: boolean;
}

export interface Grant {
  token: string;
  role: Role;
  label: string;
}

export interface Peer {
  id: number;
  user: string;
  role: Role;
  room: string;
  grant: string;
}

// ---- history (crates/quire-history) ----------------------------------------

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed";

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  oldPath: string | null;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface Version {
  rev: string;
  /** Unix ms. */
  time: number;
  authors: string[];
  message: string;
  labels: string[];
  files: ChangedFile[];
}

export interface FileDiff {
  path: string;
  status: ChangeStatus;
  oldPath: string | null;
  oldText: string | null;
  newText: string | null;
  binary: boolean;
}

/** HTTP history API of the server (see crates/quire-collab/src/lib.rs). */
export interface HistoryApi {
  list(limit: number, before?: string): Promise<Version[]>;
  version(rev: string): Promise<Version>;
  /** `to` omitted = current state. */
  diff(from: string, to?: string, path?: string): Promise<FileDiff[]>;
  fileAt(rev: string, path: string): Promise<ArrayBuffer | null>;
  snapshot(message: string): Promise<Version | null>;
  label(rev: string, name: string): Promise<void>;
  unlabel(rev: string, name: string): Promise<void>;
  /** Puts the file's state at `rev` back (after a safety snapshot). */
  restore(rev: string, path: string): Promise<Version | null>;
  note(author: string, text: string): Promise<void>;
}

// ---- sharing (app side, implemented by src-tauri) ---------------------------

/**
 * local  = files of this computer, no server (review data and history in `.quire/`);
 * remote = "Cloud": client of a quire-server on another device, several people at once.
 */
export type ShareMode = "local" | "remote";

export interface Invite extends Grant {
  /** Link to paste into "Mit Projekt verbinden", e.g. "quire://192.168.1.5:39400/?token=…". */
  link: string;
}

export interface ShareStatus {
  mode: ShareMode;
  /** http base URL of the cloud server ("" in local mode). */
  serverUrl: string;
  /** ws URL for y-websocket (`…/ws`, "" in local mode). */
  wsUrl: string;
  /** Token this app uses ("" in local mode). */
  token: string;
  role: Role;
  me: CollabUser;
  /** Invites of the cloud project (owners only). */
  invites: Invite[];
  /** Connected people (owners only). */
  peers: Peer[];
}
