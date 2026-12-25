// "Newest reload wins": overlapping reloads may finish in any order; only
// the document of the newest requested version is shown, all others are
// disposed. Kept free of PDF.js so it can be tested with a mocked loader.

export interface ReloaderDeps<D> {
  /** Loads the document (async). `null`: nothing to show. */
  load(): Promise<D | null>;
  /** Shows `doc` (synchronous swap). */
  apply(doc: D, version: number): void;
  /** Frees a document that was loaded but will never be shown. */
  dispose(doc: D): void;
}

export interface Reloader {
  reload(version: number): Promise<void>;
  /** Version on screen, -Infinity before the first document. */
  readonly shownVersion: number;
  /** After this, pending loads are disposed instead of applied. */
  stop(): void;
}

export function createReloader<D>(deps: ReloaderDeps<D>): Reloader {
  let shown = -Infinity;
  let requested = -Infinity;
  let stopped = false;

  return {
    get shownVersion() {
      return shown;
    },
    stop() {
      stopped = true;
    },
    async reload(version) {
      if (stopped || version <= shown || version <= requested) return;
      requested = version;
      let doc: D | null;
      try {
        doc = await deps.load();
      } catch (err) {
        // Allow a retry of the same version.
        if (requested === version) requested = shown;
        throw err;
      }
      if (doc === null) {
        if (requested === version) requested = shown;
        return;
      }
      if (stopped || requested !== version) {
        deps.dispose(doc);
        return;
      }
      deps.apply(doc, version);
      shown = version;
    },
  };
}
