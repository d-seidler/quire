import type { Request, Response } from "./protocol";
import init, { Compiler } from "./pkg/quire_wasm.js";
import { untar } from "./untar";

let compiler: Compiler;
let apiBase: string;
let ready: ReturnType<typeof init> | undefined;
const attempted = new Set<string>();

async function get(url: string) {
  const result = await fetch(url);
  if (!result.ok) throw new Error(`GET ${url} failed with ${result.status}`);
  return result;
}

async function loadFonts() {
  try {
    const fonts: { url: string }[] = await (await get(apiBase + "/fonts")).json();
    for (const { url } of fonts) {
      try {
        compiler.addFont(new Uint8Array(await (await get(url)).arrayBuffer()));
      } catch (error) { console.warn(error); }
    }
  } catch (error) { console.warn(error); }
}

async function loadPackage(spec: string) {
  attempted.add(spec);
  const parts = /^@([^/]+)\/([^:]+):([^/]+)$/.exec(spec);
  if (!parts) return false;
  try {
    const response = await get(apiBase + "/packages/" + parts.slice(1).map(encodeURIComponent).join("/"));
    if (!response.body) throw new Error("Missing package archive");
    const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
    const files = untar(new Uint8Array(await new globalThis.Response(stream).arrayBuffer()));
    for (const file of files) compiler.addPackageFile(spec, file.path, file.bytes);
    return files.length > 0;
  } catch (error) {
    console.warn(error);
    return false;
  }
}

async function handle(request: Request): Promise<Response> {
  const { id } = request;
  switch (request.type) {
    case "init":
      await (ready ??= init());
      compiler?.free();
      compiler = new Compiler(request.main);
      apiBase = request.apiBase.replace(/\/$/, "");
      attempted.clear();
      await loadFonts();
      break;
    case "setMain": compiler.setMain(request.path); break;
    case "setText": compiler.setText(request.path, request.text); break;
    case "setBinary": compiler.setBinary(request.path, new Uint8Array(request.bytes)); break;
    case "remove": compiler.remove(request.path); break;
    case "compile": {
      const start = performance.now();
      const now = Date.now();
      let result = compiler.compile(now);
      for (let round = 1; round < 3; round++) {
        const missing = result.missingPackages.filter((spec: string) => !attempted.has(spec));
        const loaded = await Promise.all(missing.map(loadPackage));
        if (!loaded.some(Boolean)) break;
        result = compiler.compile(now);
      }
      result.outcome.durationMs = Math.round(performance.now() - start);
      return { id, ok: true, type: "compiled", outcome: result.outcome };
    }
    case "pdf": {
      const bytes = compiler.pdf()?.slice().buffer ?? null;
      return { id, ok: true, type: "pdf", bytes };
    }
    case "jumpFromCursor": return { id, ok: true, type: "points", points: compiler.jumpFromCursor(request.path, request.pos) };
    case "jumpFromClick": return { id, ok: true, type: "target", target: compiler.jumpFromClick(request.point) };
    case "autocomplete": return { id, ok: true, type: "completions", completions: compiler.autocomplete(request.path, request.pos, request.explicit) };
  }
  return { id, ok: true, type: "done" };
}

let queue = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<Request>) => {
  queue = queue.then(async () => {
    let response: Response;
    try { response = await handle(data); }
    catch (error) { response = { id: data.id, ok: false, error: String(error) }; }
    self.postMessage(response, { transfer: response.ok && response.type === "pdf" && response.bytes ? [response.bytes] : [] });
  });
};
