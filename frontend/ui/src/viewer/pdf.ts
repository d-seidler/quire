// Thin seam around PDF.js: everything that needs the real library lives here
// and in index.ts; the math and the reload logic stay testable without it.

import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type PDFPageProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

export { RenderingCancelledException, TextLayer } from "pdfjs-dist";
export type { PageViewport, PDFPageProxy, RenderTask } from "pdfjs-dist";

export interface LoadedPdf {
  doc: PDFDocumentProxy;
  pages: PDFPageProxy[];
}

/** Parses the PDF and fetches all page proxies (needed for the placeholder sizes). */
export async function openPdf(data: ArrayBuffer): Promise<LoadedPdf> {
  const doc = await getDocument({ data: new Uint8Array(data) }).promise;
  try {
    const pages = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
    return { doc, pages };
  } catch (err) {
    void doc.destroy();
    throw err;
  }
}

export function closePdf(pdf: LoadedPdf): void {
  void pdf.doc.destroy();
}
