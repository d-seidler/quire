import { StateEffect, StateField } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import type { Placed } from "./index";

type CommentRange = { from: number; to: number };

interface MarginConnection {
  canStartComment(): boolean;
  startComment(range: CommentRange): void;
  update(update: ViewUpdate, items: Placed[], itemsChanged: boolean): void;
}

// Only the active view has a connection. The extension's ViewPlugin reports
// updates here without dispatching from inside a CodeMirror update.
export const marginConnections = new WeakMap<EditorView, MarginConnection>();

interface Presentation {
  offerComment: boolean;
  focused: readonly string[];
}

export const presentMargin = StateEffect.define<Presentation>();
export const marginPresentation = StateField.define<Presentation>({
  create: () => ({ offerComment: false, focused: [] }),
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(presentMargin)) return effect.value;
    }
    return value;
  },
});
