// Seam around PDF.js for the preview: index.ts only sees these small
// interfaces, so tests in jsdom can pass a fake loader. The real library comes
// from the viewer's seam (already in the main bundle).
import { closePdf, openPdf } from "../viewer/pdf";

export interface RenderJob {
  promise: Promise<void>;
  cancel(): void;
}

export interface PreviewPdfPage {
  /** Size at scale 1 in PDF points (rotation applied). */
  width: number;
  height: number;
  /** Renders at `scale` (CSS px per point) into `canvas`, `ratio` device pixels per CSS px. */
  render(canvas: HTMLCanvasElement, scale: number, ratio: number): RenderJob;
}

export interface PreviewPdf {
  pages: PreviewPdfPage[];
  close(): void;
}

export type PdfLoader = (data: ArrayBuffer) => Promise<PreviewPdf>;

export const loadPdf: PdfLoader = async (data) => {
  const pdf = await openPdf(data);
  return {
    pages: pdf.pages.map((page) => {
      const vp = page.getViewport({ scale: 1 });
      return {
        width: vp.width,
        height: vp.height,
        render(canvas, scale, ratio) {
          canvas.width = Math.floor(vp.width * scale * ratio);
          canvas.height = Math.floor(vp.height * scale * ratio);
          const task = page.render({
            canvas,
            viewport: page.getViewport({ scale }),
            transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
          });
          return { promise: task.promise, cancel: () => task.cancel() };
        },
      };
    }),
    close: () => closePdf(pdf),
  };
};
