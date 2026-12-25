import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { yCollab } from "y-codemirror.next";
import { AI_USER, REVIEW_KEY, type CollabUser, type DeleteItem, type MentionCandidate } from "../collab/types";
import { Bus } from "../bus";
import { getLocale, setLocale } from "../i18n";
import { createReviewMargin, type ReviewMarginHandle } from "./margin";
import { t } from "./i18n";
import {
  addCommentCommand,
  createReviewPanel,
  createReviewStore,
  forceSuggest,
  reviewAuthor,
  reviewExtension,
} from "./index";

// jsdom has no layout: CodeMirror measures text ranges when it scrolls or renders widgets.
if (!("getClientRects" in Range.prototype)) {
  Object.assign(Range.prototype, {
    getClientRects: () => Object.assign([], { item: () => null }),
    getBoundingClientRect: () => new DOMRect(),
  });
}

const ALICE: CollabUser = { id: "u:alice", name: "Alice", color: "#2563eb", kind: "human" };
const BOB: CollabUser = { id: "u:bob", name: "Bob", color: "#16a34a", kind: "human" };

function syncDocs(a: Y.Doc, b: Y.Doc): () => void {
  const onA = (u: Uint8Array) => Y.applyUpdate(b, u);
  const onB = (u: Uint8Array) => Y.applyUpdate(a, u);
  a.on("update", onA);
  b.on("update", onB);
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  return () => {
    a.off("update", onA);
    b.off("update", onB);
  };
}

