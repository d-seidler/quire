import type { EditorState, SearchQuery } from "@quire/ui/api/types";
import { canReview } from "@quire/ui/collab/types";
import type { WebProject } from "../../web/src/backend";
import { t } from "./i18n";

type ServerRequest = { id: number } & (
  | { kind: "status"; editor: EditorState }
  | { kind: "listFiles" | "diagnostics" | "compile" }
  | { kind: "readFile"; path: string }
  | { kind: "search"; query: SearchQuery }
  | { kind: "renderPage"; page: number; ppi: number }
);

export type DesktopHostRequest = (import("@quire/ui/api/types").HostRequest | ServerRequest) & {
  generation: number;
};

export function isServerRequest(request: DesktopHostRequest): request is ServerRequest & { generation: number } {
  switch (request.kind) {
    case "edit":
    case "write":
    case "comment":
    case "review":
    case "reveal":
      return false;
    default:
      return true;
  }
}

export function checkServerPermission(project: Pick<WebProject, "role">, request: DesktopHostRequest) {
  if ((request.kind === "edit" || request.kind === "write" || request.kind === "comment")
      && !canReview(project.role())) {
    throw new Error(t("serverForbidden"));
  }
}

type McpProject = Pick<WebProject, "backend" | "project" | "compileState" | "compileLive">;

export async function serverMcp(
  project: McpProject,
  request: ServerRequest,
  render = renderPdfPage,
) {
  const { backend } = project;
  switch (request.kind) {
    case "status": {
      const state = project.compileState?.();
      const last = state?.lastCompile;
      const { name, mainFile } = project.project();
      return {
        root: name,
        main: state?.mainFile ?? mainFile ?? "main.typ",
        editor: request.editor,
        pageCount: last?.pageCount ?? 0,
        compileOk: last?.ok ?? false,
        errors: last?.diagnostics.filter(d => d.severity === "error").length ?? 0,
        warnings: last?.diagnostics.filter(d => d.severity === "warning").length ?? 0,
      };
    }
    case "listFiles": return backend.listFiles();
    case "readFile": return backend.readFile(request.path);
    case "diagnostics": return project.compileState?.().lastCompile?.diagnostics ?? [];
    case "compile": return project.compileLive?.() ?? backend.compile();
    case "search": return backend.search(request.query);
    case "renderPage": {
      const pdf = await backend.pdf();
      if (!pdf?.byteLength) throw new Error("Es gibt noch kein PDF (Kompilierung abwarten).");
      return render(pdf, request.page, request.ppi);
    }
  }
}

async function renderPdfPage(bytes: ArrayBuffer, index: number, ppi: number): Promise<string> {
  const { openPdf } = await import("@quire/ui/viewer/pdf");
  const { doc, pages } = await openPdf(bytes);
  try {
    const page = pages[index];
    if (!page) throw new Error(`Seite ${index + 1} existiert nicht (${pages.length} Seiten).`);
    const viewport = page.getViewport({ scale: ppi / 72 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
    const prefix = "data:image/png;base64,";
    const url = canvas.toDataURL("image/png");
    if (!url.startsWith(prefix)) throw new Error("Die Seite konnte nicht als PNG gerendert werden.");
    return url.slice(prefix.length);
  } finally {
    await doc.destroy();
  }
}
