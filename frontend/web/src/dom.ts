// Small DOM helpers shared by the pages: elements, form fields with inline errors, modal
// dialogs, clipboard and number/time formatting.

import { getLocale } from "@quire/ui/i18n";
import { errorMessage, t } from "./i18n";

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  ...children: (Node | string | null | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  for (const c of children) if (c !== null && c !== false) el.append(c);
  return el;
}

export function button(label: string, className = "", type: "button" | "submit" = "button"): HTMLButtonElement {
  const b = h("button", className, label);
  b.type = type;
  return b;
}

let fieldSeq = 0;

export interface Field<E extends HTMLElement> {
  el: HTMLElement;
  input: E;
  setError(msg: string | null): void;
}

/** Label + control + hint + error line (linked by aria-describedby). */
export function field<E extends HTMLInputElement | HTMLSelectElement>(
  label: string,
  input: E,
  hint?: string,
): Field<E> {
  const id = `wf-${++fieldSeq}`;
  input.id = id;
  const lab = h("label", "w-label", label);
  lab.htmlFor = id;
  const err = h("p", "w-field-error");
  err.id = `${id}-err`;
  err.hidden = true;
  const describedBy = [err.id];
  const parts: (Node | null)[] = [lab, input];
  if (hint) {
    const hintEl = h("p", "w-hint", hint);
    hintEl.id = `${id}-hint`;
    describedBy.push(hintEl.id);
    parts.push(hintEl);
  }
  parts.push(err);
  input.setAttribute("aria-describedby", describedBy.join(" "));
  return {
    el: h("div", "w-field", ...parts),
    input,
    setError(msg) {
      err.textContent = msg ?? "";
      err.hidden = msg === null;
      if (msg === null) input.removeAttribute("aria-invalid");
      else input.setAttribute("aria-invalid", "true");
    },
  };
}

export function input(type: string, value = "", attrs: Record<string, string> = {}): HTMLInputElement {
  const el = h("input", "w-input");
  el.type = type;
  el.value = value;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

export function select(options: [value: string, label: string][], value?: string): HTMLSelectElement {
  const el = h("select", "w-select");
  for (const [v, label] of options) {
    const o = h("option", undefined, label);
    o.value = v;
    el.append(o);
  }
  if (value !== undefined) el.value = value;
  return el;
}

/** Form-level error / status line (role alert). */
export function messageLine(className = "w-form-error"): { el: HTMLElement; set(msg: string | null): void } {
  const el = h("p", className);
  el.setAttribute("role", className === "w-form-error" ? "alert" : "status");
  el.hidden = true;
  return {
    el,
    set(msg) {
      el.textContent = msg ?? "";
      el.hidden = msg === null;
    },
  };
}

/** Runs `fn` with the submit button disabled; returns false and shows the error on failure. */
export async function busy(btn: HTMLButtonElement | null, show: (msg: string | null) => void, fn: () => Promise<void>): Promise<boolean> {
  show(null);
  if (btn) btn.disabled = true;
  try {
    await fn();
    return true;
  } catch (err) {
    show(errorMessage(err));
    return false;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---- dialogs ----------------------------------------------------------------

export interface DialogHandle {
  dialog: HTMLDialogElement;
  body: HTMLElement;
  close(): void;
  /** Resolves when the dialog is closed (by any means). */
  closed: Promise<void>;
}

let dialogSeq = 0;

export function openDialog(title: string, className = ""): DialogHandle {
  const dialog = h("dialog", `w-dialog ${className}`.trim());
  const titleId = `wd-${++dialogSeq}`;
  const heading = h("h2", "w-dialog-title", title);
  heading.id = titleId;
  dialog.setAttribute("aria-labelledby", titleId);
  const closeBtn = button("×", "w-dialog-close");
  closeBtn.setAttribute("aria-label", t("close"));
  const body = h("div", "w-dialog-body");
  dialog.append(h("div", "w-dialog-head", heading, closeBtn), body);
  document.body.append(dialog);

  let resolve!: () => void;
  const closed = new Promise<void>((r) => (resolve = r));
  const close = () => {
    if (!dialog.isConnected) return;
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    dialog.remove();
    resolve();
  };
  closeBtn.addEventListener("click", close);
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  dialog.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  });
  dialog.addEventListener("mousedown", (e) => {
    if (e.target === dialog) close();
  });
  // jsdom lacks showModal(); fall back to the open attribute.
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  return { dialog, body, close, closed };
}

/** Yes/no question; resolves true on confirm. */
export function confirmDialog(title: string, text: string, confirmLabel: string, danger = true): Promise<boolean> {
  const d = openDialog(title, "w-confirm");
  let ok = false;
  const yes = button(confirmLabel, danger ? "w-btn-danger" : "w-btn-primary");
  const no = button(t("cancel"));
  yes.addEventListener("click", () => {
    ok = true;
    d.close();
  });
  no.addEventListener("click", () => d.close());
  d.body.append(h("p", "w-confirm-text", text), h("div", "w-actions", no, yes));
  no.focus();
  return d.closed.then(() => ok);
}

// ---- clipboard ----------------------------------------------------------------

/** Copies `text`; the button shows "Kopiert" for a moment. */
export async function copyText(text: string, btn?: HTMLButtonElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // no clipboard permission: select the neighbouring field so Ctrl+C works
    const field = btn?.parentElement?.querySelector("input");
    field?.select();
    return;
  }
  if (!btn) return;
  const original = btn.textContent;
  btn.textContent = t("copied");
  setTimeout(() => {
    if (btn.isConnected) btn.textContent = original;
  }, 1500);
}

/** Read-only field with the value and a copy button. */
export function copyRow(value: string, label = t("copy")): HTMLElement {
  const field = input("text", value, { readonly: "", "aria-label": label });
  field.classList.add("w-copy-input");
  field.addEventListener("focus", () => field.select());
  const btn = button(label, "w-btn-primary");
  btn.addEventListener("click", () => void copyText(value, btn));
  return h("div", "w-copy-row", field, btn);
}

// ---- formatting ----------------------------------------------------------------

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 86_400_000],
  ["month", 30 * 86_400_000],
  ["week", 7 * 86_400_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "vor 3 Stunden" / "in 5 days". */
export function relativeTime(ms: number, now = Date.now()): string {
  const diff = ms - now;
  const rtf = new Intl.RelativeTimeFormat(getLocale(), { numeric: "auto" });
  for (const [unit, size] of UNITS) {
    if (Math.abs(diff) >= size) return rtf.format(Math.round(diff / size), unit);
  }
  return rtf.format(0, "minute");
}

export function formatDate(ms: number): string {
  return new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium" }).format(ms);
}

export function formatSize(bytes: number): string {
  const nf = (n: number) => new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 }).format(n);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${nf(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${nf(bytes / 1024 / 1024)} MB`;
  return `${nf(bytes / 1024 ** 3)} GB`;
}

export function avatar(name: string, color: string): HTMLElement {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0]?.[0] ?? "?");
  const el = h("span", "w-avatar", letters.toUpperCase());
  el.style.backgroundColor = color;
  el.setAttribute("aria-hidden", "true");
  return el;
}
