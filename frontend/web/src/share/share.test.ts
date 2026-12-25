import { afterEach, describe, expect, it } from "vitest";
import { createMockApi, MOCK_ADMIN_ID, MOCK_USER_ID } from "../api/mock";
import type { Member } from "../api/types";
import { canEditMember, canManage, openShareDialog } from "./index";

const tick = () => new Promise((r) => setTimeout(r, 0));

async function open(userId: string, projectId: string) {
  const api = createMockApi({ signedInAs: userId });
  const { user } = await api.me();
  const closed = openShareDialog(api, projectId, user);
  await tick();
  const dialog = document.querySelector<HTMLDialogElement>("dialog.w-share")!;
  return { api, user, dialog, closed };
}

const member = (id: string, role: Member["role"]): Member => ({ user: { id, name: id, email: "", color: "" }, role });

afterEach(() => {
  for (const d of document.querySelectorAll("dialog")) d.remove();
});

describe("role rules", () => {
  it("only the owner manages, and never the owner row or itself", () => {
    const me = { id: "me" };
    expect(canManage({ role: "owner" })).toBe(true);
    expect(canManage({ role: "edit" })).toBe(false);
    expect(canEditMember({ role: "owner" }, member("x", "edit"), me)).toBe(true);
    expect(canEditMember({ role: "owner" }, member("me", "owner"), me)).toBe(false);
    expect(canEditMember({ role: "edit" }, member("x", "read"), me)).toBe(false);
  });
});

describe("openShareDialog", () => {
  it("owner sees role selects, add form and invites", async () => {
    const { dialog } = await open(MOCK_ADMIN_ID, "p-thesis");
    const rows = dialog.querySelectorAll<HTMLElement>(".w-member");
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector("select")).toBeNull();
    expect(rows[1].querySelector("select")?.value).toBe("edit");
    expect(dialog.querySelector(".w-inline-form")).not.toBeNull();
    expect(dialog.querySelectorAll(".w-invite")).toHaveLength(1);
    expect(dialog.querySelector(".w-invite-form")).not.toBeNull();
  });

  it("non-owners see members read-only", async () => {
    const { dialog } = await open(MOCK_USER_ID, "p-thesis");
    expect(dialog.querySelectorAll(".w-member")).toHaveLength(2);
    expect(dialog.querySelector("select")).toBeNull();
    expect(dialog.querySelector("form")).toBeNull();
    expect(dialog.querySelector(".w-member-remove")).toBeNull();
    expect(dialog.querySelector(".w-share-hint")).not.toBeNull();
  });

  it("changes a role and shows an error for unknown emails", async () => {
    const { api, dialog } = await open(MOCK_ADMIN_ID, "p-thesis");
    const sel = dialog.querySelector<HTMLSelectElement>(`[data-user-id="${MOCK_USER_ID}"] select`)!;
    sel.value = "read";
    sel.dispatchEvent(new Event("change"));
    await tick();
    expect((await api.getProject("p-thesis")).members[1].role).toBe("read");

    const form = dialog.querySelector<HTMLFormElement>(".w-inline-form")!;
    form.querySelector("input")!.value = "nobody@example.org";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await tick();
    const err = dialog.querySelector(".w-inline-form .w-field-error:not([hidden])");
    expect(err?.textContent).toMatch(/kein Konto|no account/i);
  });

  it("transfers ownership only after confirming, then turns read-only", async () => {
    const { api, dialog } = await open(MOCK_ADMIN_ID, "p-thesis");
    const sel = dialog.querySelector<HTMLSelectElement>(`[data-user-id="${MOCK_USER_ID}"] select`)!;

    sel.value = "owner";
    sel.dispatchEvent(new Event("change"));
    await tick();
    let confirm = document.querySelector<HTMLDialogElement>("dialog.w-confirm")!;
    confirm.querySelector<HTMLButtonElement>(".w-actions button:not(.w-btn-danger)")!.click();
    await tick();
    expect(sel.value).toBe("edit");
    expect((await api.getProject("p-thesis")).role).toBe("owner");

    sel.value = "owner";
    sel.dispatchEvent(new Event("change"));
    await tick();
    confirm = document.querySelector<HTMLDialogElement>("dialog.w-confirm")!;
    confirm.querySelector<HTMLButtonElement>(".w-btn-danger")!.click();
    await tick();
    await tick();
    expect((await api.getProject("p-thesis")).role).toBe("edit");
    expect(dialog.querySelector("select")).toBeNull();
  });

  it("creates an invite link and offers to copy it", async () => {
    const { dialog } = await open(MOCK_ADMIN_ID, "p-cv");
    expect(dialog.querySelectorAll(".w-invite")).toHaveLength(0);
    const form = dialog.querySelector<HTMLFormElement>(".w-invite-form")!;
    form.querySelector<HTMLInputElement>('input[type="number"]')!.value = "3";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await tick();
    await tick();
    expect(dialog.querySelectorAll(".w-invite")).toHaveLength(1);
    expect(dialog.querySelector<HTMLInputElement>(".w-copy-input")?.value).toMatch(/\/invite\/tok/);
    expect(dialog.querySelector(".w-invite")?.textContent).toMatch(/0 \/ 3/);
  });
});
