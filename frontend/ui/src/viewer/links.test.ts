import { describe, expect, it } from "vitest";
import { cssBox, destPoint, pageLinks, Verlauf } from "./links";

describe("pageLinks", () => {
  it("keeps URL and destination links, drops others", () => {
    const links = pageLinks([
      { subtype: "Link", rect: [1, 2, 3, 4], url: "https://example.org" },
      { subtype: "Link", rect: [5, 6, 7, 8], dest: [{ num: 3, gen: 0 }, { name: "XYZ" }, 72, 700, null] },
      { subtype: "Link", rect: [5, 6, 7, 8], dest: "fig:mess" },
      { subtype: "Link", rect: [5, 6, 7, 8] },
      { subtype: "Widget", rect: [0, 0, 1, 1], url: "https://x" },
      { subtype: "Link", rect: [1, 2], url: "https://x" },
    ]);
    expect(links.map((l) => l.target.kind)).toEqual(["url", "dest", "dest"]);
    expect(links[0].target).toEqual({ kind: "url", url: "https://example.org" });
  });

  it("falls back to unsafeUrl", () => {
    expect(pageLinks([{ subtype: "Link", rect: [0, 0, 1, 1], unsafeUrl: "mailto:a@b.de" }])[0].target).toEqual({
      kind: "url",
      url: "mailto:a@b.de",
    });
  });

  it("drops links with unsafe schemes", () => {
    const links = pageLinks([
      { subtype: "Link", rect: [0, 0, 1, 1], unsafeUrl: "javascript:alert(1)" },
      { subtype: "Link", rect: [0, 0, 1, 1], unsafeUrl: " JavaScript:alert(1)" },
      { subtype: "Link", rect: [0, 0, 1, 1], url: "file:///etc/passwd" },
      { subtype: "Link", rect: [0, 0, 1, 1], url: "data:text/html,<script>alert(1)</script>" },
      { subtype: "Link", rect: [0, 0, 1, 1], url: "HTTPS://example.org/a" },
    ]);
    expect(links.map((l) => l.target)).toEqual([{ kind: "url", url: "HTTPS://example.org/a" }]);
  });
});

describe("cssBox", () => {
  it("normalises flipped viewport rectangles", () => {
    expect(cssBox([100, 300, 150, 280])).toEqual({ left: 100, top: 280, width: 50, height: 20 });
  });
});

describe("destPoint", () => {
  const ref = { num: 1, gen: 0 };
  it("reads XYZ, FitH and FitR", () => {
    expect(destPoint([ref, { name: "XYZ" }, 72, 700, null])).toEqual({ x: 72, y: 700 });
    expect(destPoint([ref, { name: "XYZ" }, null, null, null])).toEqual({ x: null, y: null });
    expect(destPoint([ref, { name: "FitH" }, 500])).toEqual({ x: null, y: 500 });
    expect(destPoint([ref, { name: "FitR" }, 10, 20, 30, 40])).toEqual({ x: 10, y: 40 });
    expect(destPoint([ref, { name: "Fit" }])).toEqual({ x: null, y: null });
  });
});

describe("Verlauf", () => {
  it("is a bounded stack", () => {
    const v = new Verlauf(2);
    expect(v.leer).toBe(true);
    v.push(1);
    v.push(2);
    v.push(3);
    expect(v.pop()).toBe(3);
    expect(v.pop()).toBe(2);
    expect(v.pop()).toBeUndefined();
  });
});
