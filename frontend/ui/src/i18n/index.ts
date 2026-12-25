// Interface texts in German and English (CONTRACT).
//
// Every module registers its own texts under a namespace, in its own file, so parallel work
// never touches a shared dictionary:
//
//   // sidebar/i18n.ts
//   import { register } from "../i18n";
//   export const t = register("sidebar", {
//     de: { newFile: "Neue Datei", files_one: "{count} Datei", files_other: "{count} Dateien" },
//     en: { newFile: "New file", files_one: "{count} file", files_other: "{count} files" },
//   });
//   // use: t("newFile"), t("files", { count: 3 })
//
// `{name}` is replaced by `params.name`. With a numeric `params.count`, `<key>_one` /
// `<key>_other` are tried first (Intl.PluralRules). Missing in the current language: German,
// then the key itself (and a console warning in development). Both languages must have the same
// keys (tests check this with `checkBundles()`).

export type Locale = "de" | "en";
export type Texts = Record<string, string>;
export type Params = Record<string, string | number>;
export type Translate = (key: string, params?: Params) => string;

const STORAGE_KEY = "quire.locale";
const bundles = new Map<string, Record<Locale, Texts>>();
const listeners = new Set<(locale: Locale) => void>();

function initialLocale(): Locale {
  try {
    const stored = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (stored === "de" || stored === "en") return stored;
  } catch {
    // no storage (tests, privacy mode)
  }
  const lang = globalThis.navigator?.language ?? "de";
  return lang.toLowerCase().startsWith("de") ? "de" : "en";
}

let current: Locale = initialLocale();

export function getLocale(): Locale {
  return current;
}

/** Switches the language, stores it and notifies listeners (they re-render their texts). */
export function setLocale(locale: Locale): void {
  if (locale === current) return;
  current = locale;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, locale);
  } catch {
    // ignore
  }
  document.documentElement.lang = locale;
  for (const cb of [...listeners]) cb(locale);
}

export function onLocaleChange(cb: (locale: Locale) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function interpolate(text: string, params?: Params): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (all, name: string) => (name in params ? String(params[name]) : all));
}

function lookup(texts: Texts | undefined, key: string, params: Params | undefined, locale: Locale): string | undefined {
  if (!texts) return undefined;
  if (params && typeof params.count === "number") {
    const form = new Intl.PluralRules(locale).select(params.count);
    const plural = texts[`${key}_${form}`] ?? texts[`${key}_other`];
    if (plural !== undefined) return plural;
  }
  return texts[key];
}

/** Registers the texts of a namespace and returns its translate function. */
export function register(namespace: string, texts: Record<Locale, Texts>): Translate {
  bundles.set(namespace, texts);
  return (key, params) => translate(namespace, key, params);
}

export function translate(namespace: string, key: string, params?: Params): string {
  const bundle = bundles.get(namespace);
  const text =
    lookup(bundle?.[current], key, params, current) ?? lookup(bundle?.de, key, params, "de");
  if (text === undefined) {
    if (import.meta.env?.DEV) console.warn(`i18n: missing ${namespace}.${key}`);
    return key;
  }
  return interpolate(text, params);
}

/** Keys present in one language but not in the other, as "ns.key (de|en)". Empty = fine. */
export function checkBundles(): string[] {
  const problems: string[] = [];
  for (const [ns, { de, en }] of bundles) {
    for (const k of Object.keys(de)) if (!(k in en)) problems.push(`${ns}.${k} (en)`);
    for (const k of Object.keys(en)) if (!(k in de)) problems.push(`${ns}.${k} (de)`);
  }
  return problems;
}
