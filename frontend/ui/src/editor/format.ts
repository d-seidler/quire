// Formatting commands of the button row above the text (toolbar.ts): Typst markup around the
// selection or at the start of its lines. Everything works on the syntax tree, so a command
// knows what the cursor is in, takes its own markup away again, and refuses where markup would
// break the text (code, raw text, comments).
import { snippet, startCompletion } from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

type Tree = ReturnType<typeof syntaxTree>;
type Node = ReturnType<Tree["resolveInner"]>;

export type Inline = "bold" | "italic" | "code" | "math";
export type List = "bullet" | "numbered";

export interface FormatState {
  bold: boolean;
  italic: boolean;
  code: boolean;
  math: boolean;
  /** Heading level of the line, 0 = normal text. */
  heading: number;
  list: List | null;
  /** Markup may be put around the selection. */
  inline: boolean;
  /** The line may become a heading or a list entry. */
  block: boolean;
  /** Figures, tables and display formulas may follow the line. */
  insert: boolean;
}

/** Longest wait for the parser behind the visible part (ms). */
const PARSE_MS = 50;
const treeAt = (state: EditorState, upto: number): Tree => ensureSyntaxTree(state, upto, PARSE_MS) ?? syntaxTree(state);

const MARKUP = new Set(["Typst", "Markup", "ContentBlock", "Heading", "ListItem", "EnumItem", "TermItem", "Strong", "Emph", "Ref"]);
const PLAIN = new Set(["Raw", "LineComment", "BlockComment"]);
const CODE_TOKENS = new Set(["Ident", "Int", "Float", "Numeric", "Bool", "Str", "None", "Auto"]);
const WORD = /[\p{L}\p{N}]/u;

type Context = "markup" | "math" | "code" | "plain";

function contextOf(node: Node | null): Context {
  for (let n = node; n; n = n.parent) {
    if (PLAIN.has(n.name)) return "plain";
    if (n.name === "Equation") return "math";
    if (MARKUP.has(n.name)) return "markup";
    // Other tokens (text, spaces, markers) belong to whatever contains them.
    if (n.firstChild ? !n.type.isError : CODE_TOKENS.has(n.name)) return "code";
  }
  return "markup";
}

/** What text typed at `pos` would be part of. */
function contextAt(state: EditorState, pos: number): Context {
  const tree = treeAt(state, pos);
  const left = tree.resolveInner(pos, -1);
  // A line comment goes on until the line ends.
  if (left.name === "LineComment" && pos > left.from) return "plain";
  const before = contextOf(left);
  const after = contextOf(tree.resolveInner(pos, 1));
  // Between two constructs (`$x$|`, `#f()|`) the text around them counts.
  return before === "markup" || after === "markup" ? "markup" : before;
}

/** The markup to remove: opening and closing part of a construct around the selection. */
interface Wrapped {
  open: { from: number; to: number };
  close: { from: number; to: number };
}

const TREE_NAME: Record<Inline, string> = { bold: "Strong", italic: "Emph", code: "Raw", math: "Equation" };
const FUNCTION: Partial<Record<Inline, string>> = { bold: "strong", italic: "emph" };

function wrapped(state: EditorState, node: Node, kind: Inline): Wrapped | null {
  if (node.name === TREE_NAME[kind]) {
    const first = node.firstChild;
    const last = node.lastChild;
    if (!first || !last || first.from === last.from) return null;
    if (kind === "code" && first.to - first.from !== 1) return null; // ``` blocks stay
    let open = first.to;
    let close = last.from;
    if (kind === "math") {
      // Display equations have a space or line break inside the dollars.
      while (open < close && /\s/.test(state.sliceDoc(open, open + 1))) open++;
      while (close > open && /\s/.test(state.sliceDoc(close - 1, close))) close--;
    }
    return { open: { from: first.from, to: open }, close: { from: close, to: last.to } };
  }
  // `#strong[…]`, which `wrapInline` writes inside words.
  if (node.name === "FuncCall" && FUNCTION[kind]) {
    const name = node.firstChild;
    const body = node.lastChild?.firstChild;
    const hash = node.prevSibling;
    if (!name || state.sliceDoc(name.from, name.to) !== FUNCTION[kind]) return null;
    if (body?.name !== "ContentBlock" || body.nextSibling || hash?.name !== "Hash") return null;
    const end = body.to + (state.sliceDoc(body.to, body.to + 1) === ";" ? 1 : 0);
    return { open: { from: hash.from, to: body.from + 1 }, close: { from: body.to - 1, to: end } };
  }
  return null;
}

