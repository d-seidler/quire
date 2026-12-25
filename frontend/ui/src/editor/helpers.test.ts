import { describe, expect, it } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { CompletionContext, snippet } from "@codemirror/autocomplete";
import type { Diagnostic } from "../api/types";
import { offsetToPos, posToOffset } from "./positions";
import { toCmSnippet } from "./snippet";
import { toCmDiagnostics } from "./diagnostics";
import { backendCompletionSource, toCmCompletion } from "./completion";

const doc = Text.of(["ab😀c", "", "xyz"]);

describe("posToOffset / offsetToPos", () => {
  it("round-trips UTF-16 columns incl. emoji", () => {
    expect(posToOffset(doc, { line: 0, character: 4 })).toBe(4); // after the emoji
    expect(offsetToPos(doc, 4)).toEqual({ line: 0, character: 4 });
    expect(posToOffset(doc, { line: 2, character: 1 })).toBe(8);
    expect(offsetToPos(doc, 8)).toEqual({ line: 2, character: 1 });
    expect(offsetToPos(doc, 6)).toEqual({ line: 1, character: 0 });
  });

  it("never splits a surrogate pair", () => {
    expect(posToOffset(doc, { line: 0, character: 3 })).toBe(2);
  });

  it("clamps", () => {
    expect(posToOffset(doc, { line: 0, character: 99 })).toBe(5);
    expect(posToOffset(doc, { line: 7, character: 0 })).toBe(doc.length);
    expect(posToOffset(doc, { line: -1, character: 3 })).toBe(0);
    expect(posToOffset(doc, { line: 1, character: -4 })).toBe(6);
    expect(offsetToPos(doc, -3)).toEqual({ line: 0, character: 0 });
    expect(offsetToPos(doc, 999)).toEqual({ line: 2, character: 3 });
  });
});

describe("toCmSnippet", () => {
  it("keeps placeholders", () => {
    expect(toCmSnippet("figure(${body}, caption: [${}])")).toBe("figure(${body}, caption: [${}])");
  });

  it("escapes literal braces incl. #{", () => {
    expect(toCmSnippet("#{${}}")).toBe("#\\{${}\\}");
    expect(toCmSnippet("for ${x} in ${xs} {\n\t${}\n}")).toBe("for ${x} in ${xs} \\{\n\t${}\n\\}");
    expect(toCmSnippet("#{ x }")).toBe("#\\{ x \\}");
  });

  it("produces text CodeMirror inserts literally", () => {
    const state = EditorState.create({ doc: "" });
    let inserted = "";
    const fakeView = {
      state,
      dispatch: (tr: { changes?: unknown }) => {
        inserted = state.update(tr as never).state.doc.toString();
      },
    };
    snippet(toCmSnippet("#{${body}} and #{x}"))(fakeView as never, null, 0, 0);
    expect(inserted).toBe("#{body} and #{x}");
  });
});

describe("toCmDiagnostics", () => {
  const diag = (over: Partial<Diagnostic>): Diagnostic => ({
    severity: "error",
    message: "unknown variable: fehler",
    path: "main.typ",
    range: { start: { line: 2, character: 0 }, end: { line: 2, character: 2 } },
    hints: [],
    ...over,
  });

  it("filters by path, maps ranges, appends hints", () => {
    const out = toCmDiagnostics(doc, "main.typ", [
      diag({ hints: ["escape the hash"] }),
      diag({ path: "other.typ" }),
      diag({ range: null }),
      diag({ path: null }),
      diag({ severity: "warning", range: { start: { line: 0, character: 2 }, end: { line: 0, character: 4 } } }),
    ]);
    expect(out).toEqual([
      { from: 2, to: 4, severity: "warning", message: "unknown variable: fehler", source: "typst" },
      {
        from: 7,
        to: 9,
        severity: "error",
        message: "unknown variable: fehler\nHinweis: escape the hash",
        source: "typst",
      },
    ]);
  });

  it("clamps stale ranges", () => {
    const [d] = toCmDiagnostics(doc, "main.typ", [
      diag({ range: { start: { line: 9, character: 0 }, end: { line: 3, character: 0 } } }),
    ]);
    expect(d.from).toBe(doc.length);
    expect(d.to).toBe(doc.length);
  });
});

describe("backendCompletionSource", () => {
  const run = async (text: string, explicit: boolean) => {
    const calls: string[] = [];
    const source = backendCompletionSource({
      pathOf: () => "main.typ",
      flush: async () => void calls.push("flush"),
      autocomplete: async (_path, pos) => {
        calls.push(`complete ${pos.line}:${pos.character}`);
        return { from: { line: 1, character: 1 }, items: [{ label: "figure", kind: "func", apply: null, detail: null }] };
      },
    });
    const state = EditorState.create({ doc: text });
    const result = await source(new CompletionContext(state, text.length, explicit));
    return { calls, result };
  };

  it("flushes the buffer, then maps `from` to an offset", async () => {
    const { calls, result } = await run("x\n#fi", false);
    expect(calls).toEqual(["flush", "complete 1:3"]);
    expect(result?.from).toBe(3);
    expect(result?.options.map((o) => o.label)).toEqual(["figure"]);
  });

  it("does not ask the backend while typing prose", async () => {
    expect((await run("x\nHallo", false)).calls).toEqual([]);
    expect((await run("x\nHallo", true)).calls).toHaveLength(2);
  });
});

describe("toCmCompletion", () => {
  it("maps kind, detail and apply", () => {
    const plain = toCmCompletion({ label: "fig:a", kind: "label", apply: null, detail: "Abb. 1" });
    expect(plain).toEqual({ label: "fig:a", type: "label", info: "Abb. 1" });
    const func = toCmCompletion({ label: "table", kind: "func", apply: "table(${})", detail: null });
    expect(func.type).toBe("function");
    expect(typeof func.apply).toBe("function");
    const text = toCmCompletion({ label: "a4", kind: "constant", apply: '"a4"', detail: null });
    expect(text.apply).toBe('"a4"');
  });
});
