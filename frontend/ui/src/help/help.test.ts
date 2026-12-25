import { expect, it } from "vitest";
import { Bus } from "../bus";
import { checkBundles, getLocale, setLocale } from "../i18n";
import { createHelp } from "./index";

it("relabels open help without losing the search or its focus", async () => {
  const original = getLocale();
  setLocale("de");
  const host = document.createElement("div");
  document.body.append(host);
  const help = createHelp(host, new Bus());
  try {
    help.show();
    const search = host.querySelector<HTMLInputElement>(".hilfe-suche")!;
    search.value = "frac";
    search.select();

    setLocale("en");
    help.relabel();

    expect(help.isOpen()).toBe(true);
    expect(host.querySelector(".hilfe-titel")?.textContent).toBe("Typst for LaTeX users");
    expect(host.querySelector(".hilfe-abschnitt h2")?.textContent).toBe("Math");
    expect(search.placeholder).toContain("Search");
    expect(search.value).toBe("frac");
    expect(search.selectionEnd).toBe(4);
    expect(document.activeElement).toBe(search);
    expect(checkBundles()).toEqual([]);
  } finally {
    help.destroy();
    host.remove();
    setLocale(original);
  }
});
