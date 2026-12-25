// Development-only diagnosis of unexpected editor scroll jumps: logs every
// programmatic scrollTop change (with stack), scroll events with large jumps,
// mouse/focus events and transactions that move the selection or scroll.
// Written to /tmp/quire-scroll.log via the debug_log command (debug builds only).

import { EditorView, ViewPlugin } from "@codemirror/view";

const enabled = () => import.meta.env.DEV && "__TAURI_INTERNALS__" in window;

let queue: string[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
function log(line: string) {
  if (!enabled()) return;
  queue.push(`${new Date().toISOString().slice(11, 23)} ${line}`);
  if (timer) return;
  timer = setTimeout(async () => {
    timer = null;
    const text = queue.join("\n") + "\n";
    queue = [];
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("debug_log", { text }).catch(() => {});
  }, 200);
}

const stack = () =>
  (new Error().stack ?? "")
    .split("\n")
    .slice(2, 9)
    .map((l) => "      " + l.trim())
    .join("\n");

export const scrollDebug = ViewPlugin.fromClass(
  class {
    last: number;
    constructor(readonly view: EditorView) {
      const el = view.scrollDOM;
      this.last = el.scrollTop;
      if (!enabled()) return;
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
      Object.defineProperty(el, "scrollTop", {
        configurable: true,
        get() {
          return desc.get!.call(this);
        },
        set(v: number) {
          const before = desc.get!.call(this);
          if (Math.abs(before - v) > 2) log(`SET scrollTop ${Math.round(before)} -> ${Math.round(v)}\n${stack()}`);
          desc.set!.call(this, v);
        },
      });
      el.addEventListener("scroll", () => {
        const top = el.scrollTop;
        if (Math.abs(top - this.last) > 300) log(`scroll jump ${Math.round(this.last)} -> ${Math.round(top)}`);
        this.last = top;
      });
      for (const type of ["mousedown", "mouseup", "dblclick", "pointerdown"] as const) {
        el.addEventListener(type, (e) => {
          const t = e.target as HTMLElement;
          log(`${type} detail=${(e as MouseEvent).detail} target=${t.className || t.tagName} top=${Math.round(el.scrollTop)} y=${(e as MouseEvent).clientY}`);
        }, true);
      }
      view.contentDOM.addEventListener("focus", () => log(`focus top=${Math.round(el.scrollTop)}`));
      view.contentDOM.addEventListener("blur", () => log(`blur top=${Math.round(el.scrollTop)}`));
      log(`attach top=${Math.round(el.scrollTop)}`);
    }
    update(u: import("@codemirror/view").ViewUpdate) {
      if (!enabled()) return;
      for (const tr of u.transactions) {
        if (tr.scrollIntoView || tr.selection || tr.docChanged) {
          log(
            `tr ${tr.isUserEvent("select") ? "select" : ""}${tr.docChanged ? " doc" : ""}${tr.scrollIntoView ? " SCROLLINTOVIEW" : ""} head=${tr.newSelection.main.head} effects=${tr.effects.length} top=${Math.round(this.view.scrollDOM.scrollTop)}`,
          );
        }
      }
    }
  },
);
