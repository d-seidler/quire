import { describe, expect, it } from "vitest";
import { layoutCards } from "./cards";

describe("layoutCards", () => {
  const cards = [
    { id: "c", top: 25, height: 8 },
    { id: "a", top: 10, height: 15 },
    { id: "b", top: 20, height: 12 },
    { id: "d", top: 90, height: 6 },
  ];

  it("sorts by anchor and pushes only overlapping cards down", () => {
    expect(layoutCards(cards, null)).toEqual(new Map([
      ["a", 10], ["b", 31], ["c", 49], ["d", 90],
    ]));
    expect(cards.map(({ id }) => id)).toEqual(["c", "a", "b", "d"]);
  });

  it("keeps the focused card at its anchor and stacks in both directions", () => {
    expect(layoutCards(cards, "b")).toEqual(new Map([
      ["a", -1], ["b", 20], ["c", 38], ["d", 90],
    ]));
  });

  it("keeps input order for equal anchors and supports a custom gap", () => {
    const tied = [{ id: "a", top: 0, height: 5 }, { id: "b", top: 0, height: 3 }];
    expect([...layoutCards(tied, "missing", 2)]).toEqual([["a", 0], ["b", 7]]);
    expect(layoutCards([], null).size).toBe(0);
  });
});
