import { register } from "../i18n";

export const t = register("logs", {
  de: {
    title: "Logs und Fehler",
    empty: "Keine Fehler",
    close: "Schließen",
    error: "Fehler",
    warning: "Warnung",
    errors_one: "{count} Fehler",
    errors_other: "{count} Fehler",
    warnings_one: "{count} Warnung",
    warnings_other: "{count} Warnungen",
    jump: "Zu {where} springen",
    noFile: "ohne Datei",
  },
  en: {
    title: "Logs and errors",
    empty: "No errors",
    close: "Close",
    error: "Error",
    warning: "Warning",
    errors_one: "{count} error",
    errors_other: "{count} errors",
    warnings_one: "{count} warning",
    warnings_other: "{count} warnings",
    jump: "Go to {where}",
    noFile: "no file",
  },
});
