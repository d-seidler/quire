// Finds headings and `#include`s of one Typst file, outside raw blocks and comments.

export type ScanItem =
  | { kind: "heading"; level: number; text: string; line: number; character: number }
  | { kind: "include"; target: string; line: number };

const HEADING = /^(\s*)(=+)\s+(.*)$/;
const INCLUDE = /^\s*#include\s+"([^"]+)"/;

/** Heading text without a trailing label (`<intro>`) or line comment. */
function cleanText(text: string): string {
  return text
    .replace(/\s\/\/.*$/, "")
    .replace(/\s*<[\w:.-]+>\s*$/, "")
    .trim();
}

/** Items in document order. Lines starting inside a raw block (```) or a block comment are skipped. */
export function scan(text: string): ScanItem[] {
  const items: ScanItem[] = [];
  let comment = 0; // nesting depth of /* */
  let fence = 0; // backtick count of the open raw block, 0 = none
  const lines = text.split(/\r?\n/);
  lines.forEach((line, no) => {
    if (comment === 0 && fence === 0) {
      const h = HEADING.exec(line);
      if (h) items.push({ kind: "heading", level: h[2].length, text: cleanText(h[3]), line: no, character: h[1].length });
      const inc = INCLUDE.exec(line);
      if (inc) items.push({ kind: "include", target: inc[1], line: no });
    }
    // Carry the raw/comment state to the next line.
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (fence > 0) {
        if (c === "`") {
          let n = 0;
          while (line[i + n] === "`") n++;
          if (n >= fence) fence = 0;
          i += n - 1;
        }
      } else if (comment > 0) {
        if (c === "/" && line[i + 1] === "*") {
          comment++;
          i++;
        } else if (c === "*" && line[i + 1] === "/") {
          comment--;
          i++;
        }
      } else if (c === "\\") {
        i++; // escaped character
      } else if (c === "/" && line[i + 1] === "/") {
        break;
      } else if (c === "/" && line[i + 1] === "*") {
        comment = 1;
        i++;
      } else if (c === "`") {
        let n = 0;
        while (line[i + n] === "`") n++;
        if (n >= 3) {
          fence = n;
          i += n - 1;
        } else {
          // Inline raw: skip to the closing backtick on this line.
          const end = line.indexOf("`", i + 1);
          i = end < 0 ? line.length : end;
        }
      }
    }
  });
  return items;
}

/** Resolves an include target against the including file (project-relative paths, "/" = root). */
export function resolvePath(from: string, target: string): string {
  const base = target.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") base.pop();
    else base.push(part);
  }
  return base.join("/");
}