function enclosing(state: EditorState, kind: Inline): Wrapped | null {
  const { from, to } = state.selection.main;
  const tree = treeAt(state, to);
  for (const side of [1, -1] as const) {
    for (let n: Node | null = tree.resolveInner(from, side); n; n = n.parent) {
      const w = wrapped(state, n, kind);
      if (!w) continue;
      const inside = from >= w.open.to && to <= w.close.from;
      const exactly = from === w.open.from && to === w.close.to && from !== to;
      if (inside || exactly) return w;
    }
  }
  return null;
}

// ---- Lines ----

const HEADING = /^(\s*)(=+)(?:\s+|$)/;
const LIST = /^(\s*)([-+]|\d+\.)(?:\s+|$)/;

const lineMayChange = (state: EditorState, line: { from: number; text: string }) =>
  contextAt(state, line.from + /^\s*/.exec(line.text)![0].length) === "markup";

/** A block may follow the line: it ends in text, not inside a formula or a call. */
const blockMayFollow = (state: EditorState, line: { from: number; to: number; text: string }) =>
  lineMayChange(state, line) && contextAt(state, line.to) === "markup";

const listOf = (text: string): List | null => {
  const marker = LIST.exec(text)?.[2];
  return !marker ? null : marker === "-" ? "bullet" : "numbered";
};

export function formatState(state: EditorState): FormatState {
  const { from, to } = state.selection.main;
  const line = state.doc.lineAt(from);
  const block = lineMayChange(state, line);
  return {
    bold: enclosing(state, "bold") !== null,
    italic: enclosing(state, "italic") !== null,
    code: enclosing(state, "code") !== null,
    math: enclosing(state, "math") !== null,
    heading: block ? (HEADING.exec(line.text)?.[2].length ?? 0) : 0,
    list: block ? listOf(line.text) : null,
    inline: contextAt(state, from) === "markup" && (from === to || contextAt(state, to) === "markup"),
    block,
    insert: blockMayFollow(state, state.doc.lineAt(to)),
  };
}

function dispatch(view: EditorView, changes: ChangeSpec, selection?: { anchor: number; head?: number }) {
  view.dispatch({ changes, selection, userEvent: "input.format", scrollIntoView: true });
}

/** `;` ends a function call whose next character would otherwise belong to it. */
const callEnd = (after: string) => (/^(?:[([;]|\.\p{L})/u.test(after) ? ";" : "");

function markers(state: EditorState, kind: Inline, from: number, to: number): [string, string] {
  if (kind === "math") return ["$", "$"];
  const text = state.sliceDoc(from, to);
  if (kind === "code") return text.includes("`") ? ["``` ", " ```"] : ["`", "`"];
  const char = kind === "bold" ? "*" : "_";
  const before = state.sliceDoc(Math.max(0, from - 1), from);
  const after = state.sliceDoc(to, to + 2);
  // Typst reads `*` and `_` between two letters as text, and neither spans paragraphs.
  const inWord = text !== "" && ((WORD.test(before) && WORD.test(text[0])) || (WORD.test(text[text.length - 1]) && WORD.test(after[0] ?? "")));
  if (inWord || /\n[ \t]*\n/.test(text)) return [`#${FUNCTION[kind]}[`, `]${callEnd(after)}`];
  return [char, char];
}

/** Bold, italic, code or formula: around the selection (or the word at the cursor), or off again. */
export function toggleInline(view: EditorView, kind: Inline): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const main = state.selection.main;
  const found = enclosing(state, kind);
  if (found) {
    const { open, close } = found;
    const removed = open.to - open.from;
    const move = (pos: number) => Math.min(Math.max(pos, open.to), close.from) - removed;
    dispatch(view, [open, close], { anchor: move(main.anchor), head: move(main.head) });
    return true;
  }
  if (!formatState(state).inline) return false;

  let { from, to } = main;
  if (from === to && kind !== "math") {
    const word = state.wordAt(from);
    if (word) ({ from, to } = word);
  }
  // Markers next to spaces are not markup: leave the spaces outside.
  while (from < to && /\s/.test(state.sliceDoc(from, from + 1))) from++;
  while (to > from && /\s/.test(state.sliceDoc(to - 1, to))) to--;
  const [open, close] = markers(state, kind, from, to);
  const shift = open.length;
  const selection =
    main.empty && from !== to
      ? { anchor: main.head + shift } // the cursor stays where it was in its word
      : { anchor: from + shift, head: to + shift };
  dispatch(view, from === to ? { from, insert: open + close } : [{ from, insert: open }, { from: to, insert: close }], selection);
  return true;
}

function selectedLines(state: EditorState) {
  const { from, to } = state.selection.main;
  const lines = [];
  for (let n = state.doc.lineAt(from).number; n <= state.doc.lineAt(to).number; n++) {
    const line = state.doc.line(n);
    // A selection that ends at the start of a line does not mean that line.
    if (n > state.doc.lineAt(from).number && line.from === to) break;
    lines.push(line);
  }
  return lines;
}

/** Replaces heading and list markers at the start of `line` by `marker` ("" = none). */
function lineStart(line: { from: number; text: string }, marker: string, keepIndent: boolean): ChangeSpec {
  const match = HEADING.exec(line.text) ?? LIST.exec(line.text);
  const indent = /^\s*/.exec(line.text)![0].length;
  return {
    from: line.from + (keepIndent ? indent : 0),
    to: line.from + (match ? match[0].length : indent),
    insert: marker && `${marker} `,
  };
}

/** Makes the line of the cursor a heading (`level` 1…) or normal text (0). */
export function setHeading(view: EditorView, level: number): boolean {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.from);
  if (state.readOnly || !lineMayChange(state, line)) return false;
  const changes = state.changes(lineStart(line, "=".repeat(level), level === 0));
  view.dispatch({ changes, selection: state.selection.map(changes, 1), userEvent: "input.format", scrollIntoView: true });
  return true;
}

