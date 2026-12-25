// Conversion between contract positions (0-based line, UTF-16 column) and
// CodeMirror document offsets. Both clamp, because positions coming from the
// backend can refer to an older version of the text.

import type { Text } from "@codemirror/state";
import type { Pos } from "../api/types";

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

export function posToOffset(doc: Text, pos: Pos): number {
  if (pos.line < 0) return 0;
  if (pos.line >= doc.lines) return doc.length;
  const line = doc.line(pos.line + 1);
  let col = Math.max(0, Math.min(pos.character, line.length));
  // Never land between the two halves of a surrogate pair.
  if (col > 0 && col < line.length && isLowSurrogate(line.text.charCodeAt(col))) col--;
  return line.from + col;
}

export function offsetToPos(doc: Text, offset: number): Pos {
  const clamped = Math.max(0, Math.min(offset, doc.length));
  const line = doc.lineAt(clamped);
  return { line: line.number - 1, character: clamped - line.from };
}