describe("ReviewStore", () => {
  let doc: Y.Doc;
  let ytext: Y.Text;

  beforeEach(() => {
    doc = new Y.Doc();
    ytext = doc.getText("text");
  });

  afterEach(() => {
    doc.destroy();
  });

  it("records insertions, extends adjacent own insertions, and separates other authors", () => {
    const store = createReviewStore(doc);
    ytext.insert(0, "Hallo Welt");

    // Alice inserts " schöne" at offset 5
    const before1 = store.items();
    ytext.insert(5, " schöne");
    store.record([{ at: 5, inserted: 7, deleted: "" }], ALICE, before1);

    let items = store.items();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      from: 5,
      to: 12,
      item: { kind: "insert", author: ALICE },
    });
    const firstId = items[0].item.id;

    // Alice types right after her own insertion at offset 12 -> extends the existing item
    const before2 = store.items();
    ytext.insert(12, " neue");
    store.record([{ at: 12, inserted: 5, deleted: "" }], ALICE, before2);

    items = store.items();
    expect(items).toHaveLength(1);
    expect(items[0].item.id).toBe(firstId);
    expect(items[0].from).toBe(5);
    expect(items[0].to).toBe(17);
    expect(ytext.toString().slice(items[0].from, items[0].to)).toBe(" schöne neue");

    // Bob types right after Alice's insertion at offset 17 -> creates a separate insertion item
    const before3 = store.items();
    ytext.insert(17, " große");
    store.record([{ at: 17, inserted: 6, deleted: "" }], BOB, before3);

    items = store.items();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ from: 5, to: 17, item: { id: firstId, author: ALICE } });
    expect(items[1]).toMatchObject({ from: 17, to: 23, item: { kind: "insert", author: BOB } });

    store.destroy();
  });

  it("shrinks and removes pending insertions when deleting inside them without creating deletions", () => {
    const store = createReviewStore(doc);
    ytext.insert(0, "Start Ende");

    // Insert "Mitte " at 6
    const before1 = store.items();
    ytext.insert(6, "Mitte ");
    store.record([{ at: 6, inserted: 6, deleted: "" }], ALICE, before1);
    expect(store.items()).toHaveLength(1);
    expect(store.items()[0]).toMatchObject({ from: 6, to: 12 });

    // Delete "te " (at 9..12) inside the pending insertion
    const before2 = store.items();
    ytext.delete(9, 3);
    store.record([{ at: 9, inserted: 0, deleted: "te " }], ALICE, before2);

    let items = store.items();
    expect(items).toHaveLength(1);
    expect(items[0].item.kind).toBe("insert");
    expect(items[0]).toMatchObject({ from: 6, to: 9 });
    expect(ytext.toString().slice(6, 9)).toBe("Mit");

    // Delete the remaining "Mit" (at 6..9)
    const before3 = store.items();
    ytext.delete(6, 3);
    store.record([{ at: 6, inserted: 0, deleted: "Mit" }], ALICE, before3);

    items = store.items();
    expect(items).toHaveLength(0);
    expect(ytext.toString()).toBe("Start Ende");

    store.destroy();
  });

  it("records deletions and merges adjacent deletions (backspace and forward-delete) of the same author", () => {
    const store = createReviewStore(doc);
    ytext.insert(0, "abcdef");

    // Backspace 'd' at index 3
    ytext.delete(3, 1);
    store.record([{ at: 3, inserted: 0, deleted: "d" }], ALICE, store.items());
    expect(store.items()).toHaveLength(1);
    const delId = store.items()[0].item.id;
    expect(store.items()[0]).toMatchObject({
      from: 3,
      to: 3,
      item: { id: delId, kind: "delete", text: "d", author: ALICE },
    });

    // Backspace 'c' at index 2 -> merges into "cd"
    const before2 = store.items();
    ytext.delete(2, 1);
    store.record([{ at: 2, inserted: 0, deleted: "c" }], ALICE, before2);
    expect(store.items()).toHaveLength(1);
    expect(store.items()[0]).toMatchObject({
      from: 2,
      to: 2,
      item: { id: delId, kind: "delete", text: "cd", author: ALICE },
    });

    // Forward-delete 'e' at index 2 -> merges into "cde"
    const before3 = store.items();
    ytext.delete(2, 1);
    store.record([{ at: 2, inserted: 0, deleted: "e" }], ALICE, before3);
    expect(store.items()).toHaveLength(1);
    expect(store.items()[0]).toMatchObject({
      from: 2,
      to: 2,
      item: { id: delId, kind: "delete", text: "cde", author: ALICE },
    });

    // Bob deletes 'f' at index 2 -> different author, does not merge
    const before4 = store.items();
    ytext.delete(2, 1);
    store.record([{ at: 2, inserted: 0, deleted: "f" }], BOB, before4);
    expect(store.items()).toHaveLength(2);

    store.destroy();
  });

  it("records replacing a selection as deletion + insertion", () => {
    const store = createReviewStore(doc);
    ytext.insert(0, "Hallo Welt!");

    const before = store.items();
    ytext.delete(6, 4);
    ytext.insert(6, "Erde");
    store.record([{ at: 6, inserted: 4, deleted: "Welt" }], ALICE, before);

    const items = store.items();
    expect(items).toHaveLength(2);
    const del = items.find((p) => p.item.kind === "delete")!;
    const ins = items.find((p) => p.item.kind === "insert")!;
    expect(del).toMatchObject({ from: 6, to: 6, item: { kind: "delete", text: "Welt" } });
    expect(ins).toMatchObject({ from: 6, to: 10, item: { kind: "insert" } });
    expect(ytext.toString()).toBe("Hallo Erde!");

    store.destroy();
  });

  it("accepts and rejects insertions and deletions, re-inserting deleted text at the right spot after edits around it", () => {
    const store = createReviewStore(doc);
    ytext.insert(0, "Eins Zwei Drei");

    // Suggest deleting "Zwei " at offset 5
    const before1 = store.items();
    ytext.delete(5, 5);
    store.record([{ at: 5, inserted: 0, deleted: "Zwei " }], ALICE, before1);
    expect(ytext.toString()).toBe("Eins Drei");
    const delId = store.items()[0].item.id;

    // Suggest inserting "Vier" at the end (offset 9)
    const before2 = store.items();
    ytext.insert(9, " Vier");
    store.record([{ at: 9, inserted: 5, deleted: "" }], ALICE, before2);
    expect(ytext.toString()).toBe("Eins Drei Vier");
    const insId = store.items().find((p) => p.item.kind === "insert")!.item.id;

    // Plain edits before and after the deletion spot:
    // Replace "Eins" (0..4) with "1." (length 2) -> space at index 4 stays intact
    ytext.delete(0, 4);
    ytext.insert(0, "1.");
    // Insert "3." before "Drei"
    ytext.insert(3, "3. ");
    expect(ytext.toString()).toBe("1. 3. Drei Vier");

    // Reject the deletion of "Zwei " -> must re-insert right after "1. " (offset 3)
    store.reject(delId);
    expect(ytext.toString()).toBe("1. Zwei 3. Drei Vier");
    expect(store.get(delId)).toBeNull();

    // Reject the insertion of " Vier" -> removes " Vier"
    store.reject(insId);
    expect(ytext.toString()).toBe("1. Zwei 3. Drei");
    expect(store.items()).toHaveLength(0);

    // Test accepting both kinds
    ytext.insert(15, "!");
    store.record([{ at: 15, inserted: 1, deleted: "" }], ALICE, store.items());
    ytext.delete(0, 3);
    store.record([{ at: 0, inserted: 0, deleted: "1. " }], ALICE, store.items());
    expect(store.items()).toHaveLength(2);
    for (const p of store.items()) {
      store.accept(p.item.id);
    }
    expect(store.items()).toHaveLength(0);
    expect(ytext.toString()).toBe("Zwei 3. Drei!");

    store.destroy();
  });

  it("supports acceptAll and rejectAll with filters (e.g. authorKind: 'ai')", () => {
    const store = createReviewStore(doc);
    ytext.insert(0, "Alpha Beta Gamma");

    // Human insertion at start: "Start: "
    ytext.insert(0, "Start: ");
    store.record([{ at: 0, inserted: 7, deleted: "" }], ALICE, store.items());

    // AI deletion of "Beta " (at 13..18)
    const beforeAiDel = store.items();
    ytext.delete(13, 5);
    store.record([{ at: 13, inserted: 0, deleted: "Beta " }], AI_USER, beforeAiDel);

    // AI insertion at end: " Delta"
    const beforeAiIns = store.items();
    ytext.insert(ytext.length, " Delta");
    store.record([{ at: ytext.length - 6, inserted: 6, deleted: "" }], AI_USER, beforeAiIns);

    // Add a comment by AI (should not be touched by acceptAll/rejectAll)
    const commentId = store.addComment(0, 5, "KI-Hinweis", AI_USER);

    expect(store.items({ authorKind: "ai" })).toHaveLength(3);

    // Reject only AI suggestions
    const rejectedCount = store.rejectAll({ authorKind: "ai" });
    expect(rejectedCount).toBe(2);
    expect(ytext.toString()).toBe("Start: Alpha Beta Gamma");
    // Human insertion and AI comment still remain
    expect(store.items()).toHaveLength(2);
    expect(store.get(commentId)).not.toBeNull();

    // Accept remaining suggestions
    const acceptedCount = store.acceptAll();
    expect(acceptedCount).toBe(1);
    expect(store.items()).toHaveLength(1);
    expect(store.items()[0].item.id).toBe(commentId);

    store.destroy();
  });

  it("manages comments, replies, resolve, editText and remove", () => {
    const store = createReviewStore(doc);
    ytext.insert(0, "Absatz eins und Absatz zwei.");

    const cid = store.addComment(0, 11, "Erster Kommentar", ALICE);
    expect(store.items()).toHaveLength(1);
    expect(store.get(cid)).toMatchObject({
      from: 0,
      to: 11,
      item: {
        id: cid,
        kind: "comment",
        text: "Erster Kommentar",
        quote: "Absatz eins",
        resolved: false,
      },
    });

    // Add two replies
    const r1 = store.reply(cid, "Antwort 1", BOB);
    const r2 = store.reply(cid, "Antwort 2", ALICE);
    expect(store.replies(cid)).toHaveLength(2);
    expect(store.replies(cid).map((r) => r.text)).toEqual(["Antwort 1", "Antwort 2"]);

    // Edit comment text and reply text
    store.editText(cid, "Bearbeiteter Kommentar");
    store.editText(r1, "Bearbeitete Antwort 1");
    expect(store.get(cid)?.item).toMatchObject({ text: "Bearbeiteter Kommentar" });
    expect(store.replies(cid)[0].text).toBe("Bearbeitete Antwort 1");

    // Resolve comment: hidden by default in items(), visible with resolved: true
    store.setResolved(cid, true);
    expect(store.items()).toHaveLength(0);
    expect(store.items({ resolved: true })).toHaveLength(1);
    expect(store.get(cid)?.item).toMatchObject({ resolved: true });

    // Unresolve
    store.setResolved(cid, false);
    expect(store.items()).toHaveLength(1);

    // Remove a single reply
    store.remove(r2);
    expect(store.replies(cid)).toHaveLength(1);

    // Remove the comment -> also deletes its remaining replies
    store.remove(cid);
    expect(store.get(cid)).toBeNull();
    expect(store.replies(cid)).toHaveLength(0);

    store.destroy();
  });

  it("keeps items sorted and placed accurately after concurrent remote edits before and inside the range", () => {
    const doc1 = new Y.Doc();
    const doc2 = new Y.Doc();
    const ytext1 = doc1.getText("text");
    const ytext2 = doc2.getText("text");
    ytext1.insert(0, "Kapitel: Einleitung und Hauptteil.");
    const unsync = syncDocs(doc1, doc2);

    const store1 = createReviewStore(doc1);
    const store2 = createReviewStore(doc2);

    // User 1 records an insertion around "Hauptteil" and a comment on "Einleitung"
    const cId = store1.addComment(9, 19, "Guter Einstieg", ALICE);
    const beforeIns = store1.items();
    ytext1.insert(24, "großer ");
    store1.record([{ at: 24, inserted: 7, deleted: "" }], ALICE, beforeIns);

    // Disconnect briefly for concurrent edits
    unsync();

    // User 2 inserts text at the very beginning ("01: ", length 4) and inside "Einleitung" ("-Kurz-", at index 13+5=18)
    ytext2.insert(0, "01: ");
    ytext2.insert(18, "-Kurz-"); // inside "Einleitung" -> "Einle-Kurz-itung"

    // User 1 also edits inside its own insertion ("großer " -> "sehr großer " by inserting "sehr " at 24)
    const beforeExtend = store1.items();
    ytext1.insert(24, "sehr ");
    store1.record([{ at: 24, inserted: 5, deleted: "" }], ALICE, beforeExtend);

    // Re-sync both docs
    const unsync2 = syncDocs(doc1, doc2);

    const items1 = store1.items();
    const items2 = store2.items();
    expect(items1).toHaveLength(2);
    expect(items2).toHaveLength(2);

    // Sorted by `from`: comment first, insertion second
    expect(items1[0].item.id).toBe(cId);
    expect(doc1.getText("text").toString().slice(items1[0].from, items1[0].to)).toBe("Einle-Kurz-itung");
    expect(doc1.getText("text").toString().slice(items1[1].from, items1[1].to)).toBe("sehr großer ");
    expect(items2.map((p) => ({ from: p.from, to: p.to }))).toEqual(
      items1.map((p) => ({ from: p.from, to: p.to })),
    );

    // Dropping items whose anchors are gone
    const reviewMap1 = doc1.getMap(REVIEW_KEY);
    const bogusDel: DeleteItem = {
      id: "bogus-del",
      kind: "delete",
      author: ALICE,
      time: Date.now(),
      at: { item: { client: 999999, clock: 42 }, assoc: -1 },
      text: "weg",
    };
    reviewMap1.set(bogusDel.id, bogusDel);
    expect(store1.get("bogus-del")).toBeNull();
    expect(store1.items().some((p) => p.item.id === "bogus-del")).toBe(false);

    unsync2();
    store1.destroy();
    store2.destroy();
    doc1.destroy();
    doc2.destroy();
  });

  it("handles multi-change transactions (e.g. replaceAll) and notifies onChange listeners", () => {
    const store = createReviewStore(doc);
    ytext.insert(0, "foo bar foo baz");

    const onChange = vi.fn();
    const unsub = store.onChange(onChange);

    // Replace both occurrences of "foo" (at 0..3 and 8..11 in old doc) with "qux!" (length 4)
    const before = store.items();
    doc.transact(() => {
      ytext.delete(0, 3);
      ytext.insert(0, "qux!");
      ytext.delete(9, 3);
      ytext.insert(9, "qux!");
    });
    store.record(
      [
        { at: 0, inserted: 4, deleted: "foo" },
        { at: 9, inserted: 4, deleted: "foo" },
      ],
      AI_USER,
      before,
    );

    expect(onChange).toHaveBeenCalled();
    const items = store.items();
    expect(items).toHaveLength(4); // 2 deletions + 2 insertions
    const inserts = items.filter((p) => p.item.kind === "insert");
    const deletes = items.filter((p) => p.item.kind === "delete");
    expect(inserts.map((p) => ({ from: p.from, to: p.to }))).toEqual([
      { from: 0, to: 4 },
      { from: 9, to: 13 },
    ]);
    expect(deletes.map((p) => ({ from: p.from, text: (p.item as DeleteItem).text }))).toEqual([
      { from: 0, text: "foo" },
      { from: 9, text: "foo" },
    ]);

    unsub();
    onChange.mockClear();
    store.acceptAll();
    expect(onChange).not.toHaveBeenCalled();

    store.destroy();
  });
});

