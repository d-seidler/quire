// Typed event bus between the frontend modules (sidebar, editor, viewer) and
// main.ts. Modules never import each other; they talk through this bus and
// the Backend.

import type { PdfPoint, Pos } from "./api/types";

export interface BusEvents {
  /** Open a file in the editor (and optionally move the cursor there). */
  "open-file": { path: string; pos?: Pos };
  /** Show an image or PDF of the project in the preview (not editable). */
  "preview-file": { path: string };
  /** Editor -> main: user asked to show the cursor position in the PDF. */
  "forward-sync": { path: string; pos: Pos };
  /** Viewer -> main: inverse search at this PDF point (double-click, Cmd/Ctrl-click, "← Zur Quelle"). */
  "pdf-click": { point: PdfPoint };
  /** Sidebar -> main: make this file the main file. */
  "set-main": { path: string };
  /** Editor -> main: active file, cursor, selection or open tabs changed (debounced). */
  "editor-state": import("./api/types").EditorState;
  /** Editor -> main: the active tab changed (null = no tab). */
  "active-doc": { path: string | null };
  /** Editor -> main: show/hide the review panel. */
  "toggle-review": Record<string, never>;
  /** Editor -> main: suggest mode switched (effective value). */
  "suggest-mode": { on: boolean };
  /** Any module -> status bar. */
  status: { text: string; kind?: "info" | "error" };
}

type Handler<T> = (payload: T) => void;

export class Bus {
  private handlers = new Map<keyof BusEvents, Set<Handler<never>>>();

  on<K extends keyof BusEvents>(event: K, handler: Handler<BusEvents[K]>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as Handler<never>);
    return () => set.delete(handler as Handler<never>);
  }

  emit<K extends keyof BusEvents>(event: K, payload: BusEvents[K]): void {
    for (const h of this.handlers.get(event) ?? []) (h as Handler<BusEvents[K]>)(payload);
  }
}
