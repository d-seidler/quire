// Top bar of the signed-in pages: "Quire" (to the dashboard) and the account menu.

import { getLocale, setLocale, type Locale } from "@quire/ui/i18n";
import type { PageContext } from "./context";
import { avatar, button, h } from "./dom";
import { t } from "./i18n";

const LANGUAGES: [Locale, string][] = [
  ["de", "Deutsch"],
  ["en", "English"],
];

export function createTopBar(ctx: PageContext): HTMLElement {
  const brand = h("a", "w-brand", t("appName"));
  brand.href = "/projects";
  const bar = h("header", "w-top", brand, h("span", "w-top-spacer"));
  if (ctx.me) bar.append(accountMenu(ctx));
  return bar;
}

/** Avatar button with the account menu (account, admin, language, sign out). `compact`: avatar
 * only, for the project page's top bar. */
export function accountMenu(ctx: PageContext, opts?: { compact?: boolean }): HTMLElement {
  const me = ctx.me!;
  const trigger = opts?.compact
    ? h("button", "w-menu-trigger w-menu-compact", avatar(me.name, me.color))
    : h("button", "w-menu-trigger", avatar(me.name, me.color), h("span", "w-menu-name", me.name));
  trigger.type = "button";
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-label", `${t("accountMenu")}: ${me.name}`);

  const menu = h("div", "w-menu");
  menu.setAttribute("role", "menu");
  menu.hidden = true;

  const item = (label: string, onClick: () => void, extra?: { checked?: boolean }) => {
    const b = button(label, "w-menu-item");
    if (extra?.checked !== undefined) {
      b.setAttribute("role", "menuitemradio");
      b.setAttribute("aria-checked", String(extra.checked));
    } else {
      b.setAttribute("role", "menuitem");
    }
    b.tabIndex = -1;
    b.addEventListener("click", () => {
      close();
      onClick();
    });
    return b;
  };

  menu.append(
    h("div", "w-menu-head", h("strong", undefined, me.name), h("span", "w-muted", me.email)),
    item(t("menuAccount"), () => ctx.go("/account")),
  );
  if (me.isAdmin) menu.append(item(t("menuAdmin"), () => ctx.go("/admin")));
  menu.append(h("div", "w-menu-sep"), h("div", "w-menu-label", t("menuLanguage")));
  for (const [code, label] of LANGUAGES) {
    menu.append(
      item(label, () => {
        setLocale(code);
        void ctx.api.updateMe({ locale: code }).catch(() => undefined);
      }, { checked: getLocale() === code }),
    );
  }
  menu.append(
    h("div", "w-menu-sep"),
    item(t("menuLogout"), () => {
      void ctx.api
        .logout()
        .catch(() => undefined)
        .then(() => {
          ctx.setMe(null);
          ctx.go("/login");
        });
    }),
  );

  const items = () => [...menu.querySelectorAll<HTMLButtonElement>(".w-menu-item")];
  const onDoc = (e: MouseEvent) => {
    if (!wrap.contains(e.target as Node)) close();
  };
  function open() {
    // The language may have changed elsewhere (e.g. the editor's menu) since the menu was built.
    menu.querySelectorAll<HTMLButtonElement>("[aria-checked]").forEach((b, i) =>
      b.setAttribute("aria-checked", String(LANGUAGES[i]?.[0] === getLocale())));
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    items()[0]?.focus();
    document.addEventListener("mousedown", onDoc);
  }
  function close() {
    if (menu.hidden) return;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    document.removeEventListener("mousedown", onDoc);
  }
  trigger.addEventListener("click", () => (menu.hidden ? open() : close()));
  menu.addEventListener("keydown", (e) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      trigger.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = (i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length;
      list[next]?.focus();
    } else if (e.key === "Tab") {
      close();
    }
  });

  const wrap = h("div", "w-menu-wrap", trigger, menu);
  return wrap;
}
