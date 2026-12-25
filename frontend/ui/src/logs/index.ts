// Logs panel below the PDF: diagnostics of the last compilation, errors first; click jumps.
import "./logs.css";
import type { Diagnostic, Pos } from "../api/types";
import { t } from "./i18n";

export interface LogsOptions {
  onJump(path: string, pos: Pos): void;
  /** Shows a × in the header (the app hides the panel). */
  onClose?(): void;
}

export interface LogsHandle {
  setDiagnostics(d: Diagnostic[]): void;
  relabel(): void;
  destroy(): void;
}

/** Errors before warnings, each group in the compiler's order. */
export function sortDiagnostics(d: Diagnostic[]): Diagnostic[] {
  return [...d.filter((x) => x.severity === "error"), ...d.filter((x) => x.severity !== "error")];
}

export function createLogsPanel(container: HTMLElement, options: LogsOptions): LogsHandle {
  container.classList.add("lg");
  const header = document.createElement("div");
  header.className = "lg-header";
  const title = document.createElement("span");
  title.className = "lg-title";
  const counts = document.createElement("span");
  counts.className = "lg-counts";
  header.append(title, counts);
  let close: HTMLButtonElement | null = null;
  if (options.onClose) {
    close = document.createElement("button");
    close.type = "button";
    close.className = "lg-close";
    close.textContent = "×";
    close.addEventListener("click", () => options.onClose?.());
    header.append(close);
  }
  const list = document.createElement("div");
  list.className = "lg-list";
  container.replaceChildren(header, list);

  let diagnostics: Diagnostic[] = [];

  const render = () => {
    const errors = diagnostics.filter((d) => d.severity === "error").length;
    const warnings = diagnostics.length - errors;
    counts.textContent = diagnostics.length
      ? [errors ? t("errors", { count: errors }) : "", warnings ? t("warnings", { count: warnings }) : ""]
          .filter(Boolean)
          .join(", ")
      : "";
    if (!diagnostics.length) {
      const p = document.createElement("p");
      p.className = "lg-empty";
      p.textContent = t("empty");
      list.replaceChildren(p);
      return;
    }
    list.replaceChildren(
      ...sortDiagnostics(diagnostics).map((d) => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "lg-item";
        row.dataset.severity = d.severity;
        const kind = document.createElement("span");
        kind.className = "lg-kind";
        kind.textContent = t(d.severity === "error" ? "error" : "warning");
        const message = document.createElement("span");
        message.className = "lg-message";
        message.textContent = d.message;
        const where = document.createElement("span");
        where.className = "lg-where";
        const pos = d.range?.start ?? null;
        const text = d.path ? (pos ? `${d.path}:${pos.line + 1}` : d.path) : t("noFile");
        where.textContent = text;
        row.append(kind, message, where);
        for (const hint of d.hints) {
          const h = document.createElement("span");
          h.className = "lg-hint";
          h.textContent = hint;
          row.append(h);
        }
        const path = d.path;
        if (path && pos) {
          row.title = t("jump", { where: text });
          row.addEventListener("click", () => options.onJump(path, pos));
        } else {
          row.disabled = true;
        }
        return row;
      }),
    );
  };

  const relabel = () => {
    title.textContent = t("title");
    if (close) {
      close.title = t("close");
      close.setAttribute("aria-label", t("close"));
    }
    render();
  };
  relabel();

  return {
    setDiagnostics(d) {
      diagnostics = d;
      render();
    },
    relabel,
    destroy() {
      container.classList.remove("lg");
      container.replaceChildren();
    },
  };
}
