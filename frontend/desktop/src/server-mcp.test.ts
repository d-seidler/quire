import { describe, expect, it, vi } from "vitest";
import { createMockBackend } from "@quire/ui/api/mock";
import type { CompileOutcome, EditorState, SearchQuery } from "@quire/ui/api/types";
import type { Role } from "@quire/ui/collab/types";
import type { Project } from "../../web/src/api/types";
import { checkServerPermission, serverMcp, type DesktopHostRequest } from "./server-mcp";

function fakeProject() {
  const backend = createMockBackend({ "main.typ": "Saved text", "fig.png": "fetched data" });
  const readFile = backend.readFile;
  const live = new Map([["main.typ", "Live text"]]);
  backend.readFile = async path => live.get(path) ?? readFile(path);
  const outcome: CompileOutcome = {
    ok: false,
    diagnostics: [
      { severity: "error", message: "Bad syntax", path: "main.typ", range: null, hints: [] },
      { severity: "warning", message: "Warning", path: null, range: null, hints: [] },
    ],
    pageCount: 2,
    pdfVersion: 1,
    durationMs: 8,
  };
  const compileLive = vi.fn(async () => outcome);
  return {
    backend,
    compileLive,
    project: () => ({ name: "Manuscript", mainFile: "main.typ" }) as Project,
    compileState: () => ({ mainFile: "chapter.typ", lastCompile: outcome }),
    outcome,
  };
}

describe("server MCP requests", () => {
  it("reports the live compiler state and preserves the last good page count", async () => {
    const project = fakeProject();
    const editor: EditorState = {
      path: "main.typ", cursor: { line: 2, character: 3 }, open: [], selection: "Live",
    };
    expect(await serverMcp(project, { kind: "status", id: 1, editor })).toEqual({
      root: "Manuscript", main: "chapter.typ", editor, pageCount: 2,
      compileOk: false, errors: 1, warnings: 1,
    });
    expect(await serverMcp(project, { kind: "diagnostics", id: 2 })).toEqual(project.outcome.diagnostics);
    expect(await serverMcp(project, { kind: "compile", id: 3 })).toEqual(project.outcome);
    expect(project.compileLive).toHaveBeenCalledOnce();
  });

  it("lists project files, reads current text and passes search options through", async () => {
    const project = fakeProject();
    expect(await serverMcp(project, { kind: "listFiles", id: 1 })).toEqual(expect.arrayContaining([
      { path: "main.typ", isDir: false }, { path: "fig.png", isDir: false },
    ]));
    expect(await serverMcp(project, { kind: "readFile", id: 2, path: "main.typ" })).toBe("Live text");
    expect(await serverMcp(project, { kind: "readFile", id: 3, path: "fig.png" })).toBe("fetched data");
    const query: SearchQuery = { pattern: "s.ved", regex: true, caseSensitive: false, wholeWord: true, include: "*.typ" };
    const hits = [{
      path: "main.typ", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, lineText: "Saved text",
    }];
    const search = vi.spyOn(project.backend, "search").mockResolvedValue(hits);
    expect(await serverMcp(project, { kind: "search", id: 4, query })).toEqual(hits);
    expect(search).toHaveBeenCalledWith(query);
  });

  it("renders the last good PDF with the requested zero-based index and resolution", async () => {
    const project = fakeProject();
    const pdf = new ArrayBuffer(4);
    const getPdf = vi.spyOn(project.backend, "pdf").mockResolvedValue(pdf);
    const render = vi.fn(async () => "iVBORw0KGgo=");
    const request = { kind: "renderPage", id: 1, page: 1, ppi: 144 } as const;
    expect(await serverMcp(project, request, render)).toBe("iVBORw0KGgo=");
    expect(render).toHaveBeenCalledWith(pdf, 1, 144);
    getPdf.mockResolvedValue(null);
    await expect(serverMcp(project, request, render)).rejects.toThrow("Es gibt noch kein PDF");
  });

  it("blocks read-only mutations and permits review calls for the shared editor", () => {
    const common = { id: 1, generation: 1, path: "main.typ", text: "Suggestion" };
    const requests: DesktopHostRequest[] = [
      { ...common, kind: "edit", oldString: "old", newString: "new", replaceAll: false },
      { ...common, kind: "write" },
      { ...common, kind: "comment", quote: "text", replyTo: null },
    ];
    let role: Role = "read";
    const project = { role: () => role };
    for (const request of requests) expect(() => checkServerPermission(project, request)).toThrow();
    expect(() => checkServerPermission(project, { ...common, kind: "review" })).not.toThrow();
    role = "review";
    for (const request of requests) expect(() => checkServerPermission(project, request)).not.toThrow();
  });
});
