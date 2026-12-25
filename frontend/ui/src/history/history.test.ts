import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkBundles, getLocale, setLocale } from "../i18n";
import { EditorView } from "@codemirror/view";
import { Bus, type BusEvents } from "../bus";
import type { FileDiff, HistoryApi, Version } from "../collab/types";
import { createHistoryPanel, groupByDay, type HistoryPanelHandle } from "./index";

const initialLocale = getLocale();
beforeEach(() => setLocale("de"));
afterEach(() => setLocale(initialLocale));

// jsdom has no layout: CodeMirror measures text ranges when it renders/scrolls.
if (!("getClientRects" in Range.prototype)) {
  Object.assign(Range.prototype, {
    getClientRects: () => Object.assign([], { item: () => null }),
    getBoundingClientRect: () => new DOMRect(),
  });
}

interface StoredVersion {
  version: Version;
  files: Record<string, string | Uint8Array>;
}

interface FakeHistory {
  api: HistoryApi;
  store: StoredVersion[];
  current: Record<string, string | Uint8Array>;
  addVersion(v: Version, files: Record<string, string | Uint8Array>): void;
}

function createFakeHistory(initial: StoredVersion[] = [], current: Record<string, string | Uint8Array> = {}): FakeHistory {
  const store: StoredVersion[] = initial.map((item) => ({
    version: { ...item.version, authors: [...item.version.authors], labels: [...item.version.labels], files: [...item.version.files] },
    files: { ...item.files },
  }));
  const currentState = { ...current };
  let seq = store.length + 1;

  function computeDiff(
    fromFiles: Record<string, string | Uint8Array>,
    toFiles: Record<string, string | Uint8Array>,
    path?: string,
  ): FileDiff[] {
    const paths = new Set([...Object.keys(fromFiles), ...Object.keys(toFiles)]);
    const out: FileDiff[] = [];
    for (const p of [...paths].sort()) {
      if (path && p !== path) continue;
      const oldVal = fromFiles[p];
      const newVal = toFiles[p];
      if (oldVal === undefined && newVal === undefined) continue;
      if (oldVal instanceof Uint8Array || newVal instanceof Uint8Array) {
        if (oldVal === newVal) continue;
        out.push({
          path: p,
          status: oldVal === undefined ? "added" : newVal === undefined ? "deleted" : "modified",
          oldPath: null,
          oldText: null,
          newText: null,
          binary: true,
        });
        continue;
      }
      if (oldVal === newVal) continue;
      out.push({
        path: p,
        status: oldVal === undefined ? "added" : newVal === undefined ? "deleted" : "modified",
        oldPath: null,
        oldText: oldVal ?? null,
        newText: newVal ?? null,
        binary: false,
      });
    }
    return out;
  }

  const findStored = (rev: string) => {
    const hit = store.find((s) => s.version.rev === rev);
    if (!hit) throw new Error(`Version ${rev} nicht gefunden`);
    return hit;
  };

  const api: HistoryApi = {
    async list(limit, before) {
      let start = 0;
      if (before !== undefined) {
        const idx = store.findIndex((s) => s.version.rev === before);
        if (idx === -1) return [];
        start = idx + 1;
      }
      return store.slice(start, start + limit).map((s) => ({
        ...s.version,
        authors: [...s.version.authors],
        labels: [...s.version.labels],
        files: [...s.version.files],
      }));
    },
    async version(rev) {
      return { ...findStored(rev).version };
    },
    async diff(from, to, path) {
      const fromEntry = findStored(from);
      const toFiles = to !== undefined ? findStored(to).files : currentState;
      return computeDiff(fromEntry.files, toFiles, path);
    },
    async fileAt(rev, path) {
      const entry = findStored(rev);
      const val = entry.files[path];
      if (val === undefined) return null;
      const bytes = val instanceof Uint8Array ? val : new TextEncoder().encode(val);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    },
    async snapshot(message) {
      const prevFiles = store[0]?.files ?? {};
      const diffs = computeDiff(prevFiles, currentState);
      if (diffs.length === 0 && store.length > 0 && !message) return null;
      const v: Version = {
        rev: `rev-${seq++}`,
        time: Date.now(),
        authors: ["Anna"],
        message: message || "Automatische Sicherung",
        labels: [],
        files: diffs.map((d) => ({
          path: d.path,
          status: d.status,
          oldPath: d.oldPath,
          additions: d.newText ? d.newText.split("\n").length : 0,
          deletions: d.oldText ? d.oldText.split("\n").length : 0,
          binary: d.binary,
        })),
      };
      store.unshift({ version: v, files: { ...currentState } });
      return { ...v };
    },
    async label(rev, name) {
      const s = findStored(rev);
      if (!s.version.labels.includes(name)) s.version.labels.push(name);
    },
    async unlabel(rev, name) {
      const s = findStored(rev);
      s.version.labels = s.version.labels.filter((l) => l !== name);
    },
    async restore(rev, path) {
      const s = findStored(rev);
      const val = s.files[path];
      if (val === undefined) delete currentState[path];
      else currentState[path] = val;
      return api.snapshot(`Wiederhergestellt: ${path}`);
    },
    async note() {},
  };

  return {
    api,
    store,
    current: currentState,
    addVersion(v, files) {
      store.push({ version: v, files });
    },
  };
}

