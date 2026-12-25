// Mirror of `crates/quire-core/src/types.rs`. Change both together.
//
// Conventions:
// - Project paths are relative to the project root with `/` separators.
// - Text positions: 0-based line, 0-based column in UTF-16 code units
//   (identical to CodeMirror's notion of a column).
// - PDF points: typographic points (1/72 in), origin top-left of the page,
//   y downwards, 0-based page index.

export interface Pos {
  line: number;
  character: number;
}

export interface TextRange {
  start: Pos;
  end: Pos;
}

export interface SourceLocation {
  path: string;
  pos: Pos;
}

export interface PdfPoint {
  page: number;
  x: number;
  y: number;
}

export type Severity = "error" | "warning";

export interface Diagnostic {
  severity: Severity;
  message: string;
  /** Project-relative path or e.g. "@preview/unify:0.7.1/lib.typ"; null if not tied to a file. */
  path: string | null;
  range: TextRange | null;
  hints: string[];
}

export interface CompileOutcome {
  ok: boolean;
  diagnostics: Diagnostic[];
  /** Increases with every successful compilation. */
  pdfVersion: number;
  pageCount: number;
  durationMs: number;
}

export type JumpTarget =
  | { kind: "source"; location: SourceLocation }
  | { kind: "url"; url: string }
  | { kind: "position"; point: PdfPoint };

export type CompletionKind =
  | "syntax"
  | "func"
  | "type"
  | "param"
  | "constant"
  | "path"
  | "package"
  | "label"
  | "font"
  | "symbol";

export interface CompletionItem {
  label: string;
  kind: CompletionKind;
  /** Text to insert with Typst-IDE snippet placeholders (`${}`, `${name}`); null = label. */
  apply: string | null;
  detail: string | null;
}

export interface Completions {
  /** Start of the text the completion replaces (up to the cursor). */
  from: Pos;
  items: CompletionItem[];
}

export interface FileEntry {
  path: string;
  isDir: boolean;
}

export interface FilesChanged {
  paths: string[];
  /** Files/dirs were created, removed or renamed: reload the tree. */
  structureChanged: boolean;
}

export interface SearchQuery {
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  /** Optional glob relative to the project root, e.g. "kapitel/**\/*.typ". */
  include: string | null;
}

export interface SearchHit {
  path: string;
  range: TextRange;
  lineText: string;
}

export interface ReplaceSummary {
  filesChanged: number;
  replacements: number;
  changedPaths: string[];
}

export interface ProjectInfo {
  root: string;
  main: string;
  files: FileEntry[];
}

// ---- MCP bridge (mirror of crates/quire-mcp/src/host.rs and src-tauri) ----

export interface OpenFile {
  path: string;
  dirty: boolean;
}

/** What the user is looking at; pushed to the backend for MCP clients. */
export interface EditorState {
  path: string | null;
  cursor: Pos | null;
  /** Selected text, null if nothing is selected. */
  selection: string | null;
  open: OpenFile[];
}

/** Request from an MCP client that the editor must carry out. */
export type HostRequest =
  | { id: number; kind: "edit"; path: string; oldString: string; newString: string; replaceAll: boolean }
  | { id: number; kind: "write"; path: string; text: string }
  | { id: number; kind: "reveal"; path: string; line: number; showPdf: boolean }
  | { id: number; kind: "review"; path: string }
  | { id: number; kind: "comment"; path: string; quote: string; text: string; replyTo: string | null };

export type HostReply = { ok: true; replacements?: number; data?: unknown } | { ok: false; error: string };

/** Open review items of one project file (from its stored Yjs state). */
export interface ReviewCount {
  path: string;
  /** Suggested insertions and deletions. */
  suggestions: number;
  /** Unresolved comments. */
  comments: number;
  /** Items of the above written by an AI agent. */
  ai: number;
}

/** Connection data of the MCP server (null while it is not running). */
export interface McpConnection {
  url: string;
  port: number;
  token: string;
  /** Ready-to-paste `claude mcp add …` command. */
  command: string;
}

/** A file to upload; `path` is relative to the target folder (dropped folders keep theirs). */
export interface UploadFile {
  path: string;
  data: Blob;
}
