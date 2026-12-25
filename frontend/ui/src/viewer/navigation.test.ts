import { describe, expect, it } from "vitest";
import { clampPage, isSpanVisible, parsePageInput, pickFocusCssPoint, type TextBox } from "./navigation";

describe("clampPage", () => {
  it("clamps into [0, pageCount - 1]", () => {
    expect(clampPage(-5, 10)).toBe(0);
    expect(clampPage(0, 10)).toBe(0);
    expect(clampPage(4.9, 10)).toBe(4);
    expect(clampPage(10, 10)).toBe(9);
    expect(clampPage(99, 1)).toBe(0);
    expect(clampPage(3, 0)).toBe(0);
    expect(clampPage(Number.NaN, 10)).toBe(0);
  });
});

describe("parsePageInput", () => {
  it("converts valid 1-based input into clamped 0-based indices", () => {
    expect(parsePageInput("1", 180)).toBe(0);
    expect(parsePageInput(" 3 ", 180)).toBe(2);
    expect(parsePageInput("180", 180)).toBe(179);
    expect(parsePageInput("0", 180)).toBe(0);
    expect(parsePageInput("-4", 180)).toBe(0);
    expect(parsePageInput("999", 180)).toBe(179);
  });

  it("returns null for invalid or empty input", () => {
    expect(parsePageInput("", 10)).toBeNull();
    expect(parsePageInput("   ", 10)).toBeNull();
    expect(parsePageInput("abc", 10)).toBeNull();
    expect(parsePageInput("12a", 10)).toBeNull();
    expect(parsePageInput("3.5", 10)).toBeNull();
    expect(parsePageInput("1e2", 10)).toBeNull();
    expect(parsePageInput("3", 0)).toBeNull();
  });
});

describe("isSpanVisible", () => {
  it("detects partial overlap with the viewport", () => {
    const span = { start: 100, size: 200 }; // [100, 300]
    expect(isSpanVisible(span, 0, 100)).toBe(false); // touches top edge only
    expect(isSpanVisible(span, 0, 101)).toBe(true);
    expect(isSpanVisible(span, 150, 50)).toBe(true);
    expect(isSpanVisible(span, 299, 100)).toBe(true);
    expect(isSpanVisible(span, 300, 100)).toBe(false); // touches bottom edge only
    expect(isSpanVisible(span, 0, 0)).toBe(false);
    expect(isSpanVisible({ start: 50, size: 0 }, 0, 200)).toBe(false);
  });
});

describe("pickFocusCssPoint", () => {
  const boxes: TextBox[] = [
    { left: 72, top: 100, width: 120, height: 14 },
    { left: 72, top: 190, width: 120, height: 14 },
    { left: 160, top: 210, width: 80, height: 16 },
    { left: 72, top: 210, width: 80, height: 16 },
    { left: 72, top: 260, width: 100, height: 14 },
  ];

  it("prefers the closest box at or below targetY, breaking ties by left", () => {
    expect(pickFocusCssPoint(boxes, 200, 600, 800)).toEqual({ x: 72, y: 218 });
    expect(pickFocusCssPoint(boxes, 210, 600, 800)).toEqual({ x: 72, y: 218 });
  });

  it("falls back to the closest box above targetY when none are below", () => {
    expect(pickFocusCssPoint(boxes, 300, 600, 800)).toEqual({ x: 72, y: 267 });
  });

  it("ignores empty or zero-sized boxes and falls back to middle of page", () => {
    const empty: TextBox[] = [
      { left: 10, top: 200, width: 0, height: 14 },
      { left: 10, top: 200, width: 50, height: 0 },
    ];
    expect(pickFocusCssPoint(empty, 200, 600, 800)).toEqual({ x: 300, y: 200 });
    expect(pickFocusCssPoint([], -20, 600, 800)).toEqual({ x: 300, y: 0 });
    expect(pickFocusCssPoint([], 950, 600, 800)).toEqual({ x: 300, y: 800 });
  });
});