describe("reviewExtension with yCollab", () => {
  let container: HTMLElement;
  let doc: Y.Doc;
  let ytext: Y.Text;
  let awareness: Awareness;
  let store: ReturnType<typeof createReviewStore>;
  let undo: Y.UndoManager;
  let view: EditorView;
  let suggesting = true;
  let canResolve = true;
  let canComment = true;
  let margin: ReviewMarginHandle | undefined;

  function mountMargin(candidates: MentionCandidate[] = []) {
    const root = document.createElement("div");
    container.append(root);
    let active = true;
    let notify = () => {};
    margin = createReviewMargin(root, {
      editor: {
        activePath: () => active ? "main.tex" : null,
        activeView: () => active ? view : null,
        reviewStore: () => active ? store : null,
        onActiveChange(cb) {
          notify = cb;
          return () => { notify = () => {}; };
        },
      },
      me: () => ALICE,
      canResolve: () => canResolve,
      canComment: () => canComment,
      mentionCandidates: () => candidates,
    });
    return {
      root,
      margin,
      setActive(value: boolean) {
        active = value;
        notify();
      },
    };
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    doc = new Y.Doc();
    ytext = doc.getText("text");
    ytext.insert(0, "Hallo Welt");
    awareness = new Awareness(doc);
    store = createReviewStore(doc);
    suggesting = true;
    canResolve = true;
    canComment = true;
    undo = new Y.UndoManager([ytext, ...store.undoScope], {
      trackedOrigins: new Set([store.localOrigin]),
    });
    const state = EditorState.create({
      doc: ytext.toString(),
      extensions: [
        yCollab(ytext, awareness, { undoManager: undo }),
        reviewExtension({
          store,
          me: () => ALICE,
          suggesting: () => suggesting,
          canResolve: () => canResolve,
        }),
      ],
    });
    view = new EditorView({ state, parent: container });
  });

  afterEach(() => {
    margin?.destroy();
    margin = undefined;
    view.destroy();
    store.destroy();
    awareness.destroy();
    doc.destroy();
    container.remove();
  });

  it("records local edits when suggesting is on and ignores plain edits when suggesting is off", () => {
    // Suggest mode ON: insert " schöne" at 5
    view.dispatch({
      changes: { from: 5, insert: " schöne" },
      userEvent: "input.type",
    });
    expect(view.state.doc.toString()).toBe("Hallo schöne Welt");
    expect(store.items()).toHaveLength(1);
    expect(store.items()[0]).toMatchObject({
      from: 5,
      to: 12,
      item: { kind: "insert", author: ALICE },
    });
    expect(container.querySelector(".cm-review-insert")?.textContent).toBe(" schöne");

    // Suggest mode OFF: plain edit at the end
    suggesting = false;
    view.dispatch({
      changes: { from: view.state.doc.length, insert: "!" },
      userEvent: "input.type",
    });
    expect(view.state.doc.toString()).toBe("Hallo schöne Welt!");
    expect(store.items()).toHaveLength(1);

    // Plain edit inside the pending insertion just updates its text
    view.dispatch({
      changes: { from: 6, to: 12, insert: "tolle" },
      userEvent: "input.type",
    });
    expect(view.state.doc.toString()).toBe("Hallo tolle Welt!");
    expect(store.items()).toHaveLength(1);
    expect(store.items()[0]).toMatchObject({ from: 5, to: 11 });
  });

  it("records AI transactions (forceSuggest + reviewAuthor) even when suggest mode is off, with cm-review-ai class", () => {
    suggesting = false;
    view.dispatch({
      changes: { from: 6, to: 10, insert: "Claude" },
      userEvent: "input.mcp",
      annotations: [reviewAuthor.of(AI_USER), forceSuggest.of(true)],
    });

    expect(view.state.doc.toString()).toBe("Hallo Claude");
    const items = store.items();
    expect(items).toHaveLength(2);
    expect(items.every((p) => p.item.author.id === AI_USER.id && p.item.author.kind === "ai")).toBe(
      true,
    );

    const insEl = container.querySelector(".cm-review-insert.cm-review-ai");
    const delEl = container.querySelector(".cm-review-delete.cm-review-ai");
    expect(insEl?.textContent).toBe("Claude");
    expect(delEl?.textContent).toBe("Welt");
  });

  it("does not re-record remote Yjs changes locally", () => {
    const remoteDoc = new Y.Doc();
    const unsync = syncDocs(doc, remoteDoc);

    remoteDoc.getText("text").insert(0, "Remote: ");
    expect(view.state.doc.toString()).toBe("Remote: Hallo Welt");
    expect(store.items()).toHaveLength(0);

    unsync();
    remoteDoc.destroy();
  });

  it("renders decorations for insertions, deletions and unresolved comments", () => {
    // Insertion
    view.dispatch({
      changes: { from: 5, insert: " neu" },
      userEvent: "input.type",
    });
    // Deletion
    view.dispatch({
      changes: { from: 0, to: 5, insert: "" },
      userEvent: "delete.selection",
    });
    // Comment
    const cid = store.addComment(1, 4, "Kommentar hier", ALICE);

    expect(container.querySelector(".cm-review-insert")?.textContent).toBe(" neu");
    expect(container.querySelector(".cm-review-delete")?.textContent).toBe("Hallo");
    expect(container.querySelector(".cm-review-comment")?.textContent).toBe("neu");

    // Resolving the comment hides its decoration
    store.setResolved(cid, true);
    expect(container.querySelector(".cm-review-comment")).toBeNull();
  });

  it("removes a suggestion together with its text on a single undo (⌘Z)", () => {
    undo.stopCapturing();
    view.dispatch({
      changes: { from: 5, insert: " Vorschlag" },
      userEvent: "input.type",
    });
    expect(view.state.doc.toString()).toBe("Hallo Vorschlag Welt");
    expect(store.items()).toHaveLength(1);
    expect(container.querySelector(".cm-review-insert")).not.toBeNull();

    // One undo removes both the text and the suggestion item
    undo.undo();
    expect(view.state.doc.toString()).toBe("Hallo Welt");
    expect(store.items()).toHaveLength(0);
    expect(container.querySelector(".cm-review-insert")).toBeNull();

    // Also test Mod-z keybinding in the editor view
    undo.stopCapturing();
    view.dispatch({
      changes: { from: 0, insert: "Neu: " },
      userEvent: "input.type",
    });
    expect(view.state.doc.toString()).toBe("Neu: Hallo Welt");
    expect(store.items()).toHaveLength(1);

    view.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
    );
    expect(view.state.doc.toString()).toBe("Hallo Welt");
    expect(store.items()).toHaveLength(0);
  });

  it("opens the margin composer from the shortcut and selection button, cancels and submits", () => {
    const { root } = mountMargin();
    // Select "Hallo" (0..5) and trigger via Mod-Alt-m keydown
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    view.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "m",
        ctrlKey: true,
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    let input = root.querySelector<HTMLTextAreaElement>(".review-margin-composer textarea");
    expect(input).not.toBeNull();
    // Cancel via Escape
    input!.value = "Verworfen";
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector(".review-margin-composer")).toBeNull();
    expect(store.items({ kinds: ["comment"] })).toHaveLength(0);

    container.querySelector<HTMLButtonElement>(".cm-review-comment-button")!.click();
    expect(root.querySelector(".review-margin-composer textarea")).toBe(document.activeElement);
    root.querySelector<HTMLTextAreaElement>(".review-margin-composer textarea")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    // Place cursor inside "Welt" (no selection -> selects word "Welt")
    view.dispatch({ selection: { anchor: 7 } });
    expect(addCommentCommand(view)).toBe(true);

    input = root.querySelector<HTMLTextAreaElement>(".review-margin-composer textarea");
    expect(input).not.toBeNull();
    input!.value = "Wort-Kommentar";
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    expect(root.querySelector(".review-margin-composer")).toBeNull();
    const comments = store.items({ kinds: ["comment"] });
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      from: 6,
      to: 10,
      item: { kind: "comment", text: "Wort-Kommentar", quote: "Welt" },
    });
  });

  it("shows bulk actions, the AI filter and the archive only with something to act on", () => {
    const { root, margin } = mountMargin();
    const hidden = (sel: string) => root.querySelector<HTMLElement>(sel)!.hidden;
    const aiFilter = [...root.querySelectorAll("button")].find((b) => b.textContent === t("aiOnly"))!;
    expect(hidden(".review-margin-bulk")).toBe(true);
    expect(hidden(".review-margin-archive")).toBe(true);
    expect(aiFilter.hidden).toBe(true);
    expect(hidden(".review-margin-empty")).toBe(false);

    view.dispatch({ changes: { from: 10, insert: "!" }, annotations: [reviewAuthor.of(AI_USER), forceSuggest.of(true)] });
    store.setResolved(store.addComment(0, 4, "done", ALICE), true);
    margin.refresh();
    expect(hidden(".review-margin-bulk")).toBe(false);
    expect(hidden(".review-margin-archive")).toBe(false);
    expect(aiFilter.hidden).toBe(false);
    expect(hidden(".review-margin-empty")).toBe(true);
  });

  it("relabels the active review margin and selection button in English", () => {
    const original = getLocale();
    setLocale("de");
    const { root, margin } = mountMargin();
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    const selectionButton = () => container.querySelector(".cm-review-comment-button");
    expect(selectionButton()?.textContent).toBe("Kommentieren");
    try {
      setLocale("en");
      margin.relabel();
      expect(selectionButton()?.textContent).toBe("Comment");
      expect(root.textContent).toContain("Accept all");
      expect(root.textContent).toContain("AI only");
      expect(addCommentCommand(view)).toBe(true);
      expect(root.querySelector("textarea")?.getAttribute("aria-label")).toBe("Enter a comment …");
    } finally {
      setLocale(original);
    }
  });

  it.each([true, false])("applies a replacement as one action (accept=%s)", (accept) => {
    view.dispatch({ changes: { from: 6, to: 10, insert: "Erde" }, userEvent: "input.type" });
    const { root, margin } = mountMargin();
    const cards = root.querySelectorAll(".review-margin-card");
    expect(cards).toHaveLength(1);
    expect(cards[0].textContent).toContain(t("replaced"));
    expect(cards[0].querySelector("s")?.textContent).toBe("Welt");
    expect(cards[0].textContent).toContain(" → Erde");
    expect(margin.openCount()).toBe(2);
    cards[0].querySelector<HTMLButtonElement>(`[aria-label="${t(accept ? "accept" : "reject")}"]`)!.click();
    expect(store.items()).toEqual([]);
    expect(view.state.doc.toString()).toBe(accept ? "Hallo Erde" : "Hallo Welt");
    expect(root.querySelector(".review-margin-card")).toBeNull();
  });

  it("enforces role controls and lets the author reply to and resolve a thread", () => {
    const own = store.addComment(0, 4, "mine", ALICE);
    const other = store.addComment(6, 8, "theirs", BOB);
    const resolved = store.addComment(2, 4, "closed", BOB);
    store.setResolved(resolved, true);
    view.dispatch({
      changes: { from: 10, insert: "!" },
      annotations: [reviewAuthor.of(AI_USER), forceSuggest.of(true)],
    });
    canResolve = false;
    canComment = false;
    const { root, margin } = mountMargin();
    const card = (id: string) => root.querySelector<HTMLElement>(`.review-margin-card[data-review-id="${id}"]`);
    const action = (node: ParentNode, label: string) =>
      [...node.querySelectorAll("button")].find((button) => button.textContent === label);
    expect(card(resolved)).toBeNull();
    expect(root.querySelector(".rv-badge-ai")?.textContent).toBe(t("ai"));
    expect(root.querySelector<HTMLButtonElement>(`[aria-label="${t("accept")}"]`)?.disabled).toBe(true);
    expect(action(root, t("acceptAll"))?.hidden).toBe(true);
    expect(action(card(own)!, t("resolve"))).toBeDefined();
    expect(action(card(other)!, t("resolve"))).toBeUndefined();
    expect(root.querySelector("textarea")).toBeNull();
    view.dispatch({ selection: { anchor: 0, head: 2 } });
    expect(addCommentCommand(view)).toBe(false);
    expect(container.querySelector(".cm-review-comment-button")).toBeNull();

    canComment = true;
    margin.refresh();
    margin.focusItem(own);
    const reply = card(own)!.querySelector("textarea")!;
    reply.value = "first line\nsecond line";
    reply.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true }));
    expect(store.replies(own)).toHaveLength(0);
    reply.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(store.replies(own)[0].text).toBe("first line\nsecond line");
    expect(card(own)?.textContent).toContain("second line");
    action(card(own)!, t("resolve"))!.click();
    expect(card(own)).toBeNull();
    expect(store.get(own)?.item).toMatchObject({ resolved: true });

    action(root, t("aiOnly"))!.click();
    expect(card(other)).toBeNull();
    expect(root.querySelectorAll(".review-margin-card")).toHaveLength(1);
    expect(margin.openCount()).toBe(2);
  });

  it("autocompletes mentions and stores only matching IDs from the final text", () => {
    const literal = { ...ALICE, name: "Alice <b>" };
    const candidate = { ...BOB, name: "Robert Builder" };
    const { root } = mountMargin([literal, candidate, AI_USER]);
    expect(addCommentCommand(view)).toBe(true);
    const input = root.querySelector<HTMLTextAreaElement>(".review-margin-composer textarea")!;
    const type = (value: string) => {
      input.value = value;
      input.setSelectionRange(value.length, value.length);
      input.dispatchEvent(new Event("input"));
    };
    const key = (key: string) => input.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
    type("@bUi");
    const choices = root.querySelector(".review-mention-options")!;
    expect(choices.textContent).toBe("Robert Builder");
    key("Tab");
    expect(input.value).toBe("@Robert Builder ");
    type("@");
    key("ArrowDown");
    key("ArrowUp");
    key("Enter");
    expect(input.value).toBe("@Alice <b> ");
    type("@Alice <b> @Alice <b> <b>safe</b> @Robert BuilderX");
    key("Enter");
    const item = store.items()[0].item;
    expect(item).toMatchObject({ mentions: [ALICE.id] });
    expect([...root.querySelectorAll(".review-mention.is-self")].map((node) => node.textContent))
      .toEqual(["@Alice <b>", "@Alice <b>"]);
    expect(root.querySelector("b")).toBeNull();
    expect(root.textContent).toContain("<b>safe</b>");
    store.editText(item.id, "No mention", [literal]);
    expect(store.get(item.id)?.item).not.toHaveProperty("mentions");
  });

  it("edits own messages and restricts deletion to the author or thread moderator", () => {
    const own = store.addComment(1, 3, "own", ALICE);
    const other = store.addComment(5, 6, "other", BOB);
    const reply = store.reply(other, "my reply", ALICE);
    store.reply(other, "their reply", BOB);
    canResolve = false;
    const { root, margin } = mountMargin();
    const card = (id: string) => root.querySelector<HTMLElement>(`[data-review-id="${id}"]`)!;
    const action = (node: ParentNode, key: string) =>
      [...node.querySelectorAll("button")].find((button) => button.textContent === t(key));
    const first = () => card(other).querySelector(".review-margin-meta")!;
    expect(action(first(), "edit")).toBeUndefined();
    expect(action(first(), "delete")).toBeUndefined();

    action(card(own), "edit")!.click();
    const edit = card(own).querySelector<HTMLTextAreaElement>('textarea[data-draft^="edit:"]')!;
    expect(edit).toBe(document.activeElement);
    edit.value = "updated";
    edit.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(store.get(own)?.item).toMatchObject({ text: "updated", edited: expect.any(Number) });
    expect(card(own).textContent).toContain(t("edited"));

    margin.focusItem(other);
    const replies = () => card(other).querySelectorAll(".review-margin-reply");
    expect(action(replies()[1], "delete")).toBeUndefined();
    action(replies()[0], "edit")!.click();
    const replyEdit = card(other).querySelector<HTMLTextAreaElement>('textarea[data-draft^="edit:"]')!;
    replyEdit.value = "updated reply";
    replyEdit.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(store.replies(other)[0]).toMatchObject({ id: reply, text: "updated reply", edited: expect.any(Number) });
    action(replies()[0], "delete")!.click();
    expect(store.replies(other).map(({ text }) => text)).toEqual(["their reply"]);

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    try {
      action(card(own), "delete")!.click();
      expect(store.get(own)).not.toBeNull();
      confirm.mockReturnValue(true);
      action(card(own), "delete")!.click();
      expect(store.get(own)).toBeNull();
      canResolve = true;
      margin.refresh();
      expect(action(first(), "edit")).toBeUndefined();
      action(first(), "delete")!.click();
      expect(confirm).toHaveBeenCalledTimes(3);
      expect(store.get(other)).toBeNull();
      expect(store.replies(other)).toEqual([]);
    } finally {
      confirm.mockRestore();
    }
  });

  it("archives resolved threads with attribution and reopens them for their author", () => {
    const own = store.addComment(1, 3, "archive me", ALICE);
    const legacy = store.addComment(5, 6, "legacy", BOB);
    store.reply(own, "a reply", BOB);
    store.setResolved(legacy, true);
    canResolve = false;
    const { root, margin } = mountMargin();
    const archive = root.querySelector<HTMLDetailsElement>(".review-margin-archive")!;
    const action = (node: ParentNode, key: string) =>
      [...node.querySelectorAll("button")].find((button) => button.textContent === t(key));
    const card = () => root.querySelector(`[data-review-id="${own}"]`)!;
    action(card(), "resolve")!.click();
    expect(card()).toBeNull();
    expect(store.get(own)?.item).toMatchObject({ resolved: true, resolvedBy: ALICE, resolvedAt: expect.any(Number) });
    expect(archive.querySelector("summary")?.textContent).toContain("2");
    archive.open = true;
    margin.refresh();
    const entry = archive.querySelector<HTMLDetailsElement>(`[data-id="${own}"]`)!;
    expect(entry.textContent).toContain(t("resolvedBy", { name: ALICE.name }));
    expect(entry.textContent).toContain(t("replies", { count: 1 }));
    expect(entry.textContent).toContain("archive me");
    entry.querySelector("summary")!.click();
    expect(entry.open).toBe(true);
    expect(card()).toBeNull();
    expect(action(archive, "delete")).toBeUndefined();
    expect(action(archive.querySelector(`[data-id="${legacy}"]`)!, "reopen")).toBeUndefined();
    action(entry, "reopen")!.click();
    expect(card()).not.toBeNull();
    const reopened = store.get(own)?.item;
    expect(reopened).toMatchObject({ resolved: false });
    expect(reopened).not.toHaveProperty("resolvedBy");
    expect(reopened).not.toHaveProperty("resolvedAt");
  });

  it("reports cursor focus and follows store and active-tab changes", async () => {
    const first = store.addComment(0, 4, "first", ALICE);
    const second = store.addComment(6, 10, "second", BOB);
    const { root, margin, setActive } = mountMargin();
    const focused = () => root.querySelector<HTMLElement>(".review-margin-card.is-focused")?.dataset.reviewId;
    const nextFrame = () => new Promise(requestAnimationFrame);
    view.dispatch({ selection: { anchor: 7 } });
    await nextFrame();
    expect(focused()).toBe(second);
    expect(container.querySelector(".cm-review-focused")?.textContent).toBe("Welt");

    root.querySelector<HTMLElement>(`.review-margin-card[data-review-id="${first}"]`)!.click();
    expect(focused()).toBe(first);
    expect(view.state.selection.main).toMatchObject({ from: 0, to: 4 });

    const onCount = vi.fn();
    margin.onCountChange(onCount);
    store.setResolved(first, true);
    await nextFrame();
    expect(onCount).toHaveBeenLastCalledWith(1);
    setActive(false);
    expect(onCount).toHaveBeenLastCalledWith(0);
    expect(root.querySelector(".review-margin-card")).toBeNull();
    expect(addCommentCommand(view)).toBe(false);
    setActive(true);
    expect(onCount).toHaveBeenLastCalledWith(1);
  });

  it("aligns cards with the scroller and translates the layer on scroll", () => {
    const id = store.addComment(6, 10, "second", BOB);
    const { root, margin } = mountMargin();
    const card = () => root.querySelector<HTMLElement>(`.review-margin-card[data-review-id="${id}"]`)!;
    const viewport = root.querySelector<HTMLElement>(".review-margin-viewport")!;
    const layer = root.querySelector<HTMLElement>(".review-margin-layer")!;
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 40, 280, 300));
    vi.spyOn(view.scrollDOM, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 30, 600, 300));
    vi.spyOn(view, "documentTop", "get").mockImplementation(() => 45 - view.scrollDOM.scrollTop);
    const block = view.lineBlockAt(6);
    vi.spyOn(view, "lineBlockAt").mockReturnValue({ ...block, top: 100 } as typeof block);
    view.scrollDOM.scrollTop = 20;
    margin.refresh();
    expect(card().style.top).toBe("115px");
    expect(layer.style.top).toBe("-10px");
    expect(layer.style.transform).toBe("translateY(-20px)");
    view.scrollDOM.scrollTop = 35;
    view.scrollDOM.dispatchEvent(new Event("scroll"));
    expect(layer.style.transform).toBe("translateY(-35px)");
  });

  it("limits DOM cards near the viewport when the active file has over 200 items", () => {
    doc.transact(() => {
      for (let i = 0; i < 201; i++) store.addComment(6, 10, String(i), BOB);
    });
    const { root, margin } = mountMargin();
    const viewport = root.querySelector<HTMLElement>(".review-margin-viewport")!;
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 280, 300));
    margin.refresh();
    expect(margin.openCount()).toBe(201);
    const visible = root.querySelectorAll(".review-margin-card");
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.length).toBeLessThan(20);
  });
});

