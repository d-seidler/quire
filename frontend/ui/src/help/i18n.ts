import { register } from "../i18n";

export const t = register("help", {
  de: {
    search: "Suchen, z. B. frac, tabular, cite, Fußnote …",
    close: "Hilfe schließen (Esc)",
    title: "Typst für LaTeX-Nutzer",
    copy: "Kopieren",
    copyTitle: "Typst-Beispiel in die Zwischenablage",
    copied: "Kopiert",
    copyFailed: "Nicht möglich",
    empty: "Nichts gefunden.",
    status: "Typst-Hilfe: Esc schließt, F1 öffnet wieder",
  },
  en: {
    search: "Search, e.g. frac, tabular, cite, footnote …",
    close: "Close help (Esc)",
    title: "Typst for LaTeX users",
    copy: "Copy",
    copyTitle: "Copy Typst example to clipboard",
    copied: "Copied",
    copyFailed: "Could not copy",
    empty: "No results.",
    status: "Typst help: Esc to close, F1 to reopen",
  },
});
