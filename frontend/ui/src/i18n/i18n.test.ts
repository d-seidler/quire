import { describe, expect, it } from "vitest";
import { checkBundles, getLocale, register, setLocale } from "./index";

describe("i18n", () => {
  const t = register("test", {
    de: { hello: "Hallo {name}", files_one: "{count} Datei", files_other: "{count} Dateien", onlyDe: "nur deutsch" },
    en: { hello: "Hello {name}", files_one: "{count} file", files_other: "{count} files" },
  });

  it("translates, interpolates and pluralises", () => {
    setLocale("en");
    expect(getLocale()).toBe("en");
    expect(t("hello", { name: "Anna" })).toBe("Hello Anna");
    expect(t("files", { count: 1 })).toBe("1 file");
    expect(t("files", { count: 3 })).toBe("3 files");
    setLocale("de");
    expect(t("files", { count: 3 })).toBe("3 Dateien");
  });

  it("falls back to German, then to the key", () => {
    setLocale("en");
    expect(t("onlyDe")).toBe("nur deutsch");
    expect(t("missing")).toBe("missing");
  });

  it("reports keys missing in one language", () => {
    expect(checkBundles()).toContain("test.onlyDe (en)");
  });
});
