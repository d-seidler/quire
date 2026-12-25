// Editor theme and Typst highlighting. Colours are CSS variables (styles.css,
// editor.css), so light/dark follows `prefers-color-scheme` without
// reconfiguring the editor.

import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { typstTags } from "codemirror-lang-typst/lezer";

const highlightStyle = HighlightStyle.define([
  { tag: t.comment, color: "var(--hl-comment)", fontStyle: "italic" },
  { tag: t.monospace, color: "var(--hl-raw)", fontFamily: "var(--font-mono)" },
  { tag: typstTags.mathDelimiter, color: "var(--hl-math)" },
  { tag: typstTags.listMarker, color: "var(--hl-marker)" },
  { tag: typstTags.interpolated, color: "var(--hl-marker)" },
  { tag: [t.escape, t.labelName], color: "var(--hl-escape)" },
  { tag: [t.keyword, t.null, t.atom, t.bool], color: "var(--hl-keyword)" },
  { tag: t.number, color: "var(--hl-number)" },
  { tag: t.string, color: "var(--hl-string)" },
  { tag: t.function(t.variableName), color: "var(--hl-function)" },
  { tag: t.propertyName, color: "var(--hl-marker)" },
  { tag: t.heading, fontWeight: "bold", color: "var(--hl-heading)" },
  { tag: t.strong, fontWeight: "bold" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.link, textDecoration: "underline" },
  { tag: t.invalid, color: "var(--error)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--bg)", color: "var(--fg)", fontSize: "14px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.55" },
  ".cm-content": { caretColor: "var(--fg)", padding: "8px 0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--fg)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection":
    { backgroundColor: "var(--cm-selection)" },
  ".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--fg-muted)", borderRight: "none" },
  ".cm-activeLine": { backgroundColor: "var(--cm-active-line)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--cm-active-line)", color: "var(--fg)" },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": { backgroundColor: "var(--cm-bracket)", outline: "none" },
  ".cm-searchMatch": { backgroundColor: "var(--cm-search)" },
  ".cm-panels": { backgroundColor: "var(--bg-alt)", color: "var(--fg)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  ".cm-tooltip": { backgroundColor: "var(--bg-alt)", color: "var(--fg)", border: "1px solid var(--border)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent)", color: "#fff" },
  ".cm-diagnostic": { whiteSpace: "pre-wrap" },
});

export const editorTheme = [theme, syntaxHighlighting(highlightStyle)];
