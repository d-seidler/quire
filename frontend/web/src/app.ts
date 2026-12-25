// The web app: session state, route guards and page switching.

import { getLocale, onLocaleChange, setLocale } from "@quire/ui/i18n";
import type { ApiClient } from "./api/client";
import { ApiError } from "./api/client";
import type { User } from "./api/types";
import type { PageContext } from "./context";
import { renderDashboard } from "./dashboard";
import { h } from "./dom";
import { errorMessage, t } from "./i18n";
import { renderAccount } from "./pages/account";
import { renderAdmin } from "./pages/admin";
import { renderLogin, renderProjectInvite, renderRegister } from "./pages/auth";
import { takeFlash } from "./pages/flash";
import { renderProject, type PageElement } from "./pages/project";
import { createRouter, isPublic, loginPath, safeNext, type Route, type Router } from "./router";
import { createTopBar } from "./topbar";

export interface App {
  router: Router;
  me(): User | null;
  signOut(): Promise<void>;
  destroy(): void;
}

/** Where a route actually goes for the given user (null: render it). */
export function redirectFor(route: Route, path: string, me: User | null): string | null {
  if (!me) return isPublic(route) ? null : loginPath(path);
  if (route.name === "login") return safeNext(route.next);
  if (route.name === "admin" && !me.isAdmin) return "/projects";
  return null;
}

export async function startApp(root: HTMLElement, api: ApiClient, win: Window = window): Promise<App> {
  let me: User | null = null;
  let top: HTMLElement | null = null;
  // setLocale only touches `lang` on a change; index.html's default may be the other language.
  win.document.documentElement.lang = getLocale();

  try {
    me = (await api.me()).user;
    setLocale(me.locale);
  } catch (err) {
    if (!(err instanceof ApiError && err.code === "unauthenticated")) {
      root.replaceChildren(h("p", "w-form-error w-boot-error", errorMessage(err)));
    }
  }

  const ctx = (path: string): PageContext => ({
    api,
    me,
    path,
    go: (p, opts) => router.go(p, opts),
    setMe(user) {
      me = user;
      // Once signed in, the account's language applies to every page (not the browser's).
      if (user) setLocale(user.locale);
      if (top && user) {
        const fresh = createTopBar(ctx(router.path()));
        top.replaceWith(fresh);
        top = fresh;
      }
    },
  });

  const page = (route: Route, c: PageContext): PageElement => {
    switch (route.name) {
      case "login":
        return renderLogin(c, route.next);
      case "register":
        return renderRegister(c, route.token);
      case "invite":
        return renderProjectInvite(c, route.token);
      case "project":
        return renderProject(c, route.id);
      case "admin":
        return renderAdmin(c);
      case "account":
        return renderAccount(c);
      case "projects":
        return renderDashboard(c);
    }
  };

  const TITLES: Partial<Record<Route["name"], string>> = {
    login: "loginTitle",
    register: "registerTitle",
    admin: "adminTitle",
    account: "accountTitle",
  };

  let current: PageElement | null = null;

  const render = (route: Route, path: string) => {
    const target = redirectFor(route, path, me);
    if (target !== null && target !== path) {
      router.go(target, { replace: true });
      return;
    }
    for (const d of document.querySelectorAll("dialog.w-dialog")) d.remove();
    current?.destroy?.();
    const c = ctx(path);
    const key = TITLES[route.name];
    document.title = key ? `${t(key)} – ${t("appName")}` : t("appName");
    const content: PageElement = page(route, c);
    current = content;
    // The project page is a full-window workspace with its own top bar.
    top = me && !isPublic(route) && route.name !== "project" ? createTopBar(c) : null;
    const message = takeFlash();
    const flash = message ? h("p", "w-flash", message) : null;
    flash?.setAttribute("role", "status");
    root.replaceChildren(...(top ? [top] : []), ...(flash ? [flash] : []), content);
    root.dataset.route = route.name;
  };

  const router = createRouter(render, win);
  api.onUnauthenticated = () => {
    me = null;
    const route = router.route();
    if (!isPublic(route)) router.go(loginPath(router.path()), { replace: true });
  };
  // The workspace relabels itself; re-rendering would close the open project.
  const offLocale = onLocaleChange(() => {
    if (router.route().name !== "project") render(router.route(), router.path());
  });
  router.start();

  return {
    router,
    me: () => me,
    async signOut() {
      await api.logout().catch(() => undefined);
      me = null;
      router.go("/login");
    },
    destroy() {
      current?.destroy?.();
      offLocale();
      router.destroy();
      api.onUnauthenticated = null;
    },
  };
}
