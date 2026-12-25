import { afterEach, expect, it, vi } from "vitest";
import { t } from "./i18n";
import { authenticateServer, connectDialog, SERVER_KEY, signInServer, watchServerFetch } from "./server-dialogs";

afterEach(() => vi.unstubAllGlobals());

it("rejects malformed or insecure server URLs before contacting the server", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  for (const url of ["garbage", "ftp://quire.example", "https://user:pass@quire.example", "https://quire.example/?query"]) {
    await expect(authenticateServer(url, "qt_desktop")).rejects.toThrow(t("badServerUrl"));
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("checks /auth/me and reports a rejected token as a localized error", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  await expect(authenticateServer(" http://127.0.0.1:39500/ ", " qt_invalid ")).rejects.toThrow(t("serverUnauthorized"));
  expect(fetch).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:39500/api/v1/auth/me", expect.objectContaining({
    headers: expect.objectContaining({ Authorization: "Bearer qt_invalid" }),
  }));
});

it("accepts plain HTTP intranet servers", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  await expect(authenticateServer("http://macmini.intranet:39500", "qt_x")).rejects.toThrow(t("serverUnauthorized"));
  expect(fetch).toHaveBeenCalledWith("http://macmini.intranet:39500/api/v1/auth/me", expect.anything());
});

it("keeps the dialog open and displays validation and authorization errors", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  const result = connectDialog(null);
  const dialog = document.querySelector<HTMLDialogElement>("dialog.quire-server-dialog")!;
  try {
    const form = dialog.querySelector("form")!;
    const url = form.querySelector<HTMLInputElement>('input[name="url"]')!;
    const token = form.querySelector<HTMLInputElement>('input[name="token"]')!;
    const alert = form.querySelector('[role="alert"]')!;
    const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
    url.value = "bad";
    token.value = "qt_invalid";
    submit();
    await vi.waitFor(() => expect(alert.textContent).toBe(t("badServerUrl")));
    expect(fetch).not.toHaveBeenCalled();
    url.value = "https://quire.example";
    submit();
    await vi.waitFor(() => expect(alert.textContent).toBe(t("serverUnauthorized")));
    expect(dialog.open).toBe(true);
  } finally {
    dialog.querySelector<HTMLButtonElement>(":scope > button")!.click();
  }
  await expect(result).resolves.toBeNull();
});

it("clears a stored token on a later 401 and reopens sign-in with a localized message", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const credentials = { url: "https://quire.example", token: "qt_saved" };
  localStorage.setItem(SERVER_KEY, JSON.stringify(credentials));
  const transport = vi.fn(async () => new Response(null, { status: 401 }));
  let reopened: ReturnType<typeof connectDialog> | undefined;
  const onExpired = vi.fn((expiredUrl: string) => {
    reopened = connectDialog(null, { expiredUrl });
  });
  const fetch = watchServerFetch(transport, onExpired);
  vi.stubGlobal("fetch", fetch);
  const opts = { headers: { Authorization: "Bearer qt_saved" } };
  await fetch("https://another.example/api/v1/events", opts);
  await fetch(`${credentials.url}/api/v1/events`, { headers: { Authorization: "Bearer qt_stale" } });
  expect(localStorage.getItem(SERVER_KEY)).not.toBeNull();
  await Promise.all([
    fetch(`${credentials.url}/api/v1/events`, opts),
    fetch(`${credentials.url}/api/v1/projects`, opts),
  ]);
  expect(localStorage.getItem(SERVER_KEY)).toBeNull();
  expect(onExpired).toHaveBeenCalledExactlyOnceWith(credentials.url);
  const dialog = document.querySelector<HTMLDialogElement>("dialog.quire-server-dialog")!;
  try {
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(t("serverTokenExpired"));
    const [url, token] = dialog.querySelectorAll("input");
    expect(url.value).toBe(credentials.url);
    expect(token.value).toBe("");
  } finally {
    dialog.querySelector<HTMLButtonElement>(":scope > button")!.click();
  }
  await expect(reopened).resolves.toBeNull();
});

it("signs in with email and password: the server creates the token, the password is not kept", async () => {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/auth/token-login")) {
      const body = JSON.parse(String(init?.body));
      if (body.password !== "right password") {
        return new Response(JSON.stringify({ error: { code: "bad_credentials", message: "" } }), { status: 401 });
      }
      expect(body.name).toMatch(/^Quire Desktop/);
      return Response.json({ token: "qt_new", id: "1", name: body.name, createdAt: 0, expiresAt: 1, lastUsed: null });
    }
    return Response.json({ user: { id: "u", email: "a@example.org", name: "A" }, csrf: "" });
  });
  vi.stubGlobal("fetch", fetch);
  await expect(signInServer("http://127.0.0.1:39500", "a@example.org", "wrong")).rejects.toThrow(t("serverBadCredentials"));
  await expect(signInServer("http://127.0.0.1:39500", "no-email", "x")).rejects.toThrow(t("badServerEmail"));
  const connection = await signInServer("http://127.0.0.1:39500", " a@example.org ", "right password");
  expect(connection.credentials).toEqual({ url: "http://127.0.0.1:39500", token: "qt_new", email: "a@example.org" });
  expect(fetch).toHaveBeenLastCalledWith("http://127.0.0.1:39500/api/v1/auth/me", expect.objectContaining({
    headers: expect.objectContaining({ Authorization: "Bearer qt_new" }),
  }));
});
