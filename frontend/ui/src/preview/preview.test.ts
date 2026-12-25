import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import { checkBundles, getLocale, setLocale } from "../i18n";
import { createMockBackend } from "../api/mock";
import { Bus, type BusEvents } from "../bus";
import { createPreviewWith, type PreviewHandle } from "./index";
import type { PdfLoader, PreviewPdf } from "./pdf";

// PDF.js does not load in jsdom (no DOMMatrix); the tests use a fake loader instead.
vi.mock("../viewer/pdf", () => ({ openPdf: vi.fn(), closePdf: vi.fn() }));

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20"/></svg>';
const FILES: Record<string, string> = {
  "main.typ": "= Hallo\n",
  "bilder/messaufbau.svg": SVG,
  "bilder/foto.png": "png-bytes",
};

interface Setup {
  host: HTMLElement;
  backend: Backend;
  preview: PreviewHandle;
  status: BusEvents["status"][];
  pdfLoader: ReturnType<typeof vi.fn<PdfLoader>>;
  closed: string[];
}

let created: Blob[];
let revoked: string[];

function fakePdf(label: string, closed: string[], pages = 3): PreviewPdf {
  return {
    pages: Array.from({ length: pages }, () => ({
      width: 595,
      height: 842,
      render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
    })),
    close: () => void closed.push(label),
  };
}

function setup(overrides: Partial<Backend> = {}): Setup {
  const host = document.createElement("div");
  host.id = "preview";
  document.body.append(host);
  const backend = { ...createMockBackend(FILES), ...overrides };
  const bus = new Bus();
  const status: Setup["status"] = [];
  bus.on("status", (s) => status.push(s));
  const closed: string[] = [];
  const pdfLoader = vi.fn<PdfLoader>(async () => fakePdf("pdf", closed));
  const preview = createPreviewWith(host, backend, bus, pdfLoader);
  return { host, backend, preview, status, pdfLoader, closed };
}

const img = (s: Setup) => s.host.querySelector<HTMLImageElement>(".pv-image");

const originalLocale = getLocale();
beforeEach(() => {
  setLocale("de");
  created = [];
  revoked = [];
  let n = 0;
  // jsdom has no Blob URLs; each test file runs in its own environment.
  URL.createObjectURL = (b: Blob) => {
    created.push(b);
    return `blob:test/${++n}`;
  };
  URL.revokeObjectURL = (u: string) => void revoked.push(u);
});

afterEach(() => {
  setLocale(originalLocale);
  document.body.replaceChildren();
});

