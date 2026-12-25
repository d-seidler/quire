import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { CompletionContext } from "@codemirror/autocomplete";
import { backendCompletionSource, firesImplicitly, toCmCompletion } from "./completion";
import { imageType, isPdf, resolvePath } from "./paththumb";

describe("firesImplicitly (path strings)", () => {
  it("fires in call arguments and include", () => {
    expect(firesImplicitly('#image("')).toBe(true);
    expect(firesImplicitly('#image("bil')).toBe(true);
    expect(firesImplicitly('#image("bilder/')).toBe(true);
    expect(firesImplicitly('#let d = read( "daten/x')).toBe(true);
    expect(firesImplicitly('#bibliography("lit')).toBe(true);
    expect(firesImplicitly('#include "kap/')).toBe(true);
    expect(firesImplicitly('#{ include "kap')).toBe(true);
  });

  it("stays quiet in prose and in other strings", () => {
    expect(firesImplicitly("Ein Satz mit (Klammer) und \"Zitat")).toBe(false);
    expect(firesImplicitly('Hallo "Welt')).toBe(false);
    expect(firesImplicitly('#let x = "bilder/')).toBe(false);
    expect(firesImplicitly('#set text(lang: "de')).toBe(false);
    expect(firesImplicitly('Ich include "x')).toBe(false);
    expect(firesImplicitly('#image("a.png") und "b')).toBe(false);
  });
});

describe("resolvePath", () => {
  it("resolves relative to the current file's directory", () => {
    expect(resolvePath("main.typ", "bilder/a.png")).toBe("bilder/a.png");
    expect(resolvePath("kapitel/a.typ", "bilder/a.png")).toBe("kapitel/bilder/a.png");
    expect(resolvePath("kapitel/a.typ", "./b.pdf")).toBe("kapitel/b.pdf");
  });

  it("treats a leading / as the project root", () => {
    expect(resolvePath("kapitel/a.typ", "/bilder/a.png")).toBe("bilder/a.png");
  });

  it("handles .. and refuses to leave the root", () => {
    expect(resolvePath("kapitel/sub/a.typ", "../../bilder/a.png")).toBe("bilder/a.png");
    expect(resolvePath("kapitel/a.typ", "../bilder/a.png")).toBe("bilder/a.png");
    expect(resolvePath("main.typ", "../x.png")).toBeNull();
  });
});

describe("file types", () => {
  it("knows images and PDFs", () => {
    expect(imageType("a/B.JPG")).toBe("image/jpeg");
    expect(imageType("a.svg")).toBe("image/svg+xml");
    expect(imageType("a.typ")).toBeNull();
    expect(imageType("png")).toBeNull();
    expect(isPdf("x/plan.pdf")).toBe(true);
    expect(isPdf("x/plan.png")).toBe(false);
  });
});

describe("thumbnail info", () => {
  const { createObjectURL, revokeObjectURL } = URL;
  afterEach(() => Object.assign(URL, { createObjectURL, revokeObjectURL }));

  it("reads the resolved path and shows an image, revoking the URL on close", async () => {
    const created: Blob[] = [];
    const revoked: string[] = [];
    Object.assign(URL, {
      createObjectURL: (b: Blob) => (created.push(b), "blob:thumb"),
      revokeObjectURL: (u: string) => void revoked.push(u),
    });
    const readBinary = vi.fn(async () => new ArrayBuffer(4));
    const c = toCmCompletion(
      { label: '"../bilder/messaufbau.svg"', kind: "path", apply: null, detail: null },
      { fromFile: "kapitel/a.typ", readBinary },
    );
    expect(typeof c.info).toBe("function");
    const info = await (c.info as (c: unknown) => Promise<{ dom: HTMLElement; destroy(): void }>)(c);
    expect(readBinary).toHaveBeenCalledWith("bilder/messaufbau.svg");
    expect(created[0].type).toBe("image/svg+xml");
    expect(info.dom.querySelector("img")?.getAttribute("src")).toBe("blob:thumb");
    info.destroy();
    expect(revoked).toEqual(["blob:thumb"]);
  });

  it("leaves other paths and kinds alone", () => {
    const readBinary = vi.fn();
    const ctx = { fromFile: "main.typ", readBinary };
    expect(toCmCompletion({ label: '"lit.bib"', kind: "path", apply: null, detail: null }, ctx).info).toBeUndefined();
    expect(toCmCompletion({ label: "a.png", kind: "constant", apply: null, detail: null }, ctx).info).toBeUndefined();
    expect(readBinary).not.toHaveBeenCalled();
  });

  it("source passes the file path and readBinary through", async () => {
    const readBinary = vi.fn(async () => new ArrayBuffer(0));
    const source = backendCompletionSource({
      pathOf: () => "main.typ",
      flush: async () => {},
      autocomplete: async () => ({
        from: { line: 0, character: 7 },
        items: [{ label: '"bilder/a.png"', kind: "path", apply: null, detail: null }],
      }),
      readBinary,
    });
    const text = '#image("bil';
    const result = await source(new CompletionContext(EditorState.create({ doc: text }), text.length, false));
    expect(result?.from).toBe(7);
    expect(typeof result?.options[0].info).toBe("function");
    expect(result?.validFor instanceof RegExp && result.validFor.test('"bilder/x')).toBe(true);
  });
});
