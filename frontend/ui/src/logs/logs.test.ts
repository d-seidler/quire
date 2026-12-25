import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Diagnostic } from "../api/types";
import { checkBundles, setLocale } from "../i18n";
import { createLogsPanel, sortDiagnostics } from "./index";

const diag = (severity: "error" | "warning", message: string, path: string | null, line?: number): Diagnostic => ({
  severity,
  message,
  path,
  range: line === undefined ? null : { start: { line, character: 2 }, end: { line, character: 5 } },
  hints: [],
});

describe("logs panel", () => {
  let container: HTMLElement;
  beforeEach(() => {
    setLocale("de");
    container = document.createElement("div");
    document.body.append(container);
  });
  afterEach(() => container.remove());

  it("sorts errors before warnings", () => {
    const d = [diag("warning", "w1", "a.typ", 0), diag("error", "e1", "b.typ", 1), diag("warning", "w2", null)];
    expect(sortDiagnostics(d).map((x) => x.message)).toEqual(["e1", "w1", "w2"]);
  });

  it("lists message and path:line; click jumps", () => {
    const onJump = vi.fn();
    const logs = createLogsPanel(container, { onJump });
    logs.setDiagnostics([
      diag("warning", "unused", "kap/a.typ", 4),
      { ...diag("error", "unknown variable", "main.typ", 9), hints: ["escape the hash"] },
      diag("warning", "no file", null),
    ]);
    const rows = [...container.querySelectorAll<HTMLButtonElement>(".lg-item")];
    expect(rows.map((r) => r.dataset.severity)).toEqual(["error", "warning", "warning"]);
    expect(rows[0].querySelector(".lg-message")?.textContent).toBe("unknown variable");
    expect(rows[0].querySelector(".lg-where")?.textContent).toBe("main.typ:10");
    expect(rows[0].querySelector(".lg-hint")?.textContent).toBe("escape the hash");
    expect(container.querySelector(".lg-counts")?.textContent).toBe("1 Fehler, 2 Warnungen");
    rows[1].click();
    expect(onJump).toHaveBeenCalledWith("kap/a.typ", { line: 4, character: 2 });
    expect(rows[2].disabled).toBe(true);
  });

  it("shows the empty state, relabels and closes", () => {
    const onClose = vi.fn();
    const logs = createLogsPanel(container, { onJump: () => {}, onClose });
    expect(container.querySelector(".lg-empty")?.textContent).toBe("Keine Fehler");
    setLocale("en");
    logs.relabel();
    expect(container.querySelector(".lg-empty")?.textContent).toBe("No errors");
    expect(container.querySelector(".lg-title")?.textContent).toBe("Logs and errors");
    container.querySelector<HTMLButtonElement>(".lg-close")!.click();
    expect(onClose).toHaveBeenCalled();
    logs.destroy();
    expect(container.children.length).toBe(0);
  });

  it("has the same keys in both languages", () => {
    expect(checkBundles().filter((p) => p.startsWith("logs."))).toEqual([]);
  });
});
