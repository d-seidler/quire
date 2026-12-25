// Backend contract. `createTauriBackend` talks to `src-tauri/src/lib.rs`;
// `createMockBackend` (mock.ts) implements the same interface in memory.

import type {
  CompileOutcome,
  Completions,
  EditorState,
  HostReply,
  HostRequest,
  McpConnection,
  FileEntry,
  FilesChanged,
  JumpTarget,
  PdfPoint,
  Pos,
  ProjectInfo,
  ReplaceSummary,
  ReviewCount,
  SearchHit,
  SearchQuery,
  UploadFile,
} from "./types";

export type Unsubscribe = () => void;

export interface Backend {
  /** Opens a project folder. `main` defaults to main.typ or the first .typ file. Triggers a compile. */
  openProject(root: string, main?: string): Promise<ProjectInfo>;
  /** Changes the main file and compiles synchronously. */
  setMainFile(path: string): Promise<CompileOutcome>;
  listFiles(): Promise<FileEntry[]>;
  readFile(path: string): Promise<string>;
  /** Raw bytes of a project file (images, PDFs) for previews; fails above 200 MB. */
  readBinary(path: string): Promise<ArrayBuffer>;
  /** Saves to disk, drops the unsaved buffer, schedules a compile. */
  writeFile(path: string, text: string): Promise<void>;
  /** Sets unsaved editor content (compiled instead of the disk file), schedules a compile. */
  updateBuffer(path: string, text: string): Promise<void>;
  /** Stored Yjs state (review data) of a local document, null if there is none. */
  readDocState(path: string): Promise<Uint8Array | null>;
  /** Stores the Yjs state of a local document in `.quire/collab/`. */
  writeDocState(path: string, state: Uint8Array): Promise<void>;
  /** Open review items per file from the stored Yjs states (files without items are left out). */
  reviewSummary(): Promise<ReviewCount[]>;
  /** Drops the unsaved buffer of a file: the compiler reads the disk file again. */
  clearBuffer(path: string): Promise<void>;
  compile(): Promise<CompileOutcome>;
  /** Writes the last good PDF to an absolute path chosen by the user; returns the page count. */
  exportPdf(target: string): Promise<number>;
  /** Bytes of the last good PDF, null if there is none yet. */
  pdf(): Promise<ArrayBuffer | null>;
  /** Editor -> PDF. */
  jumpFromCursor(path: string, pos: Pos): Promise<PdfPoint[]>;
  /** PDF -> editor. */
  jumpFromClick(point: PdfPoint): Promise<JumpTarget | null>;
  autocomplete(path: string, pos: Pos, explicit: boolean): Promise<Completions | null>;
  search(query: SearchQuery): Promise<SearchHit[]>;
  /** Replaces on disk. `paths` limits the files; omit for all matches. */
  replaceAll(query: SearchQuery, replacement: string, paths?: string[]): Promise<ReplaceSummary>;
  /** Creates an empty file (parents as needed); fails if the path exists. */
  createFile(path: string): Promise<void>;
  /** Creates a directory; fails if the path exists. */
  createDir(path: string): Promise<void>;
  /**
   * Puts files into the folder `dir` ("" = project), all or none; existing files are replaced.
   * Missing where the project is a local folder (the user copies files there directly).
   */
  uploadFiles?(dir: string, files: UploadFile[]): Promise<void>;
  /** Renames or moves a file or directory; fails if the target exists. */
  renamePath(from: string, to: string): Promise<void>;
  /** Moves a file or directory to the system trash. */
  trashPath(path: string): Promise<void>;
  /** Pushes the editor state (active file, cursor, selection, open tabs) for MCP clients. */
  updateEditorState(state: EditorState): Promise<void>;
  /** Answer to a host request (see onHostRequest). */
  hostReply(id: number, reply: HostReply): Promise<void>;
  /** Connection data of the MCP server, null if it is not running. */
  mcpConnection(): Promise<McpConnection | null>;
  /** Requests from MCP clients the editor carries out (edit, write, reveal). Reply with hostReply. */
  onHostRequest(cb: (request: HostRequest) => void): Unsubscribe;
  /** Fired after every (background) compilation. */
  onCompiled(cb: (outcome: CompileOutcome) => void): Unsubscribe;
  /** Fired when files change on disk (also after own saves). */
  onFilesChanged(cb: (event: FilesChanged) => void): Unsubscribe;
}

export async function createTauriBackend(): Promise<Backend> {
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");

  const subscribe = <T>(event: string, cb: (payload: T) => void): Unsubscribe => {
    let off: (() => void) | null = null;
    let cancelled = false;
    void listen<T>(event, (e) => cb(e.payload)).then((un) => {
      if (cancelled) un();
      else off = un;
    });
    return () => {
      cancelled = true;
      off?.();
    };
  };

  return {
    openProject: (root, main) => invoke("open_project", { root, main: main ?? null }),
    setMainFile: (path) => invoke("set_main_file", { path }),
    listFiles: () => invoke("list_files"),
    readFile: (path) => invoke("read_file", { path }),
    readBinary: (path) => invoke<ArrayBuffer>("read_binary", { path }),
    writeFile: (path, text) => invoke("write_file", { path, text }),
    updateBuffer: (path, text) => invoke("update_buffer", { path, text }),
    clearBuffer: (path) => invoke("clear_buffer", { path }),
    readDocState: async (path) => {
      const bytes = await invoke<ArrayBuffer>("doc_state_read", { path });
      return bytes.byteLength > 0 ? new Uint8Array(bytes) : null;
    },
    writeDocState: (path, state) =>
      invoke("doc_state_write", state, { headers: { "x-path": encodeURIComponent(path) } }),
    reviewSummary: () => invoke("review_summary"),
    compile: () => invoke("compile"),
    exportPdf: (target) => invoke("export_pdf", { target }),
    pdf: async () => {
      const bytes = await invoke<ArrayBuffer>("pdf");
      return bytes.byteLength > 0 ? bytes : null;
    },
    jumpFromCursor: (path, pos) => invoke("jump_from_cursor", { path, pos }),
    jumpFromClick: (point) => invoke("jump_from_click", { point }),
    autocomplete: (path, pos, explicit) => invoke("autocomplete", { path, pos, explicit }),
    search: (query) => invoke("search", { query }),
    replaceAll: (query, replacement, paths) =>
      invoke("replace_all", { query, replacement, paths: paths ?? null }),
    createFile: (path) => invoke("create_file", { path }),
    createDir: (path) => invoke("create_dir", { path }),
    renamePath: (from, to) => invoke("rename_path", { from, to }),
    trashPath: (path) => invoke("trash_path", { path }),
    updateEditorState: (state) => invoke("update_editor_state", { editor: state }),
    hostReply: (id, reply) => invoke("host_reply", { id, reply }),
    mcpConnection: () => invoke("mcp_connection"),
    onHostRequest: (cb) => subscribe("host-request", cb),
    onCompiled: (cb) => subscribe("compiled", cb),
    onFilesChanged: (cb) => subscribe("files-changed", cb),
  };
}

/** Mock backend in the browser (`npm run dev:mock` or no Tauri runtime), Tauri otherwise. */
export async function getBackend(): Promise<Backend> {
  const inTauri = "__TAURI_INTERNALS__" in window;
  if (import.meta.env.MODE === "mock" || !inTauri) {
    const { createMockBackend } = await import("./mock");
    return createMockBackend();
  }
  return createTauriBackend();
}
