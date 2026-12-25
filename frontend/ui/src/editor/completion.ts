// Autocompletion backed by the Typst IDE (backend.autocomplete).

import { snippet, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import type { CompletionItem, CompletionKind, Completions, Pos } from "../api/types";
import type { EditorState } from "@codemirror/state";
import { hasPlaceholder, toCmSnippet } from "./snippet";
import { offsetToPos, posToOffset } from "./positions";
import { resolvePath, thumbnailInfo, type ReadBinary } from "./paththumb";

const KIND_TYPES: Record<CompletionKind, string> = {
  syntax: "keyword",
  func: "function",
  type: "type",
  param: "property",
  constant: "constant",
  path: "file",
  package: "namespace",
  label: "label",
  font: "font",
  symbol: "symbol",
};

/** What path completions need to show a thumbnail. */
export interface ThumbnailContext {
  /** The file the completion happens in (paths are relative to it). */
  fromFile: string;
  readBinary: ReadBinary;
}

/** typst-ide labels path completions with the string literal, quotes included. */
const unquote = (s: string) => (s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);

export function toCmCompletion(item: CompletionItem, thumbs?: ThumbnailContext): Completion {
  const c: Completion = { label: item.label, type: KIND_TYPES[item.kind] ?? "text" };
  if (item.detail) c.info = item.detail;
  if (item.apply !== null && item.apply !== item.label) {
    c.apply = hasPlaceholder(item.apply) ? snippet(toCmSnippet(item.apply)) : item.apply;
  }
  if (item.kind === "path" && thumbs) {
    const resolved = resolvePath(thumbs.fromFile, unquote(item.label));
    const info = resolved && thumbnailInfo(resolved, thumbs.readBinary, item.detail);
    if (info) c.info = info;
  }
  return c;
}

export interface CompletionDeps {
  /** Path of the file the state belongs to, null if none. */
  pathOf(state: EditorState): string | null;
  /** Makes sure the backend sees the current text before asking it. */
  flush(path: string): Promise<void>;
  autocomplete(path: string, pos: Pos, explicit: boolean): Promise<Completions | null>;
  /** Reads project files for thumbnails of image/PDF path completions. */
  readBinary?(path: string): Promise<ArrayBuffer>;
}

/**
 * Contexts in which completion opens while typing: `#ident`, `@label`, `<label`
 * and field access `ident.field`. Elsewhere (prose) only explicit completion
 * (Ctrl-Space) asks the backend, since every request first flushes the buffer.
 */
const IMPLICIT_TRIGGER = /(?:[#@<]|[\p{L}\p{N}_]\.)[\p{L}\p{N}_.:-]*$/u;

/**
 * A string literal that is the first argument of a call (`image("bil`) or the
 * target of `include "kap/`: typst-ide offers file paths there.
 */
const PATH_TRIGGER = /(?:[\p{L}\p{N}_-]\(\s*|(?:#|^\s*|[{;]\s*)include\s+)"[^"\n]*$/u;

/** Whether completion opens without Ctrl-Space for this text before the cursor. */
export function firesImplicitly(before: string): boolean {
  return IMPLICIT_TRIGGER.test(before) || PATH_TRIGGER.test(before);
}

export function backendCompletionSource(deps: CompletionDeps): CompletionSource {
  return async (ctx) => {
    const path = deps.pathOf(ctx.state);
    if (!path) return null;
    if (!ctx.explicit && !ctx.matchBefore(IMPLICIT_TRIGGER) && !ctx.matchBefore(PATH_TRIGGER)) return null;
    await deps.flush(path);
    if (ctx.aborted) return null;
    const res = await deps.autocomplete(path, offsetToPos(ctx.state.doc, ctx.pos), ctx.explicit);
    if (!res || ctx.aborted || res.items.length === 0) return null;
    const readBinary = deps.readBinary?.bind(deps);
    const thumbs = readBinary ? { fromFile: path, readBinary } : undefined;
    return {
      from: Math.min(posToOffset(ctx.state.doc, res.from), ctx.pos),
      options: res.items.map((item) => toCmCompletion(item, thumbs)),
      // Paths keep filtering across `/`; typing further re-asks on anything else.
      validFor: res.items.some((i) => i.kind === "path") ? /^"?[^"\n]*$/ : /^[\p{L}\p{N}_.:-]*$/u,
    };
  };
}
