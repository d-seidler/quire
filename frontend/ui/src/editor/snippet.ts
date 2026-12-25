// Typst-IDE completions use `${}` and `${name}` as placeholders; every other
// brace is literal Typst code. CodeMirror's `snippet()` additionally treats
// `#{…}` as a field and only accepts `\{` / `\}` as literal braces, so all
// braces outside placeholders are escaped.

const escapeBraces = (s: string) => s.replace(/[{}]/g, (b) => `\\${b}`);

export function toCmSnippet(apply: string): string {
  let out = "";
  let i = 0;
  while (i < apply.length) {
    const start = apply.indexOf("${", i);
    const end = start < 0 ? -1 : apply.indexOf("}", start + 2);
    if (start < 0 || end < 0) {
      out += escapeBraces(apply.slice(i));
      break;
    }
    out += escapeBraces(apply.slice(i, start));
    const name = apply.slice(start + 2, end);
    out += "${" + escapeBraces(name) + "}";
    i = end + 1;
  }
  return out;
}

/** True if `apply` contains at least one placeholder. */
export function hasPlaceholder(apply: string): boolean {
  return /\$\{[^}]*\}/.test(apply);
}