describe("ReviewPanel", () => {
  let container: HTMLElement;
  let doc: Y.Doc;
  let ytext: Y.Text;
  let store: ReturnType<typeof createReviewStore>;
  let bus: Bus;

  beforeEach(() => {
    setLocale("de");
    container = document.createElement("div");
    document.body.append(container);
    doc = new Y.Doc();
    ytext = doc.getText("text");
    ytext.insert(0, "Hallo Welt, das ist ein Test.");
    store = createReviewStore(doc);
    bus = new Bus();
  });

  afterEach(() => {
    store.destroy();
    doc.destroy();
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders entries and counters, filters 'nur KI', accepts items and invokes onJump", () => {
    const onJump = vi.fn();
    const panel = createReviewPanel(container, {
      bus,
      me: () => ALICE,
      canResolve: () => true,
      onJump,
    });
    panel.setStore("kapitel/eins.typ", store);

    // 1 human insertion
    ytext.insert(5, " schöne");
    store.record([{ at: 5, inserted: 7, deleted: "" }], ALICE, []);

    // 1 AI insertion + 1 AI deletion
    const beforeAi = store.items();
    ytext.delete(12, 4);
    store.record([{ at: 12, inserted: 0, deleted: "Welt" }], AI_USER, beforeAi);
    const beforeAi2 = store.items();
    ytext.insert(12, "Erde");
    store.record([{ at: 12, inserted: 4, deleted: "" }], AI_USER, beforeAi2);

    // 2 comments
    store.addComment(0, 5, "Kommentar 1", ALICE);
    store.addComment(18, 21, "Kommentar 2", BOB);

    expect(container.querySelector(".rv-counters")?.textContent).toBe(
      "3 Vorschläge · 2 Kommentare",
    );
    expect(container.querySelectorAll(".rv-item")).toHaveLength(5);
    expect(container.querySelectorAll(".rv-badge-ai")).toHaveLength(2);

    // Clicking an entry triggers onJump(path, from)
    const firstItem = container.querySelector<HTMLElement>(".rv-item")!;
    firstItem.click();
    expect(onJump).toHaveBeenCalledWith("kapitel/eins.typ", 0);

    // Filter "nur KI"
    const aiChip = container.querySelector<HTMLButtonElement>('[data-filter="ai"]')!;
    expect(aiChip.textContent).toBe("nur KI");
    aiChip.click();

    const visibleItems = container.querySelectorAll<HTMLElement>(".rv-item");
    expect(visibleItems).toHaveLength(2);

    // Click accept on the first AI item
    const acceptBtn = visibleItems[0].querySelector<HTMLButtonElement>(".rv-btn-accept")!;
    acceptBtn.click();
    expect(container.querySelectorAll(".rv-item")).toHaveLength(1);
    expect(container.querySelector(".rv-counters")?.textContent).toBe(
      "2 Vorschläge · 2 Kommentare",
    );

    // "Alle ablehnen" with confirm while "nur KI" filter is active -> rejects only remaining AI item
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const rejectAllBtn = container.querySelector<HTMLButtonElement>(".rv-reject-all")!;
    rejectAllBtn.click();
    expect(window.confirm).toHaveBeenCalled();
    expect(container.querySelectorAll(".rv-item")).toHaveLength(0);
    // Human suggestion is still present
    expect(store.items({ kinds: ["insert", "delete"] })).toHaveLength(1);

    panel.destroy();
  });

  it("supports comment threads, filter chips, visibility toggles and read-only canResolve=false in panel", () => {
    let allowResolve = false;
    const panel = createReviewPanel(container, {
      bus,
      me: () => BOB,
      canResolve: () => allowResolve,
      onJump: () => {},
    });
    panel.setStore("main.typ", store);

    ytext.insert(0, "Neu ");
    store.record([{ at: 0, inserted: 4, deleted: "" }], ALICE, []);
    const cid = store.addComment(4, 9, "Frage zu Hallo", ALICE);

    // Since canResolve is false, accept/reject and bulk buttons are disabled
    expect(container.querySelector<HTMLButtonElement>(".rv-btn-accept")!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(".rv-btn-reject")!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(".rv-accept-all")!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(".rv-reject-all")!.disabled).toBe(true);

    // Filter "Kommentare"
    container.querySelector<HTMLButtonElement>('[data-filter="comments"]')!.click();
    expect(container.querySelectorAll(".rv-item")).toHaveLength(1);

    // Reply in the panel
    const replyInput = container.querySelector<HTMLInputElement>(".rv-reply-input")!;
    replyInput.value = "Meine Antwort";
    container.querySelector<HTMLButtonElement>(".rv-btn-reply")!.click();
    expect(store.replies(cid)).toHaveLength(1);
    expect(container.querySelector(".rv-reply-text")?.textContent).toBe("Meine Antwort");

    // Resolve the comment via the "Erledigt" button
    container.querySelector<HTMLButtonElement>(".rv-btn-resolve")!.click();
    expect(container.querySelectorAll(".rv-item")).toHaveLength(0);

    // Toggle "erledigte Kommentare" chip to view resolved comments
    container.querySelector<HTMLButtonElement>('[data-filter="resolved"]')!.click();
    expect(container.querySelectorAll(".rv-item")).toHaveLength(1);

    // Delete the comment via "Löschen"
    container.querySelector<HTMLButtonElement>(".rv-btn-delete")!.click();
    expect(store.get(cid)).toBeNull();
    expect(container.querySelectorAll(".rv-item")).toHaveLength(0);

    // Reset filter to "Alle" and enable canResolve
    allowResolve = true;
    container.querySelector<HTMLButtonElement>('[data-filter="all"]')!.click();
    expect(container.querySelectorAll(".rv-item")).toHaveLength(1);
    container.querySelector<HTMLButtonElement>(".rv-accept-all")!.click();
    expect(store.items()).toHaveLength(0);

    // Visibility toggles
    expect(panel.visible).toBe(true);
    panel.hide();
    expect(panel.visible).toBe(false);
    expect(container.hidden).toBe(true);
    panel.toggle();
    expect(panel.visible).toBe(true);
    expect(container.hidden).toBe(false);

    panel.setStore(null, null);
    expect(container.querySelector(".rv-counters")?.textContent).toBe(
      "0 Vorschläge · 0 Kommentare",
    );

    panel.destroy();
  });
});
