// Searchable Typst help overlay with section navigation and copy buttons.
import "./help.css";
import type { Bus } from "../bus";
import { getLocale } from "../i18n";
import { content } from "./content";
import { filtern, type Abschnitt, type Eintrag } from "./inhalt";
import { t } from "./i18n";

export interface HelpHandle {
  show(): void;
  hide(): void;
  toggle(): void;
  isOpen(): boolean;
  relabel(): void;
  destroy(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

async function kopieren(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function createHelp(container: HTMLElement, bus: Bus): HelpHandle {
  container.hidden = true;
  container.classList.add("hilfe");
  container.tabIndex = -1;

  const suche = el("input", "hilfe-suche");
  suche.type = "search";
  suche.spellcheck = false;
  const schliessen = el("button", "hilfe-btn", "✕");
  const kopf = el("div", "hilfe-kopf", undefined);
  const titel = el("span", "hilfe-titel");
  kopf.append(titel, suche, schliessen);

  const leiste = el("nav", "hilfe-leiste");
  const inhalt = el("div", "hilfe-inhalt");
  const koerper = el("div", "hilfe-koerper");
  koerper.append(leiste, inhalt);
  container.append(kopf, koerper);

  const zeile = (e: Eintrag, focusKey: string): HTMLElement => {
    const z = el("div", "hilfe-zeile");
    const links = el("div", "hilfe-latex");
    if (e.latex) links.append(el("code", "", e.latex));
    const rechts = el("div", "hilfe-typst");
    const code = el("pre", "hilfe-code", e.typst);
    const knopf = el("button", "hilfe-kopieren", t("copy"));
    knopf.title = t("copyTitle");
    knopf.dataset.helpFocus = focusKey;
    knopf.addEventListener("click", async () => {
      const ok = await kopieren(e.typst);
      knopf.textContent = ok ? t("copied") : t("copyFailed");
      setTimeout(() => (knopf.textContent = t("copy")), 1200);
    });
    rechts.append(code, knopf);
    z.append(links, rechts);
    if (e.hinweis) z.append(el("div", "hilfe-hinweis", e.hinweis));
    return z;
  };

  const abschnitt = (a: Abschnitt, original: Abschnitt): HTMLElement => {
    const s = el("section", "hilfe-abschnitt");
    s.id = `hilfe-${a.id}`;
    s.append(el("h2", "", a.titel));
    if (a.einleitung) s.append(el("p", "hilfe-einleitung", a.einleitung));
    const kopfzeile = el("div", "hilfe-zeile hilfe-spalten");
    kopfzeile.append(el("div", "", "LaTeX"), el("div", "", "Typst"));
    s.append(kopfzeile, ...a.eintraege.map((entry) => zeile(entry, `${a.id}-${original.eintraege.indexOf(entry)}`)));
    return s;
  };

  let renderedLocale: ReturnType<typeof getLocale> | undefined;
  const zeichnen = () => {
    renderedLocale = getLocale();
    const sections = content[renderedLocale];
    const treffer = filtern(sections, suche.value);
    inhalt.replaceChildren(
      ...(treffer.length ? treffer.map((a) => abschnitt(a, sections.find((section) => section.id === a.id)!)) : [el("p", "hilfe-leer", t("empty"))]),
    );
    leiste.replaceChildren(
      ...treffer.map((a) => {
        const b = el("button", "hilfe-link", a.titel);
        b.dataset.helpFocus = a.id;
        b.addEventListener("click", () =>
          inhalt.querySelector(`#hilfe-${a.id}`)?.scrollIntoView({ block: "start" }),
        );
        return b;
      }),
    );
  };

  let zeitgeber: ReturnType<typeof setTimeout> | null = null;
  suche.addEventListener("input", () => {
    if (zeitgeber) clearTimeout(zeitgeber);
    zeitgeber = setTimeout(zeichnen, 120);
  });
  schliessen.addEventListener("click", () => handle.hide());
  container.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      handle.hide();
    }
  });

  const relabel = () => {
    titel.textContent = t("title");
    suche.placeholder = t("search");
    schliessen.title = t("close");
    if (renderedLocale === getLocale()) return;
    const active = document.activeElement;
    const focusKey = active instanceof HTMLElement && container.contains(active)
      ? active.dataset.helpFocus
      : undefined;
    const scrollTop = inhalt.scrollTop;
    const navScrollTop = leiste.scrollTop;
    zeichnen();
    if (focusKey) {
      const replacement = container.querySelector<HTMLElement>(`[data-help-focus="${focusKey}"]`);
      (replacement ?? suche).focus({ preventScroll: true });
    }
    inhalt.scrollTop = scrollTop;
    leiste.scrollTop = navScrollTop;
  };

  relabel();

  const handle: HelpHandle = {
    show() {
      container.hidden = false;
      suche.focus();
      suche.select();
      bus.emit("status", { text: t("status") });
    },
    hide() {
      container.hidden = true;
    },
    toggle() {
      if (container.hidden) handle.show();
      else handle.hide();
    },
    isOpen: () => !container.hidden,
    relabel,
    destroy() {
      if (zeitgeber) clearTimeout(zeitgeber);
      container.replaceChildren();
    },
  };
  return handle;
}
