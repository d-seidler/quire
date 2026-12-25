import { register } from "../i18n";

export const t = register("shell", {
  de: {
    menu: "Menü",
    menuTitle: "Menü: Datei, Ansicht, Einstellungen, Hilfe",
    rail: "Seitenleiste",
    rail_files: "Dateien",
    rail_search: "Suche",
    rail_outline: "Gliederung",
    rail_chat: "Chat",
    rail_help: "Hilfe",
    railToggle: "{title} (⌘B blendet ein und aus)",
    modes: "Ansicht",
    mode_editor: "Editor",
    mode_both: "Beides",
    mode_pdf: "PDF",
    modeTitle_editor: "Nur den Editor zeigen",
    modeTitle_both: "Editor und PDF nebeneinander",
    modeTitle_pdf: "Nur das PDF zeigen",
    splitter: "Breite ziehen, Doppelklick setzt zurück",
    splitterRow: "Höhe ziehen, Doppelklick setzt zurück",
  },
  en: {
    menu: "Menu",
    menuTitle: "Menu: file, view, settings, help",
    rail: "Side bar",
    rail_files: "Files",
    rail_search: "Search",
    rail_outline: "Outline",
    rail_chat: "Chat",
    rail_help: "Help",
    railToggle: "{title} (⌘B shows and hides)",
    modes: "View",
    mode_editor: "Editor",
    mode_both: "Both",
    mode_pdf: "PDF",
    modeTitle_editor: "Show only the editor",
    modeTitle_both: "Editor and PDF side by side",
    modeTitle_pdf: "Show only the PDF",
    splitter: "Drag to resize, double-click resets",
    splitterRow: "Drag to resize, double-click resets",
  },
});

/** Translated tooltip of a rail entry (the app passes it as `RailEntry.title`; `relabel()` re-reads it). */
export const railTitle = (name: string): string => t(`rail_${name}`);
