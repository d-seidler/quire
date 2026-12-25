import { register } from "../i18n";

export const t = register("outline", {
  de: {
    title: "Gliederung",
    refresh: "Neu einlesen",
    noMain: "Keine Hauptdatei",
    empty: "Keine Überschriften",
    loading: "Lese Gliederung …",
    jump: "Zu {path}:{line} springen",
  },
  en: {
    title: "Outline",
    refresh: "Reload",
    noMain: "No main file",
    empty: "No headings",
    loading: "Reading outline …",
    jump: "Go to {path}:{line}",
  },
});
