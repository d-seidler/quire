import { expect, it } from "vitest";
import { checkBundles, getLocale, setLocale } from "../i18n";
import { createMockBackend } from "./mock";
import { openExternal } from "./opener";

it("translates file and external-link errors after a locale switch", async () => {
  const original = getLocale();
  const backend = createMockBackend({ "main.typ": "" });
  try {
    setLocale("de");
    await expect(backend.createFile("main.typ")).rejects.toThrow("existiert bereits: main.typ");
    setLocale("en");
    await expect(backend.createFile("main.typ")).rejects.toThrow("Already exists: main.typ");
    await expect(backend.renamePath("missing.typ", "new.typ")).rejects.toThrow("Not found: missing.typ");
    await expect(openExternal("file:///document")).rejects.toThrow("Link target not allowed: file:///document");
    expect(checkBundles()).toEqual([]);
  } finally {
    setLocale(original);
  }
});
