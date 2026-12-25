// Types and search for the Typst help content.

export interface Eintrag {
  /** LaTeX equivalent, if one exists. */
  latex: string;
  /** Typst example as typed. */
  typst: string;
  /** Short explanation or caveat. */
  hinweis?: string;
  /** Compile as a standalone example in tests. */
  pruefen?: boolean;
}

export interface Abschnitt {
  id: string;
  titel: string;
  einleitung?: string;
  eintraege: Eintrag[];
}

export { ABSCHNITTE } from "./content";

/** Match all search terms, ignoring case. */
export function filtern(abschnitte: Abschnitt[], suche: string): Abschnitt[] {
  const woerter = suche.toLowerCase().split(/\s+/).filter(Boolean);
  if (!woerter.length) return abschnitte;
  const passt = (text: string) => woerter.every((w) => text.toLowerCase().includes(w));
  return abschnitte
    .map((a) => ({
      ...a,
      eintraege: passt(a.titel)
        ? a.eintraege
        : a.eintraege.filter((e) => passt(`${e.latex} ${e.typst} ${e.hinweis ?? ""}`)),
    }))
    .filter((a) => a.eintraege.length > 0);
}
