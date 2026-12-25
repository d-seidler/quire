import { register } from "../i18n";

export const t = register("api", {
  de: {
    linkNotAllowed: "Link-Ziel nicht erlaubt: {url}",
    pathExists: "existiert bereits: {path}",
    pathMissing: "nicht gefunden: {path}",
    moveIntoSelf: "{path} kann nicht in sich selbst verschoben werden",
  },
  en: {
    linkNotAllowed: "Link target not allowed: {url}",
    pathExists: "Already exists: {path}",
    pathMissing: "Not found: {path}",
    moveIntoSelf: "Cannot move {path} into itself",
  },
});