describe("preview", () => {
  it("relabels an open PDF and keeps keyboard focus", async () => {
    const s = setup({ readBinary: async () => new ArrayBuffer(10) });
    await s.preview.show("plot.pdf");
    const fit = s.host.querySelector<HTMLButtonElement>(".pv-fit")!;
    fit.focus();
    setLocale("en");
    s.preview.relabel();
    expect(fit.textContent).toBe("Fit");
    expect(document.activeElement).toBe(fit);
    expect(s.host.querySelector(".pv-indicator")?.textContent).toBe("Page 1 / 3");
    expect(checkBundles()).toEqual([]);
    s.preview.destroy();
  });

  it("starts hidden", () => {
    const s = setup();
    expect(s.host.hidden).toBe(true);
    expect(s.preview.current()).toBeNull();
  });

  it("shows an SVG as image with the SVG MIME type", async () => {
    const s = setup();
    await s.preview.show("bilder/messaufbau.svg");
    expect(s.host.hidden).toBe(false);
    expect(s.preview.current()).toBe("bilder/messaufbau.svg");
    expect(img(s)?.getAttribute("src")).toBe("blob:test/1");
    expect(created).toHaveLength(1);
    expect(created[0].type).toBe("image/svg+xml");
    expect(created[0].size).toBe(new TextEncoder().encode(SVG).length);
    expect(s.host.querySelector(".pv-name")?.textContent).toBe("messaufbau.svg");
    expect(s.host.querySelector<HTMLElement>(".pv-name")?.title).toBe("bilder/messaufbau.svg");
    expect(s.host.querySelector(".pv-meta")?.textContent).toMatch(/B$/);
    expect(s.status).toEqual([]);
  });

  it("hide hides and revokes the URL", async () => {
    const s = setup();
    await s.preview.show("bilder/messaufbau.svg");
    s.preview.hide();
    expect(s.host.hidden).toBe(true);
    expect(s.preview.current()).toBeNull();
    expect(revoked).toEqual(["blob:test/1"]);
    expect(img(s)).toBeNull();
  });

  it("close button and Escape hide", async () => {
    const s = setup();
    await s.preview.show("bilder/messaufbau.svg");
    s.host.querySelector<HTMLButtonElement>(".pv-close")!.click();
    expect(s.host.hidden).toBe(true);
    await s.preview.show("bilder/messaufbau.svg");
    s.host.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(s.host.hidden).toBe(true);
  });

  it("replaces a shown file and revokes the old URL", async () => {
    const s = setup();
    await s.preview.show("bilder/messaufbau.svg");
    await s.preview.show("bilder/foto.png");
    expect(s.preview.current()).toBe("bilder/foto.png");
    expect(revoked).toEqual(["blob:test/1"]);
    expect(s.host.querySelectorAll(".pv-image")).toHaveLength(1);
    expect(created[1].type).toBe("image/png");
  });

  it("lets the newest of two overlapping loads win", async () => {
    const resolvers: Record<string, (b: ArrayBuffer) => void> = {};
    const s = setup({
      readBinary: (path) => new Promise<ArrayBuffer>((r) => (resolvers[path] = r)),
    });
    const first = s.preview.show("bilder/messaufbau.svg");
    const second = s.preview.show("bilder/foto.png");
    resolvers["bilder/foto.png"](new ArrayBuffer(4));
    await second;
    resolvers["bilder/messaufbau.svg"](new ArrayBuffer(8));
    await first;
    expect(s.preview.current()).toBe("bilder/foto.png");
    expect(created).toHaveLength(1);
    expect(created[0].type).toBe("image/png");
  });

  it("a hide during a load wins over the load", async () => {
    let resolve!: (b: ArrayBuffer) => void;
    const s = setup({ readBinary: () => new Promise<ArrayBuffer>((r) => (resolve = r)) });
    const p = s.preview.show("bilder/messaufbau.svg");
    s.preview.hide();
    resolve(new ArrayBuffer(4));
    await p;
    expect(s.host.hidden).toBe(true);
    expect(created).toHaveLength(0);
  });

  it("emits an error status and stays hidden when reading fails", async () => {
    const s = setup();
    await s.preview.show("bilder/fehlt.png");
    expect(s.host.hidden).toBe(true);
    expect(s.preview.current()).toBeNull();
    expect(s.status).toHaveLength(1);
    expect(s.status[0].kind).toBe("error");
    expect(s.status[0].text).toContain("fehlt.png");
  });

  it("rejects unsupported file types", async () => {
    const s = setup();
    await s.preview.show("main.typ");
    expect(s.host.hidden).toBe(true);
    expect(s.status[0]?.kind).toBe("error");
  });

  it("hides a shown file when a newer show fails", async () => {
    const s = setup();
    await s.preview.show("bilder/messaufbau.svg");
    await s.preview.show("bilder/fehlt.png");
    expect(s.host.hidden).toBe(true);
    expect(revoked).toEqual(["blob:test/1"]);
  });

  it("shows PDFs through the loader seam with one placeholder per page", async () => {
    const s = setup({ readBinary: async () => new ArrayBuffer(10) });
    await s.preview.show("plots/tikz_plots.pdf");
    expect(s.pdfLoader).toHaveBeenCalledOnce();
    expect(s.host.hidden).toBe(false);
    expect(s.host.querySelectorAll(".pv-page")).toHaveLength(3);
    expect(s.host.querySelector(".pv-indicator")?.textContent).toBe("Seite 1 / 3");
    s.preview.hide();
    expect(s.closed).toEqual(["pdf"]);
    expect(s.host.querySelector(".pv-indicator")).toBeNull();
  });

  it("closes a PDF that finished loading after a newer show", async () => {
    let resolve!: (p: PreviewPdf) => void;
    const s = setup({ readBinary: async () => new ArrayBuffer(10) });
    s.pdfLoader.mockImplementationOnce(() => new Promise<PreviewPdf>((r) => (resolve = r)));
    const first = s.preview.show("a.pdf");
    await vi.waitFor(() => expect(s.pdfLoader).toHaveBeenCalled());
    await s.preview.show("bilder/messaufbau.svg");
    resolve(fakePdf("alt", s.closed));
    await first;
    expect(s.closed).toEqual(["alt"]);
    expect(s.preview.current()).toBe("bilder/messaufbau.svg");
  });

  it("emits an error when the PDF cannot be parsed", async () => {
    const s = setup({ readBinary: async () => new ArrayBuffer(10) });
    s.pdfLoader.mockRejectedValueOnce(new Error("Invalid PDF structure"));
    await s.preview.show("kaputt.pdf");
    expect(s.host.hidden).toBe(true);
    expect(s.status[0]).toMatchObject({ kind: "error" });
    expect(s.status[0].text).toContain("Invalid PDF structure");
  });

  it("zoom buttons change the zoom label", async () => {
    const s = setup();
    await s.preview.show("bilder/messaufbau.svg");
    s.host.querySelector<HTMLButtonElement>(".pv-actual")!.click();
    expect(s.host.querySelector(".pv-zoom")?.textContent).toBe("100 %");
    s.host.querySelector<HTMLButtonElement>(".pv-zoom-in")!.click();
    expect(s.host.querySelector(".pv-zoom")?.textContent).toBe("125 %");
    s.host.querySelector<HTMLButtonElement>(".pv-zoom-out")!.click();
    expect(s.host.querySelector(".pv-zoom")?.textContent).toBe("100 %");
  });

  it("destroy revokes and empties the host", async () => {
    const s = setup();
    await s.preview.show("bilder/messaufbau.svg");
    s.preview.destroy();
    expect(revoked).toEqual(["blob:test/1"]);
    expect(s.host.childElementCount).toBe(0);
  });
});
