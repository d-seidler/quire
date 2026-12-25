import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, CSRF_HEADER, createApiClient } from "./client";

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(...responses: Response[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const res = responses.shift();
    if (!res) throw new TypeError("no more responses");
    return res;
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const auth = {
  user: { id: "u1", email: "a@b.c", name: "A", color: "#000", isAdmin: false, locale: "de" },
  csrf: "tok-123",
};

const headers = (c: Call) => c.init.headers as Record<string, string>;

afterEach(() => vi.unstubAllGlobals());

describe("createApiClient", () => {
  it("uses a Bearer token and omits credentials and CSRF on an absolute base", async () => {
    const calls = fakeFetch(json(auth), new Response(null, { status: 204 }));
    const base = "https://quire.example/api/v1";
    const api = createApiClient(base, { token: "qt_desktop" });
    await api.me();
    await api.deleteProject("p 1");
    expect(api.base).toBe(base);
    expect(calls.map(call => call.url)).toEqual([base + "/auth/me", base + "/projects/p%201"]);
    for (const call of calls) {
      expect(headers(call).Authorization).toBe("Bearer qt_desktop");
      expect(headers(call)[CSRF_HEADER]).toBeUndefined();
      expect(call.init.credentials).toBe("omit");
    }
  });

  it("sends the CSRF token from login on non-GET requests only", async () => {
    const calls = fakeFetch(json(auth), json([]), new Response(null, { status: 204 }));
    const api = createApiClient();
    await api.login({ email: "a@b.c", password: "x" });
    await api.listProjects();
    await api.deleteProject("p 1");

    expect(calls[0].url).toBe("/api/v1/auth/login");
    expect(calls[0].init.method).toBe("POST");
    expect(headers(calls[0])[CSRF_HEADER]).toBeUndefined();
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ email: "a@b.c", password: "x" });
    expect(calls[0].init.credentials).toBe("same-origin");

    expect(headers(calls[1])[CSRF_HEADER]).toBeUndefined();
    expect(calls[2].url).toBe("/api/v1/projects/p%201");
    expect(headers(calls[2])[CSRF_HEADER]).toBe("tok-123");
  });

  it("takes the token from me() and forgets it after logout", async () => {
    const calls = fakeFetch(json(auth), new Response(null, { status: 204 }), json({ id: "p" }));
    const api = createApiClient("/base");
    await api.me();
    await api.logout();
    await api.createProject("X");
    expect(calls[0].url).toBe("/base/auth/me");
    expect(headers(calls[1])[CSRF_HEADER]).toBe("tok-123");
    expect(headers(calls[2])[CSRF_HEADER]).toBeUndefined();
  });

  it("maps the error body to ApiError", async () => {
    fakeFetch(json({ error: { code: "bad_credentials", message: "wrong" } }, 401));
    const api = createApiClient();
    const hook = vi.fn();
    api.onUnauthenticated = hook;
    const err = await api.login({ email: "a", password: "b" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "bad_credentials", status: 401, message: "wrong" });
    expect(hook).not.toHaveBeenCalled();
  });

  it("falls back to the status when the body is not JSON", async () => {
    fakeFetch(new Response("<html>bad gateway</html>", { status: 413 }), new Response("", { status: 502 }));
    const api = createApiClient();
    await expect(api.listProjects()).rejects.toMatchObject({ code: "too_large", status: 413 });
    await expect(api.listProjects()).rejects.toMatchObject({ code: "internal", status: 502 });
  });

  it("turns network failures into ApiError with status 0", async () => {
    fakeFetch();
    await expect(createApiClient().listProjects()).rejects.toMatchObject({ code: "internal", status: 0 });
  });

  it("calls onUnauthenticated on 401 unauthenticated and still throws", async () => {
    fakeFetch(json({ error: { code: "unauthenticated", message: "no session" } }, 401));
    const api = createApiClient();
    const hook = vi.fn();
    api.onUnauthenticated = hook;
    await expect(api.listProjects()).rejects.toMatchObject({ code: "unauthenticated" });
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("builds the routes of members, invites and admin", async () => {
    const calls = fakeFetch(json({}), json({}), json({}), json({}), json([]));
    const api = createApiClient();
    await api.setRole("p", "u", "owner");
    await api.createInvite("p", { role: "read", expiresInDays: 7, maxUses: null });
    await api.acceptInvite("t/1");
    await api.adminUpdateUser("u", { disabled: true });
    await api.adminAccountInvites();
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "PUT /api/v1/projects/p/members/u",
      "POST /api/v1/projects/p/invites",
      "POST /api/v1/invites/t%2F1/accept",
      "PATCH /api/v1/admin/users/u",
      "GET /api/v1/admin/account-invites",
    ]);
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ role: "owner" });
  });

  it("uploads a ZIP as multipart with the CSRF header", async () => {
    const calls = fakeFetch(json(auth), json({ id: "p" }));
    const api = createApiClient();
    await api.me();
    await api.importZip("Thesis", new Blob(["PK"]));
    const body = calls[1].init.body as FormData;
    expect(calls[1].url).toBe("/api/v1/projects/import");
    expect(body.get("name")).toBe("Thesis");
    expect(body.get("file")).toBeInstanceOf(Blob);
    expect(headers(calls[1])["Content-Type"]).toBeUndefined();
    expect(headers(calls[1])[CSRF_HEADER]).toBe("tok-123");
    expect(api.zipUrl("a b")).toBe("/api/v1/projects/a%20b/zip");
  });
});