/** Bulleted or numbered list on the selected lines, or off again when all of them are one. */
export function toggleList(view: EditorView, kind: List): boolean {
  const { state } = view;
  const all = selectedLines(state);
  const lines = all.length > 1 ? all.filter((l) => l.text.trim() !== "") : all;
  if (state.readOnly || !lines.length || !lines.every((l) => lineMayChange(state, l))) return false;
  const off = lines.every((l) => listOf(l.text) === kind);
  const marker = off ? "" : kind === "bullet" ? "-" : "+";
  const changes = state.changes(lines.map((l) => lineStart(l, marker, true)));
  view.dispatch({ changes, selection: state.selection.map(changes, 1), userEvent: "input.format", scrollIntoView: true });
  return true;
}

// ---- Inserts ----

/** CodeMirror templates only treat braces specially; a backslash stays as it is. */
const escapeSnippet = (s: string) => s.replace(/[{}]/g, "\\$&");

/** `#link("…")[selection]`, with the address to fill in. */
export function insertLink(view: EditorView, texts: { linkText: string }): boolean {
  const { state } = view;
  if (state.readOnly || !formatState(state).inline) return false;
  const { from, to } = state.selection.main;
  const text = state.sliceDoc(from, to);
  const end = callEnd(state.sliceDoc(to, to + 2));
  const address = /^https?:\/\/\S+$/.test(text) ? text : null;
  const template = address
    ? `#link("${escapeSnippet(address)}")[\${${texts.linkText}}]${end}`
    : `#link("\${https://}")[${text ? escapeSnippet(text) : `\${${texts.linkText}}`}]${end}`;
  snippet(template)(view, null, from, to);
  return true;
}

/** `@` with the list of labels and literature entries. */
export function insertReference(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly || !formatState(state).inline) return false;
  const pos = state.selection.main.to;
  // `a@b` would be an e-mail address, not a reference.
  const insert = WORD.test(state.sliceDoc(Math.max(0, pos - 1), pos)) ? " @" : "@";
  dispatch(view, { from: pos, insert }, { anchor: pos + insert.length });
  startCompletion(view);
  return true;
}

/** Inserts a block on lines of its own after the line of the selection. */
function insertBlock(view: EditorView, template: string): boolean {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.to);
  if (state.readOnly || !blockMayFollow(state, line)) return false;
  const empty = line.text.trim() === "";
  const next = line.number < state.doc.lines ? state.doc.line(line.number + 1).text.trim() : "";
  snippet((empty ? "" : "\n\n") + template + (next ? "\n" : ""))(view, null, empty ? line.from : line.to, line.to);
  return true;
}

export const insertEquation = (view: EditorView): boolean => insertBlock(view, "$ ${} $");

/** Figure with an image; the file is chosen from the list of the project's files. */
export function insertFigure(view: EditorView, texts: { caption: string; label: string }): boolean {
  const done = insertBlock(
    view,
    `#figure(\n  image("\${}", width: 80%),\n  caption: [\${${texts.caption}}],\n) <fig:\${${texts.label}}>`,
  );
  if (done) startCompletion(view);
  return done;
}

export const insertTable = (view: EditorView, texts: { caption: string; label: string; column: string }): boolean =>
  insertBlock(
    view,
    `#figure(\n  table(\n    columns: 3,\n    [*\${${texts.column} 1}*], [*\${${texts.column} 2}*], [*\${${texts.column} 3}*],\n` +
      `    [\${}], [], [],\n    [], [], [],\n  ),\n  caption: [\${${texts.caption}}],\n) <tab:\${${texts.label}}>`,
  );
