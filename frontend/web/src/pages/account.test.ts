import { getLocale } from "@quire/ui/i18n";
import { expect, it, vi } from "vitest";
import { createMockApi } from "../api/mock";
import { t } from "../i18n";
import { renderAccount } from "./account";

it("offers the supported token lifetimes, submits the chosen one and renders token metadata", async () => {
  const api = createMockApi();
  const { user } = await api.me();
  const create = vi.spyOn(api, "createToken");
  const page = renderAccount({ api, me: user, path: "/account", go() {}, setMe() {} });
  const form = page.querySelector<HTMLFormElement>("form.w-inline-form")!;
  const name = form.querySelector("input")!;
  const validity = form.querySelector("select")!;
  expect(Array.from(validity.options, option => option.value)).toEqual(["30", "90", "365"]);
  expect(validity.value).toBe("90");
  await vi.waitFor(() => expect(page.textContent).toContain("Laptop (Desktop-App)"));
  name.value = " Desktop ";
  validity.value = "365";
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(create).toHaveBeenCalledExactlyOnceWith("Desktop", 365));
  const created = await create.mock.results[0].value;
  const formatted = new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium", timeStyle: "short" })
    .format(created.expiresAt);
  await vi.waitFor(() => expect(page.textContent).toContain(t("tokenExpiresAt", { when: formatted })));
  expect(page.textContent).toContain(t("lastUsed", { when: t("never") }));
  expect(page.querySelector<HTMLInputElement>(".w-token-created input")?.value).toBe(created.token);
  expect(validity.value).toBe("90");
});
