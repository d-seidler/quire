// Typecheck clean checkouts before wasm-bindgen generates its declarations.
declare module "*/pkg/quire_wasm.js" {
  export default function init(): Promise<unknown>;
  export class Compiler {
    constructor(main: string);
    free(): void;
    setMain(path: string): void;
    setText(path: string, text: string): void;
    setBinary(path: string, bytes: Uint8Array): void;
    remove(path: string): void;
    addFont(bytes: Uint8Array): number;
    addPackageFile(spec: string, path: string, bytes: Uint8Array): void;
    compile(now: number): { outcome: import("@quire/ui/api/types").CompileOutcome; missingPackages: string[] };
    pdf(): Uint8Array | undefined;
    pdfVersion(): number;
    jumpFromCursor(path: string, pos: import("@quire/ui/api/types").Pos): import("@quire/ui/api/types").PdfPoint[];
    jumpFromClick(point: import("@quire/ui/api/types").PdfPoint): import("@quire/ui/api/types").JumpTarget | null;
    autocomplete(path: string, pos: import("@quire/ui/api/types").Pos, explicit: boolean): import("@quire/ui/api/types").Completions | null;
  }
}
