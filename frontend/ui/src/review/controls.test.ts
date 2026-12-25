import { expect, it, vi } from "vitest";
import type { Role, TrackChanges } from "../collab/types";
import { t } from "./i18n";
import { createReviewOverview, type OverviewThread } from "./overview";
import { createTrackChangesControl } from "./track";

const member = { id: "alice", name: "Alice", color: "#2563eb", kind: "human" as const };

it("groups overview threads by file and filters, opens and reloads them", async () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  function thread(id: string, path: string, lastActivity: number, resolved = false): OverviewThread {
    return { id, path, lastActivity, resolved, author: member, quote: "Selected text", text: id, time: 0, replyCount: 0 };
  }
  const list = vi.fn(async () => [
    thread("old", "a.tex", 1), thread("closed", "b.tex", 5, true),
    thread("middle", "b.tex", 2), thread("new", "a.tex", 3),
  ]);
  const open = vi.fn();
  const unsubscribe = vi.fn();
  let changed = () => {};
  const overview = createReviewOverview(container, {
    source: { list, open, onChange(callback) { changed = callback; return unsubscribe; } },
  });
  try {
    expect(container.textContent).toContain(t("loading"));
    await Promise.resolve();
    const headings = () => [...container.querySelectorAll("h3")].map((node) => node.textContent);
    const rows = () => [...container.querySelectorAll<HTMLButtonElement>(".review-overview-thread")];
    const clickFilter = (key: string) => {
      [...container.querySelectorAll("button")].find((button) => button.textContent === t(key))!.click();
    };
    expect(headings()).toEqual(["a.tex", "b.tex"]);
    expect(rows().map((row) => row.lastElementChild?.textContent)).toEqual(["new", "old", "middle"]);
    rows()[0].click();
    expect(open).toHaveBeenCalledWith("a.tex", "new");
    clickFilter("resolvedFilter");
    expect(headings()).toEqual(["b.tex"]);
    expect(rows()[0].textContent).toContain("closed");
    clickFilter("all");
    expect(headings()).toEqual(["b.tex", "a.tex"]);
    expect(rows()).toHaveLength(4);
    changed();
    changed();
    await vi.advanceTimersByTimeAsync(299);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(2);
    list.mockResolvedValueOnce([]);
    await overview.reload();
    expect(container.textContent).toContain(t("empty"));
  } finally {
    overview.destroy();
    vi.useRealTimers();
  }
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("changes tracking defaults and overrides only for editors and owners", () => {
  const container = document.createElement("div");
  // Browsers (and jsdom) fire `change` on a checkbox click only when it is in the document.
  document.body.append(container);
  const original: TrackChanges = { everyone: false, users: {} };
  let state = original;
  let role: Role = "review";
  let changed = () => {};
  const unsubscribe = vi.fn();
  const set = vi.fn((next: TrackChanges) => { state = next; changed(); });
  const control = createTrackChangesControl(container, {
    get: () => state, set, me: () => member, role: () => role, members: () => [member],
    onChange(callback) { changed = callback; return unsubscribe; },
  });
  const toggle = container.querySelector("button")!;
  const everyone = () => container.querySelector("input")!;
  const override = () => container.querySelector<HTMLInputElement>(".review-track-member input")!;
  const inherit = () => container.querySelector<HTMLButtonElement>(".review-track-member button")!;
  expect(toggle.textContent).toContain(t("reviewTracking"));
  expect(toggle.disabled).toBe(true);
  expect(everyone().disabled).toBe(true);
  expect(override().disabled).toBe(true);
  expect(inherit().disabled).toBe(true);
  override().dispatchEvent(new Event("change"));
  expect(set).not.toHaveBeenCalled();
  role = "read";
  changed();
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  role = "edit";
  changed();
  everyone().click();
  expect(state).toEqual({ everyone: true, users: {} });
  expect(state).not.toBe(original);
  expect(state.users).not.toBe(original.users);
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  override().click();
  expect(state.users).toEqual({ alice: false });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  inherit().click();
  expect(state.users).toEqual({});
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  role = "owner";
  changed();
  everyone().click();
  expect(state.everyone).toBe(false);
  toggle.click();
  expect(state.users).toEqual({ alice: true });
  expect(override().checked).toBe(true);
  expect(inherit().getAttribute("aria-pressed")).toBe("false");
  control.destroy();
  container.remove();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
