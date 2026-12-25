// Messages between the page and the compile worker (worker.ts, which runs crates/quire-wasm).
// CONTRACT. The page side is `createCompileClient()` in client.ts:
//
//   interface CompileClient {
//     setMain(path: string): void;
//     setText(path: string, text: string): void;        // debounced compile is the caller's job
//     setBinary(path: string, bytes: ArrayBuffer): void;
//     remove(path: string): void;
//     compile(): Promise<CompileOutcome>;                 // fetches missing packages, recompiles
//     pdf(): Promise<ArrayBuffer | null>;
//     jumpFromCursor(path: string, pos: Pos): Promise<PdfPoint[]>;
//     jumpFromClick(point: PdfPoint): Promise<JumpTarget | null>;
//     autocomplete(path: string, pos: Pos, explicit: boolean): Promise<Completions | null>;
//     dispose(): void;
//   }
//
// The worker loads fonts from GET /api/v1/fonts once at start and packages from
// GET /api/v1/packages/<ns>/<name>/<version> (tar.gz) on demand (base URL from `init`).
// Requests carry an `id`; every request gets exactly one Response with the same id.

import type { CompileOutcome, Completions, JumpTarget, PdfPoint, Pos } from "@quire/ui/api/types";

export type Request =
  | { id: number; type: "init"; main: string; apiBase: string }
  | { id: number; type: "setMain"; path: string }
  | { id: number; type: "setText"; path: string; text: string }
  | { id: number; type: "setBinary"; path: string; bytes: ArrayBuffer }
  | { id: number; type: "remove"; path: string }
  | { id: number; type: "compile" }
  | { id: number; type: "pdf" }
  | { id: number; type: "jumpFromCursor"; path: string; pos: Pos }
  | { id: number; type: "jumpFromClick"; point: PdfPoint }
  | { id: number; type: "autocomplete"; path: string; pos: Pos; explicit: boolean };

export type Response =
  | { id: number; ok: true; type: "done" }
  | { id: number; ok: true; type: "compiled"; outcome: CompileOutcome }
  | { id: number; ok: true; type: "pdf"; bytes: ArrayBuffer | null }
  | { id: number; ok: true; type: "points"; points: PdfPoint[] }
  | { id: number; ok: true; type: "target"; target: JumpTarget | null }
  | { id: number; ok: true; type: "completions"; completions: Completions | null }
  | { id: number; ok: false; error: string };
