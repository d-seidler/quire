import { describe, expect, it } from "vitest";
import { createMockBackend } from "../api/mock";
import { createLocalDocs } from "./client";
import { AI_USER } from "./types";

const me = () => ({ id: "u", name: "Ich", color: "#000", kind: "human" as const });

describe("local documents", () => {
  it("keep review data across reopen and survive outside edits of the file", async () => {
    const backend = createMockBackend({ "main.typ": "Hallo Welt\n" });
    const docs = createLocalDocs(backend, me, 10);
    let doc = docs.open("main.typ");
    await doc.ready;
    const id = doc.review!.addComment(6, 10, "Welt prüfen", AI_USER);
    await doc.flush();
    docs.release("main.typ");

    // Edited outside Quire while closed: the file wins, the comment stays on "Welt".
    await backend.writeFile("main.typ", "Na, Hallo Welt\n");
    doc = docs.open("main.typ");
    await doc.ready;
    expect(doc.ytext.toString()).toBe("Na, Hallo Welt\n");
    const placed = doc.review!.get(id)!;
    expect(doc.ytext.toString().slice(placed.from, placed.to)).toBe("Welt");
    expect(placed.item.author.name).toBe("Claude (KI)");
    docs.destroy();
  });

  it("ignore the file watcher's echo of their own earlier saves (edits got lost)", async () => {
    const backend = createMockBackend({ "main.typ": "eins zwei drei\n" });
    // Writes take a while, like a real disk behind IPC.
    let release: (() => void) | null = null;
    const write = backend.writeFile.bind(backend);
    backend.writeFile = async (path, text) => {
      await new Promise<void>((r) => (release = r));
      await write(path, text);
    };
    const docs = createLocalDocs(backend, me, 10);
    const doc = docs.open("main.typ");
    await doc.ready;
    const set = (from: string, to: string) => {
      const t = doc.ytext.toString();
      const at = t.indexOf(from);
      doc.doc.transact(() => {
        doc.ytext.delete(at, from.length);
        doc.ytext.insert(at, to);
      });
    };
    const next = () => new Promise((r) => setTimeout(r, 0));

    // Edit A, saved completely.
    set("eins", "EINS");
    let saving = doc.flush();
    await next();
    release!();
    await saving;
    const afterA = doc.ytext.toString();

    // Edit B; while its save is in flight the watcher reports A (read before B landed).
    set("zwei", "ZWEI");
    saving = doc.flush();
    await next();
    doc.applyExternal(afterA);
    expect(doc.ytext.toString()).toBe("EINS ZWEI drei\n");
    release!();
    await saving;

    // The same stale echo can also arrive after the save finished.
    doc.applyExternal(afterA);
    expect(doc.ytext.toString()).toBe("EINS ZWEI drei\n");
    expect(await backend.readFile("main.typ")).toBe("EINS ZWEI drei\n");

    // A real outside change still wins.
    doc.applyExternal("ganz anders\n");
    expect(doc.ytext.toString()).toBe("ganz anders\n");
    docs.destroy();
  });
});