function makeVersion(rev: string, time: number, overrides: Partial<Version> = {}): Version {
  return {
    rev,
    time,
    authors: ["Anna"],
    message: `Änderung ${rev}`,
    labels: [],
    files: [{ path: "main.typ", status: "modified", oldPath: null, additions: 2, deletions: 1, binary: false }],
    ...overrides,
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("groupByDay", () => {
  it("groups versions into Heute, Gestern and older labels in newest-first order", () => {
    const now = new Date(2026, 10, 18, 15, 0, 0); // Wed 18 Nov 2026
    const today1 = makeVersion("t1", new Date(2026, 10, 18, 10, 0).getTime());
    const today2 = makeVersion("t2", new Date(2026, 10, 18, 14, 5).getTime());
    const yesterday = makeVersion("y1", new Date(2026, 10, 17, 18, 30).getTime());
    const older = makeVersion("o1", new Date(2026, 10, 16, 12, 0).getTime());

    // Intentionally pass out of order
    const groups = groupByDay([older, today1, yesterday, today2], now);

    expect(groups.slice(0, 2).map((g) => g.day)).toEqual(["Heute", "Gestern"]);
    expect(groups[2].day).toMatch(/^Mo\.?, 16\. Nov\.? 2026$/);
    expect(groups[0].versions.map((v) => v.rev)).toEqual(["t2", "t1"]);
    expect(groups[1].versions.map((v) => v.rev)).toEqual(["y1"]);
    expect(groups[2].versions.map((v) => v.rev)).toEqual(["o1"]);
  });

  it("handles calendar boundaries across midnight even within 24 hours", () => {
    const now = new Date(2026, 10, 18, 0, 5, 0); // 00:05 on Nov 18
    const justAfterMidnight = makeVersion("a", new Date(2026, 10, 18, 0, 1).getTime());
    const justBeforeMidnight = makeVersion("b", new Date(2026, 10, 17, 23, 55).getTime()); // 10 min ago -> Gestern!
    const twoDaysAgoLate = makeVersion("c", new Date(2026, 10, 16, 23, 59).getTime()); // < 48h ago -> older!

    const groups = groupByDay([justAfterMidnight, justBeforeMidnight, twoDaysAgoLate], now);

    expect(groups.slice(0, 2).map((g) => g.day)).toEqual(["Heute", "Gestern"]);
    expect(groups[2].day).toMatch(/^Mo\.?, 16\. Nov\.? 2026$/);
    expect(groups[0].versions.map((v) => v.rev)).toEqual(["a"]);
    expect(groups[1].versions.map((v) => v.rev)).toEqual(["b"]);
    expect(groups[2].versions.map((v) => v.rev)).toEqual(["c"]);
  });

  it("returns an empty array for no versions", () => {
    expect(groupByDay([], new Date())).toEqual([]);
  });
});

describe("createHistoryPanel", () => {
  let container: HTMLElement;
  let bus: Bus;
  let statusEvents: BusEvents["status"][];
  let panel: HistoryPanelHandle | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    bus = new Bus();
    statusEvents = [];
    bus.on("status", (e) => statusEvents.push(e));
  });

  afterEach(() => {
    panel?.destroy();
    panel = null;
    container.remove();
    vi.restoreAllMocks();
  });

  function setup(fake: FakeHistory, editable = true) {
    panel = createHistoryPanel(container, {
      api: fake.api,
      bus,
      me: () => "Anna",
      canEdit: () => editable,
    });
    return panel;
  }

  function findButton(label: string, root: ParentNode = container): HTMLButtonElement {
    const btn = Array.from(root.querySelectorAll("button")).find((b) => b.textContent?.trim() === label);
    if (!btn) throw new Error(`Button "${label}" not found`);
    return btn;
  }

  it("relabels the selected version and keeps a name draft focused", async () => {
    const handle = setup(createFakeHistory([
      { version: makeVersion("r1", Date.now()), files: { "main.typ": "= Title" } },
    ]));
    await handle.show();
    const row = container.querySelector<HTMLElement>(".hist-version")!;
    row.click();
    await flush();
    findButton("Version benennen …").click();
    const input = container.querySelector<HTMLInputElement>(".hist-label-input")!;
    input.focus();
    input.value = "Draft name";
    input.setSelectionRange(0, 5);

    setLocale("en");
    handle.relabel();

    expect(container.querySelector(".hist-day-title")?.textContent).toBe("Today");
    expect(container.querySelector(".hist-diff-summary")?.textContent).toContain("Changes in version");
    expect(row.getAttribute("aria-selected")).toBe("true");
    expect(input.placeholder).toBe("Version name …");
    expect(input.value).toBe("Draft name");
    expect(input.selectionEnd).toBe(5);
    expect(document.activeElement).toBe(input);
    expect(checkBundles()).toEqual([]);
  });

  it("show() loads and renders versions grouped with time, AI badge, labels and file stats", async () => {
    const now = new Date();
    const today1405 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 14, 5).getTime();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 9, 30).getTime();

    const fake = createFakeHistory([
      {
        version: makeVersion("r2", today1405, {
          authors: ["Claude (KI)", "Anna"],
          message: "Einleitung überarbeitet",
          labels: ["Abgabe"],
          files: [
            { path: "main.typ", status: "modified", oldPath: null, additions: 5, deletions: 2, binary: false },
            { path: "bild.png", status: "added", oldPath: null, additions: 0, deletions: 0, binary: true },
          ],
        }),
        files: { "main.typ": "= Neu\nText\n", "bild.png": new Uint8Array([1, 2, 3]) },
      },
      {
        version: makeVersion("r1", yesterday, {
          authors: ["Anna"],
          message: "Erster Entwurf",
          labels: [],
          files: [{ path: "main.typ", status: "added", oldPath: null, additions: 1, deletions: 0, binary: false }],
        }),
        files: { "main.typ": "= Alt\n" },
      },
    ]);

    const p = setup(fake);
    expect(p.visible).toBe(false);

    await p.show();
    expect(p.visible).toBe(true);

    const dayTitles = Array.from(container.querySelectorAll(".hist-day-title")).map((e) => e.textContent);
    expect(dayTitles).toEqual(["Heute", "Gestern"]);

    const row2 = container.querySelector<HTMLElement>('.hist-version[data-rev="r2"]')!;
    expect(row2.querySelector(".hist-time")?.textContent).toBe("14:05");
    expect(row2.querySelector(".hist-ki-badge")?.textContent).toBe("KI");
    expect(row2.textContent).toContain("Claude (KI)");
    expect(row2.textContent).toContain("Einleitung überarbeitet");
    expect(row2.querySelector('.hist-chip[data-label="Abgabe"]')).not.toBeNull();
    expect(row2.textContent).toContain("+5");
    expect(row2.textContent).toContain("−2");
    expect(row2.textContent).toContain("Binär");
  });

  it("selecting a version loads api.diff(prev, rev), renders unifiedMergeView, binary and destroys views on switch", async () => {
    const now = Date.now();
    const fake = createFakeHistory([
      {
        version: makeVersion("r3", now),
        files: {
          "main.typ": "= Titel\nGeändert\n",
          "neu.typ": "Neue Datei\nZeile 2\n",
          "logo.png": new Uint8Array([9, 8]),
        },
      },
      {
        version: makeVersion("r2", now - 10_000),
        files: {
          "main.typ": "= Titel\nAlt\n",
          "alt.typ": "Gelöschte Datei\n",
        },
      },
      {
        version: makeVersion("r1", now - 20_000),
        files: {
          "main.typ": "= Titel\n",
        },
      },
    ]);

    const diffSpy = vi.spyOn(fake.api, "diff");
    const p = setup(fake);
    await p.show();

    container.querySelector<HTMLElement>('.hist-version[data-rev="r3"]')!.click();
    await flush();

    expect(diffSpy).toHaveBeenCalledWith("r2", "r3");

    // Binary file message
    const binaryCard = container.querySelector('.hist-file[data-path="logo.png"]')!;
    expect(binaryCard.textContent).toContain("Binärdatei geändert");
    expect(binaryCard.querySelector(".cm-editor")).toBeNull();

    // Text diffs: one read-only EditorView per text file
    const cmEditors = Array.from(container.querySelectorAll<HTMLElement>(".hist-diff .cm-editor"));
    expect(cmEditors).toHaveLength(3); // alt.typ (deleted), main.typ (modified), neu.typ (added)

    const views = cmEditors.map((dom) => EditorView.findFromDOM(dom)!);
    expect(views.every((v) => v.state.readOnly)).toBe(true);
    expect(views.every((v) => !v.contentDOM.isContentEditable)).toBe(true);

    const addedView = EditorView.findFromDOM(
      container.querySelector('.hist-file[data-path="neu.typ"] .cm-editor')!,
    )!;
    expect(addedView.state.doc.toString()).toBe("Neue Datei\nZeile 2\n");

    const deletedCard = container.querySelector('.hist-file[data-path="alt.typ"]')!;
    expect(deletedCard.textContent).toContain("Gelöschte Datei");

    // Destroy previous views when switching
    const destroySpies = views.map((v) => vi.spyOn(v, "destroy"));
    container.querySelector<HTMLElement>('.hist-version[data-rev="r2"]')!.click();
    await flush();

    expect(diffSpy).toHaveBeenCalledWith("r1", "r2");
    for (const s of destroySpies) expect(s).toHaveBeenCalledTimes(1);
  });

  it("shift-selecting a second version compares the two in chronological order", async () => {
    const now = Date.now();
    const fake = createFakeHistory([
      { version: makeVersion("r3", now), files: { "main.typ": "v3\n" } },
      { version: makeVersion("r2", now - 10_000), files: { "main.typ": "v2\n" } },
      { version: makeVersion("r1", now - 20_000), files: { "main.typ": "v1\n" } },
    ]);

    const diffSpy = vi.spyOn(fake.api, "diff");
    const p = setup(fake);
    await p.show();

    container.querySelector<HTMLElement>('.hist-version[data-rev="r3"]')!.click();
    await flush();

    container
      .querySelector<HTMLElement>('.hist-version[data-rev="r1"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await flush();

    expect(diffSpy).toHaveBeenLastCalledWith("r1", "r3");
    expect(container.querySelector('.hist-version[data-rev="r1"]')?.classList.contains("selected")).toBe(true);
    expect(container.querySelector('.hist-version[data-rev="r3"]')?.classList.contains("selected")).toBe(true);
  });

  it('"Mit aktuellem Stand vergleichen" calls api.diff(rev) without to', async () => {
    const now = Date.now();
    const fake = createFakeHistory(
      [
        { version: makeVersion("r2", now), files: { "main.typ": "v2\n" } },
        { version: makeVersion("r1", now - 10_000), files: { "main.typ": "v1\n" } },
      ],
      { "main.typ": "aktuell\n" },
    );

    const diffSpy = vi.spyOn(fake.api, "diff");
    const p = setup(fake);
    await p.show();

    container.querySelector<HTMLElement>('.hist-version[data-rev="r1"]')!.click();
    await flush();

    findButton("Mit aktuellem Stand vergleichen").click();
    await flush();

    expect(diffSpy).toHaveBeenLastCalledWith("r1");
    expect(diffSpy.mock.calls.at(-1)).toHaveLength(1);
    const view = EditorView.findFromDOM(container.querySelector(".hist-diff .cm-editor")!)!;
    expect(view.state.doc.toString()).toBe("aktuell\n");
  });

  it("shows 'Keine Änderungen' when diff returns empty", async () => {
    const now = Date.now();
    const fake = createFakeHistory([
      { version: makeVersion("r2", now), files: { "main.typ": "gleich\n" } },
      { version: makeVersion("r1", now - 10_000), files: { "main.typ": "gleich\n" } },
    ]);

    const p = setup(fake);
    await p.show();

    container.querySelector<HTMLElement>('.hist-version[data-rev="r2"]')!.click();
    await flush();

    expect(container.querySelector(".hist-diff-content")?.textContent).toContain("Keine Änderungen");
  });

  it('"Jetzt sichern" calls snapshot with optional message and refreshes', async () => {
    const now = Date.now();
    const fake = createFakeHistory(
      [{ version: makeVersion("r1", now - 10_000), files: { "main.typ": "alt\n" } }],
      { "main.typ": "neu gespeichert\n" },
    );
    const snapSpy = vi.spyOn(fake.api, "snapshot");
    const listSpy = vi.spyOn(fake.api, "list");

    const p = setup(fake);
    await p.show();
    expect(listSpy).toHaveBeenCalledTimes(1);

    const msgInput = container.querySelector<HTMLInputElement>(".hist-msg-input")!;
    msgInput.value = "Meilenstein 1";
    findButton("Jetzt sichern").click();
    await flush();

    expect(snapSpy).toHaveBeenCalledWith("Meilenstein 1");
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Meilenstein 1");
    expect(msgInput.value).toBe("");
  });

  it("adds and removes labels via inline input (no window.prompt) and filters named versions", async () => {
    const promptSpy = vi.spyOn(window, "prompt");
    const now = Date.now();
    const fake = createFakeHistory([
      { version: makeVersion("r2", now, { message: "Zweite" }), files: { "main.typ": "b" } },
      { version: makeVersion("r1", now - 10_000, { message: "Erste" }), files: { "main.typ": "a" } },
    ]);
    const labelSpy = vi.spyOn(fake.api, "label");
    const unlabelSpy = vi.spyOn(fake.api, "unlabel");

    const p = setup(fake);
    await p.show();

    const row2 = container.querySelector<HTMLElement>('.hist-version[data-rev="r2"]')!;
    findButton("Version benennen …", row2).click();

    const labelInput = row2.querySelector<HTMLInputElement>(".hist-label-input")!;
    expect(labelInput).not.toBeNull();

    // Esc in inline input closes only the input, not the panel
    labelInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(p.visible).toBe(true);
    expect(row2.querySelector(".hist-label-input")).toBeNull();

    // Open again and submit
    findButton("Version benennen …", row2).click();
    const input2 = container.querySelector<HTMLInputElement>('.hist-version[data-rev="r2"] .hist-label-input')!;
    input2.value = "Abgabe an Betreuer";
    input2.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();

    expect(promptSpy).not.toHaveBeenCalled();
    expect(labelSpy).toHaveBeenCalledWith("r2", "Abgabe an Betreuer");
    expect(container.querySelector('.hist-chip[data-label="Abgabe an Betreuer"]')).not.toBeNull();

    // Filter named versions
    const filterCheckbox = container.querySelector<HTMLInputElement>(".hist-filter-named")!;
    filterCheckbox.checked = true;
    filterCheckbox.dispatchEvent(new Event("change"));
    expect(container.querySelectorAll(".hist-version")).toHaveLength(1);
    expect(container.querySelector('.hist-version[data-rev="r2"]')).not.toBeNull();

    filterCheckbox.checked = false;
    filterCheckbox.dispatchEvent(new Event("change"));
    expect(container.querySelectorAll(".hist-version")).toHaveLength(2);

    // Remove label chip
    const removeBtn = container.querySelector<HTMLButtonElement>('.hist-chip[data-label="Abgabe an Betreuer"] .hist-chip-remove')!;
    removeBtn.click();
    await flush();

    expect(unlabelSpy).toHaveBeenCalledWith("r2", "Abgabe an Betreuer");
    expect(container.querySelector('.hist-chip[data-label="Abgabe an Betreuer"]')).toBeNull();
  });

  it("restore asks via window.confirm and calls api.restore only when confirmed", async () => {
    const now = Date.now();
    const fake = createFakeHistory(
      [
        { version: makeVersion("r2", now), files: { "main.typ": "neu\n" } },
        { version: makeVersion("r1", now - 10_000), files: { "main.typ": "alt\n" } },
      ],
      { "main.typ": "neu\n" },
    );
    const restoreSpy = vi.spyOn(fake.api, "restore");
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);

    const p = setup(fake);
    await p.show();

    container.querySelector<HTMLElement>('.hist-version[data-rev="r1"]')!.click();
    await flush();

    // Cancelled confirm
    findButton("Diesen Stand wiederherstellen").click();
    await flush();
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(restoreSpy).not.toHaveBeenCalled();

    // Accepted confirm
    findButton("Diesen Stand wiederherstellen").click();
    await flush();
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(restoreSpy).toHaveBeenCalledWith("r1", "main.typ");
    expect(fake.current["main.typ"]).toBe("alt\n");
  });

  it('pages older versions with "Ältere laden" using before', async () => {
    const now = Date.now();
    const entries: StoredVersion[] = Array.from({ length: 25 }, (_, i) => ({
      version: makeVersion(`r${25 - i}`, now - i * 60_000),
      files: { "main.typ": `v${25 - i}\n` },
    }));
    const fake = createFakeHistory(entries);
    const listSpy = vi.spyOn(fake.api, "list");

    const p = setup(fake);
    await p.show();

    expect(container.querySelectorAll(".hist-version")).toHaveLength(20);
    const loadMore = findButton("Ältere laden");
    expect(loadMore.closest<HTMLElement>(".hist-list-footer")?.hidden).toBe(false);

    loadMore.click();
    await flush();

    expect(listSpy).toHaveBeenLastCalledWith(20, "r6");
    expect(container.querySelectorAll(".hist-version")).toHaveLength(25);
    expect(loadMore.closest<HTMLElement>(".hist-list-footer")?.hidden).toBe(true);
  });

  it("emits bus status error when API calls fail", async () => {
    const fake = createFakeHistory([{ version: makeVersion("r1", Date.now()), files: { "main.typ": "a" } }]);
    vi.spyOn(fake.api, "list").mockRejectedValueOnce(new Error("Server offline"));
    vi.spyOn(fake.api, "snapshot").mockRejectedValueOnce(new Error("Sichern fehlgeschlagen"));

    const p = setup(fake);
    await p.show();

    expect(statusEvents).toContainEqual({ text: "Server offline", kind: "error" });

    findButton("Jetzt sichern").click();
    await flush();
    expect(statusEvents).toContainEqual({ text: "Sichern fehlgeschlagen", kind: "error" });
  });

  it("disables edit actions when canEdit() is false", async () => {
    const now = Date.now();
    const fake = createFakeHistory([
      { version: makeVersion("r2", now, { labels: ["Fix"] }), files: { "main.typ": "b" } },
      { version: makeVersion("r1", now - 10_000), files: { "main.typ": "a" } },
    ]);

    const p = setup(fake, false);
    await p.show();

    expect(findButton("Jetzt sichern").disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>(".hist-msg-input")!.disabled).toBe(true);
    expect(findButton("Version benennen …").disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(".hist-chip-remove")!.disabled).toBe(true);

    // Selecting & viewing diffs still works in read/review mode, but restore is disabled
    container.querySelector<HTMLElement>('.hist-version[data-rev="r2"]')!.click();
    await flush();
    expect(findButton("Diesen Stand wiederherstellen").disabled).toBe(true);
  });

  it("handles toggle(), close button and Esc key", async () => {
    const fake = createFakeHistory();
    const p = setup(fake);

    await p.toggle();
    expect(p.visible).toBe(true);

    container.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(p.visible).toBe(false);

    await p.toggle();
    expect(p.visible).toBe(true);

    container.querySelector<HTMLButtonElement>(".hist-close")!.click();
    expect(p.visible).toBe(false);
  });

  it("selecting the oldest version uses fileAt and collapses long unchanged blocks without merge controls", async () => {
    const longUnchanged = Array.from({ length: 20 }, (_, i) => `Zeile ${i + 1}`).join("\n");
    const fake = createFakeHistory([
      {
        version: makeVersion("r2", Date.now()),
        files: { "main.typ": `${longUnchanged}\nGeändert\n` },
      },
      {
        version: makeVersion("r1", Date.now() - 10_000, {
          files: [{ path: "main.typ", status: "added", oldPath: null, additions: 20, deletions: 0, binary: false }],
        }),
        files: { "main.typ": `${longUnchanged}\nOriginal\n` },
      },
    ]);
    const fileAtSpy = vi.spyOn(fake.api, "fileAt");

    const p = setup(fake);
    await p.show();

    // Check collapsed unchanged lines & no merge controls on r2
    container.querySelector<HTMLElement>('.hist-version[data-rev="r2"]')!.click();
    await flush();
    expect(container.querySelector(".cm-collapsedLines")).not.toBeNull();
    expect(container.querySelector(".cm-chunkButtons")).toBeNull();

    // Oldest version r1 has no prev -> uses fileAt
    container.querySelector<HTMLElement>('.hist-version[data-rev="r1"]')!.click();
    await flush();
    expect(fileAtSpy).toHaveBeenCalledWith("r1", "main.typ");
    const view = EditorView.findFromDOM(container.querySelector(".hist-diff .cm-editor")!)!;
    expect(view.state.doc.toString()).toBe(`${longUnchanged}\nOriginal\n`);
  });

  it("emits status info when snapshot returns null and status error on diff/restore failure", async () => {
    const fake = createFakeHistory([
      { version: makeVersion("r2", Date.now()), files: { "main.typ": "b\n" } },
      { version: makeVersion("r1", Date.now() - 10_000), files: { "main.typ": "a\n" } },
    ]);
    vi.spyOn(fake.api, "snapshot").mockResolvedValueOnce(null);
    vi.spyOn(fake.api, "diff").mockRejectedValueOnce(new Error("Diff fehlgeschlagen"));
    vi.spyOn(fake.api, "restore").mockRejectedValueOnce(new Error("Wiederherstellen fehlgeschlagen"));
    vi.spyOn(window, "confirm").mockReturnValue(true);

    const p = setup(fake);
    await p.show();

    findButton("Jetzt sichern").click();
    await flush();
    expect(statusEvents).toContainEqual({ text: "Keine Änderungen", kind: "info" });

    container.querySelector<HTMLElement>('.hist-version[data-rev="r2"]')!.click();
    await flush();
    expect(statusEvents).toContainEqual({ text: "Diff fehlgeschlagen", kind: "error" });

    // Next click succeeds so restore button is shown, then restore fails
    container.querySelector<HTMLElement>('.hist-version[data-rev="r2"]')!.click();
    await flush();
    findButton("Diesen Stand wiederherstellen").click();
    await flush();
    expect(statusEvents).toContainEqual({ text: "Wiederherstellen fehlgeschlagen", kind: "error" });
  });
});
