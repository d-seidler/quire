import type { CompileOutcome, Completions, JumpTarget, PdfPoint, Pos } from "@quire/ui/api/types";
import type { Request, Response } from "./protocol";

export interface CompileClient {
  setMain(path: string): void;
  setText(path: string, text: string): void;
  setBinary(path: string, bytes: ArrayBuffer): void;
  remove(path: string): void;
  compile(): Promise<CompileOutcome>;
  pdf(): Promise<ArrayBuffer | null>;
  jumpFromCursor(path: string, pos: Pos): Promise<PdfPoint[]>;
  jumpFromClick(point: PdfPoint): Promise<JumpTarget | null>;
  autocomplete(path: string, pos: Pos, explicit: boolean): Promise<Completions | null>;
  dispose(): void;
}

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
type Success = Extract<Response, { ok: true }>;

export function createCompileClient(options: { apiBase?: string; main?: string; worker?: Worker } = {}): CompileClient {
  const worker = options.worker ?? new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  let sequence = 0;
  let stopped: Error | undefined;
  let pending: { id: number; resolve(response: Success): void; reject(error: Error): void } | undefined;
  function stop(error: Error) {
    stopped = error;
    pending?.reject(error);
    pending = undefined;
    worker.terminate();
  }
  worker.onerror = event => stop(new Error(event.message));
  worker.onmessageerror = () => stop(new Error("Unreadable compiler response"));
  worker.onmessage = ({ data }: MessageEvent<Response>) => {
    if (!pending || data.id !== pending.id) return;
    if (data.ok) pending.resolve(data);
    else pending.reject(new Error(data.error));
    pending = undefined;
  };
  let queue = Promise.resolve();
  function request<T extends Success["type"]>(message: WithoutId<Request>, type: T) {
    const result = queue.then(() => new Promise<Success>((resolve, reject) => {
      if (stopped) throw stopped;
      const id = ++sequence;
      pending = { id, resolve, reject };
      worker.postMessage({ ...message, id });
    })).then(response => {
      if (response.type !== type) throw new Error("Unexpected compiler response");
      return response as Extract<Success, { type: T }>;
    });
    queue = result.then(() => {}, () => {});
    return result;
  }
  // Void mutations have no caller to receive an error. Surface it on the next query.
  function mutate(message: WithoutId<Request>) {
    void request(message, "done").catch(error => stop(error));
  }
  mutate({ type: "init", main: options.main ?? "main.typ", apiBase: options.apiBase ?? "/api/v1" });
  return {
    setMain: path => mutate({ type: "setMain", path }),
    setText: (path, text) => mutate({ type: "setText", path, text }),
    setBinary: (path, bytes) => mutate({ type: "setBinary", path, bytes: bytes.slice(0) }),
    remove: path => mutate({ type: "remove", path }),
    compile: async () => (await request({ type: "compile" }, "compiled")).outcome,
    pdf: async () => (await request({ type: "pdf" }, "pdf")).bytes,
    jumpFromCursor: async (path, pos) => (await request({ type: "jumpFromCursor", path, pos }, "points")).points,
    jumpFromClick: async point => (await request({ type: "jumpFromClick", point }, "target")).target,
    autocomplete: async (path, pos, explicit) => (await request({ type: "autocomplete", path, pos, explicit }, "completions")).completions,
    dispose: () => stop(new Error("Compiler disposed")),
  };
}
