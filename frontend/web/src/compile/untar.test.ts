import { expect, it } from "vitest";
import { untar } from "./untar";

function entry(name: string, type: string, body: string, prefix = "") {
  const bytes = new Uint8Array(512 + Math.ceil(body.length / 512) * 512);
  const enc = new TextEncoder();
  for (const [offset, value] of [[0, name], [124, body.length.toString(8)], [156, type], [345, prefix], [512, body]] as const) {
    bytes.set(enc.encode(value), offset);
  }
  return bytes;
}

it("reads regular files with ustar prefixes and GNU long names, skipping pax and directories", () => {
  const long = "abc/".repeat(40) + "chapter.typ";
  const entries = [entry("dir", "5", ""), entry("meta", "x", "ignored"), entry("a", "0", "abc", "dir"),
    entry("name", "L", long + "\0"), entry("short", "\0", "xyz")];
  const files = untar(Uint8Array.from(entries.flatMap(e => Array.from(e))));
  expect(files.map(f => [f.path, new TextDecoder().decode(f.bytes)])).toEqual([["dir/a", "abc"], [long, "xyz"]]);
});

it("rejects a truncated entry", () => {
  expect(() => untar(entry("a", "0", "abc").subarray(0, 513))).toThrow("Truncated");
});
