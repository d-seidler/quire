import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createMockBackend } from "../api/mock";
import { AI_USER, REVIEW_KEY, type CollabUser, type ReviewItem } from "../collab/types";
import { Bus } from "../bus";
import { checkBundles, setLocale } from "../i18n";
import { createReviewPanel, createReviewStore, type ReviewPanelHandle } from "./index";
import { countReviewItems, formatReviewCount } from "./summary";

const ALICE: CollabUser = { id: "u:alice", name: "Alice", color: "#2563eb", kind: "human" };

const base = (id: string, author: CollabUser) => ({ id, author, time: 1 });

const ITEMS: ReviewItem[] = [
  { ...base("i", ALICE), kind: "insert", start: null, end: null },
  { ...base("d", AI_USER), kind: "delete", at: null, text: "weg" },
  { ...base("c1", AI_USER), kind: "comment", start: null, end: null, text: "?", quote: "", resolved: false },
  { ...base("c2", ALICE), kind: "comment", start: null, end: null, text: "ok", quote: "", resolved: true },
];

function state(items: ReviewItem[]): Uint8Array {
  const doc = new Y.Doc();
  doc.getText("text").insert(0, "Text");
  const map = doc.getMap<ReviewItem>(REVIEW_KEY);
  for (const item of items) map.set(item.id, item);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

describe("review summary", () => {
  it("counts open suggestions, unresolved comments and AI items", () => {
    expect(countReviewItems("a.typ", ITEMS)).toEqual({ path: "a.typ", suggestions: 2, comments: 1, ai: 2 });
  });

  it("formats counts in German and leaves out zero parts", () => {
    setLocale("de");
    expect(formatReviewCount({ path: "a", suggestions: 3, comments: 1, ai: 0 })).toBe("3 Vorschläge · 1 Kommentar");
    expect(formatReviewCount({ path: "a", suggestions: 1, comments: 2, ai: 0 }, ", ")).toBe("1 Vorschlag, 2 Kommentare");
    expect(formatReviewCount({ path: "a", suggestions: 0, comments: 1, ai: 0 })).toBe("1 Kommentar");
  });

  it("mock backend summarises stored doc states of existing files", async () => {
    const backend = createMockBackend({ "main.typ": "", "kapitel/a.typ": "", "leer.typ": "" });
    await backend.writeDocState("kapitel/a.typ", state(ITEMS));
    await backend.writeDocState("main.typ", state([ITEMS[2]]));
    await backend.writeDocState("leer.typ", state([ITEMS[3]]));
    await backend.writeDocState("weg.typ", state(ITEMS));
    await backend.writeDocState("kaputt.typ", new Uint8Array([255, 1, 2, 3]));
    expect(await backend.reviewSummary()).toEqual([
      { path: "kapitel/a.typ", suggestions: 2, comments: 1, ai: 2 },
      { path: "main.typ", suggestions: 0, comments: 1, ai: 1 },
    ]);
  });
});

describe("review panel: other files", () => {
  let container: HTMLElement;
  let doc: Y.Doc;
  let panel: ReviewPanelHandle;
  let onOpenFile: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setLocale("de");
    container = document.createElement("div");
    document.body.append(container);
    doc = new Y.Doc();
    doc.getText("text").insert(0, "Hallo Welt");
    onOpenFile = vi.fn();
    panel = createReviewPanel(container, {
      bus: new Bus(),
      me: () => ALICE,
      canResolve: () => true,
      onJump: vi.fn(),
      onOpenFile,
    });
  });

  afterEach(() => {
    panel.destroy();
    doc.destroy();
    container.remove();
  });

  const others = () => [...container.querySelectorAll<HTMLElement>(".rv-other")];

  it("relabels filters, counts and replies while keeping the draft", () => {
    const store = createReviewStore(doc);
    panel.setStore("main.typ", store);
    store.addComment(0, 5, "Draft feedback", ALICE);
    panel.setOthers([{ path: "other.typ", suggestions: 2, comments: 1, ai: 1 }]);
    const input = container.querySelector<HTMLInputElement>(".rv-reply-input")!;
    input.value = "My reply";

    setLocale("en");
    panel.relabel();

    expect(container.querySelector('[data-filter="suggestions"]')?.textContent).toBe("Suggestions");
    expect(container.querySelector(".rv-counters")?.textContent).toBe("0 suggestions · 1 comment");
    expect(others()[0].title).toBe("Open other.typ");
    expect(others()[0].querySelector(".rv-other-counts")?.textContent).toBe("2 suggestions · 1 comment");
    expect(container.querySelector(".rv-reply-input")).toBe(input);
    expect(input.placeholder).toBe("Reply …");
    expect(input.value).toBe("My reply");
    expect(checkBundles()).toEqual([]);
    store.destroy();
  });

  it("lists other files below the items, excluding the active file, with AI badge and click to open", () => {
    const store = createReviewStore(doc);
    panel.setStore("main.typ", store);
    store.addComment(0, 5, "Hier?", ALICE);
    panel.setOthers([
      { path: "kapitel/a.typ", suggestions: 3, comments: 1, ai: 2 },
      { path: "main.typ", suggestions: 0, comments: 1, ai: 0 },
      { path: "b.typ", suggestions: 0, comments: 2, ai: 0 },
    ]);

    const section = container.querySelector<HTMLElement>(".rv-others")!;
    expect(section.querySelector(".rv-others-title")!.textContent).toBe("Auch in anderen Dateien");
    expect(section.classList.contains("rv-others-prominent")).toBe(false);
    // Below the item of the active file.
    const list = container.querySelector(".rv-list")!;
    expect(list.firstElementChild!.classList.contains("rv-item")).toBe(true);
    expect(list.lastElementChild).toBe(section);

    expect(others().map((r) => r.dataset.path)).toEqual(["kapitel/a.typ", "b.typ"]);
    const [a, b] = others();
    expect(a.querySelector(".rv-other-counts")!.textContent).toBe("3 Vorschläge · 1 Kommentar");
    expect(a.querySelector(".rv-badge-ai")).not.toBeNull();
    expect(b.querySelector(".rv-badge-ai")).toBeNull();

    a.click();
    expect(onOpenFile).toHaveBeenCalledWith("kapitel/a.typ");

    // Re-rendering after a store change keeps the section.
    store.addComment(6, 10, "Und hier", ALICE);
    expect(others()).toHaveLength(2);
    store.destroy();
  });

  it("shows the section prominently when the active file has no items", () => {
    const store = createReviewStore(doc);
    panel.setStore("main.typ", store);
    panel.setOthers([{ path: "kapitel/a.typ", suggestions: 1, comments: 0, ai: 0 }]);
    expect(container.querySelector(".rv-empty")).not.toBeNull();
    expect(container.querySelector(".rv-others-prominent")).not.toBeNull();
    expect(others()[0].querySelector(".rv-other-counts")!.textContent).toBe("1 Vorschlag");

    panel.setOthers([]);
    expect(container.querySelector(".rv-others")).toBeNull();
    store.destroy();
  });
});
