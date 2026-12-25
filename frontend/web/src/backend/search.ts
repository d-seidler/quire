import { setText, type DocProvider } from "@quire/ui/collab/client";
import type { Backend } from "@quire/ui/api/backend";
import type { FileEntry, SearchHit, SearchQuery } from "@quire/ui/api/types";

const extensions = new Set("typ bib yml yaml toml csv txt md json xml svg tex cls sty lua py".split(" "));
extensions.add("csl").add("tsv");
export const isTextFile = (path: string) => extensions.has(/\.([^./]+)$/.exec(path)?.[1].toLowerCase() ?? "");
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function matcher(query: SearchQuery) {
  let pattern = query.regex ? query.pattern : escape(query.pattern);
  if (query.wholeWord) {
    const word = "[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\u200c\\u200d]";
    const boundary = "(?:(?<!" + word + ")(?=" + word + ")|(?<=" + word + ")(?!" + word + "))";
    pattern = boundary + "(?:" + pattern + ")" + boundary;
  }
  return new RegExp(pattern, query.caseSensitive ? "gmu" : "gimu");
}

function includes(glob: string | null): (path: string) => boolean {
  if (!glob?.trim()) return () => true;
  const pattern = glob.trim().replace(/\*\*\/|\*+|\?|[^*?]/g, token => {
    if (token === "**/") return "(?:.*/)?";
    if (token.startsWith("*")) return ".*";
    if (token === "?") return ".";
    return escape(token);
  });
  const re = new RegExp("^" + pattern + "$", "u");
  return path => re.test(path);
}

function position(starts: number[], offset: number) {
  let lo = 0;
  let hi = starts.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (starts[mid] <= offset) lo = mid;
    else hi = mid;
  }
  return { line: lo, character: offset - starts[lo] };
}

function expand(replacement: string, match: RegExpMatchArray) {
  return replacement.replace(/\$(\$|\{([^}]*)\}|([A-Za-z0-9_]+))/g, (_, token, braced, bare) => {
    if (token === "$") return "$";
    const name: string = braced ?? bare;
    return (/^\d+$/.test(name) ? match[Number(name)] : match.groups?.[name]) ?? "";
  });
}

export function projectSearch(
  files: () => FileEntry[],
  readFile: Backend["readFile"],
  docs: DocProvider,
  active: () => boolean,
  changed: (path: string, text: string) => void,
): Pick<Backend, "search" | "replaceAll"> {
  function candidates(query: SearchQuery, paths?: string[]) {
    const included = includes(query.include);
    return files().filter(({ path, isDir }) =>
      !isDir && isTextFile(path) && included(path) && (!paths || paths.includes(path)));
  }
  return {
    async search(query) {
      const hits: SearchHit[] = [];
      if (!query.pattern) return hits;
      const re = matcher(query);
      for (const { path } of candidates(query)) {
        const text = await readFile(path);
        const starts = [0];
        for (const newline of text.matchAll(/\n/g)) starts.push(newline.index + 1);
        for (const match of text.matchAll(re)) {
          if (!match[0]) continue;
          const start = position(starts, match.index);
          const end = position(starts, match.index + match[0].length);
          const next = starts[start.line + 1];
          const lineText = text.slice(starts[start.line], next === undefined ? undefined : next - 1).replace(/\r$/, "");
          hits.push({ path, range: { start, end }, lineText });
          if (hits.length === 10_000) return hits;
        }
      }
      return hits;
    },
    async replaceAll(query, replacement, paths) {
      let replacements = 0;
      const changedPaths: string[] = [];
      if (query.pattern) {
        const re = matcher(query);
        for (const { path } of candidates(query, paths)) {
          if (!(await readFile(path)).match(re) || !active()) continue;
          const shared = docs.open(path);
          try {
            await shared.ready;
            if (!active()) break;
            const text = shared.ytext.toString();
            let next = "";
            let offset = 0;
            let count = 0;
            for (const match of text.matchAll(re)) {
              next += text.slice(offset, match.index) + (query.regex ? expand(replacement, match) : replacement);
              offset = match.index + match[0].length;
              count++;
            }
            next += text.slice(offset);
            if (next === text) continue;
            setText(shared.ytext, next, projectSearch);
            changed(path, next);
            replacements += count;
            changedPaths.push(path);
          } finally {
            docs.release(path);
          }
        }
      }
      return { filesChanged: changedPaths.length, replacements, changedPaths };
    },
  };
}
