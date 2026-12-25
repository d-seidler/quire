import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getLocale, setLocale } from "@quire/ui/i18n";
import { createMockApi, MOCK_USER_ID } from "./api/mock";
import { redirectFor, startApp, type App } from "./app";
import type { User } from "./api/types";
import { inviteLink } from "./pages/admin";
import { inviteName } from "./pages/auth";
import { loginPath, parseRoute, routePath, safeNext } from "./router";

describe("account invite names", () => {
  it("carries the admin's name in the link and prefills it from there", () => {
    const link = inviteLink("https://box.example/invite/account/tok", "  Bea Beispiel ");
    expect(link).toBe("https://box.example/invite/account/tok?name=Bea+Beispiel");
    expect(inviteLink("https://box.example/invite/account/tok", " ")).toBe("https://box.example/invite/account/tok");
    expect(inviteLink(null, "Bea")).toBeNull();
    expect(parseRoute("/invite/account/tok?name=Bea+Beispiel")).toEqual({ name: "register", token: "tok" });
    expect(inviteName("/invite/account/tok?name=Bea+Beispiel")).toBe("Bea Beispiel");
    expect(inviteName("/invite/account/tok?name=Ada%20Admin")).toBe("Ada Admin");
    expect(inviteName("/invite/account/tok")).toBe("");
  });
});

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("parseRoute", () => {
  it("knows every route", () => {
    expect(parseRoute("/login?next=%2Fadmin")).toEqual({ name: "login", next: "/admin" });
    expect(parseRoute("/login")).toEqual({ name: "login", next: null });
    expect(parseRoute("/invite/account/abc")).toEqual({ name: "register", token: "abc" });
    expect(parseRoute("/invite/xyz")).toEqual({ name: "invite", token: "xyz" });
    expect(parseRoute("/projects")).toEqual({ name: "projects" });
    expect(parseRoute("/project/p%201")).toEqual({ name: "project", id: "p 1" });
    expect(parseRoute("/admin")).toEqual({ name: "admin" });
    expect(parseRoute("/account")).toEqual({ name: "account" });
  });

  it("sends unknown paths to the dashboard", () => {
    for (const p of ["/", "/nope", "/project", "/project/a/b", "/invite/account", "/admin/x"]) {
      expect(parseRoute(p)).toEqual({ name: "projects" });
    }
  });

  it("round-trips through routePath", () => {
    for (const p of ["/invite/account/a", "/invite/b", "/project/c", "/admin", "/account", "/projects"]) {
      expect(routePath(parseRoute(p))).toBe(p);
    }
  });
});

describe("next", () => {
  it("accepts only local app paths", () => {
    expect(safeNext("/project/1")).toBe("/project/1");
    expect(safeNext("//evil.example")).toBe("/projects");
    expect(safeNext("https://evil.example")).toBe("/projects");
    expect(safeNext("/login?next=/x")).toBe("/projects");
    expect(safeNext(null)).toBe("/projects");
    expect(safeNext("/\t/evil.example")).toBe("/projects");
    expect(safeNext("/\n/evil.example")).toBe("/projects");
    expect(safeNext("/x\\..\\\\evil.example")).toBe("/projects");
    expect(safeNext("/project/1?tab=a#b")).toBe("/project/1?tab=a#b");
    expect(loginPath("/invite/abc")).toBe("/login?next=%2Finvite%2Fabc");
    expect(loginPath("/projects")).toBe("/login");
  });

  it("guards routes by session and admin flag", () => {
    const user = { id: "u", isAdmin: false } as User;
    expect(redirectFor(parseRoute("/admin"), "/admin", null)).toBe("/login?next=%2Fadmin");
    expect(redirectFor(parseRoute("/invite/account/t"), "/invite/account/t", null)).toBeNull();
    expect(redirectFor(parseRoute("/admin"), "/admin", user)).toBe("/projects");
    expect(redirectFor(parseRoute("/login?next=%2Faccount"), "/login?next=%2Faccount", user)).toBe("/account");
    expect(redirectFor(parseRoute("/project/1"), "/project/1", user)).toBeNull();
  });
});

describe("app routing", () => {
  let app: App | null = null;
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });
  afterEach(() => {
    app?.destroy();
    app = null;
  });

  it("replaces unknown paths with /projects", async () => {
    history.replaceState(null, "", "/does/not/exist");
    app = await startApp(root, createMockApi());
    expect(location.pathname).toBe("/projects");
    expect(root.dataset.route).toBe("projects");
  });

  it("sends a signed-out user to login and back to `next` after login", async () => {
    history.replaceState(null, "", "/invite/tok-thesis");
    app = await startApp(root, createMockApi({ signedInAs: null }));
    expect(location.pathname + location.search).toBe("/login?next=%2Finvite%2Ftok-thesis");

    const [email, password] = root.querySelectorAll<HTMLInputElement>("input");
    email.value = "mara@example.org";
    password.value = "passwort123";
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await tick();
    expect(location.pathname).toBe("/invite/tok-thesis");
    expect(root.dataset.route).toBe("invite");
    expect(app.me()?.id).toBe("u-mara");
  });

  it("switches to the account's language after login", async () => {
    setLocale("en");
    history.replaceState(null, "", "/login");
    app = await startApp(root, createMockApi({ signedInAs: null }));
    const [email, password] = root.querySelectorAll<HTMLInputElement>("input");
    email.value = "dennis@example.org";
    password.value = "passwort123";
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await tick();
    expect(location.pathname).toBe("/projects");
    expect(getLocale()).toBe("de");
    expect(document.documentElement.lang).toBe("de");
    expect(root.querySelector(".w-new-project")?.textContent).toBe("Neues Projekt");
    setLocale("en");
  });

  it("shows field errors instead of submitting empty forms", async () => {
    history.replaceState(null, "", "/login");
    app = await startApp(root, createMockApi({ signedInAs: null }));
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await tick();
    const invalid = root.querySelectorAll("[aria-invalid=true]");
    expect(invalid).toHaveLength(2);
    expect(root.querySelector(".w-field-error:not([hidden])")?.textContent).not.toBe("");
    expect(location.pathname).toBe("/login");
  });

  it("keeps non-admins away from /admin", async () => {
    history.replaceState(null, "", "/admin");
    app = await startApp(root, createMockApi({ signedInAs: MOCK_USER_ID }));
    expect(location.pathname).toBe("/projects");
  });

  it("follows in-app links and back/forward", async () => {
    history.replaceState(null, "", "/projects");
    app = await startApp(root, createMockApi());
    await tick();
    const link = root.querySelector<HTMLAnchorElement>("a.w-project-link")!;
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    expect(location.pathname).toMatch(/^\/project\//);
    expect(root.dataset.route).toBe("project");
    history.replaceState(null, "", "/account");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(root.dataset.route).toBe("account");
  });
});
