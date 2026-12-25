import { describe, expect, it } from "vitest";
import { createMockApi, MOCK_ADMIN_ID, MOCK_USER_ID } from "../api/mock";
import type { PageContext } from "../context";
import { renderDashboard, visibleProjects } from "./index";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("visibleProjects", () => {
  it("filters own and shared projects", async () => {
    const list = await createMockApi().listProjects();
    const names = (f: "all" | "owned" | "shared") => visibleProjects(list, f, "", MOCK_ADMIN_ID).map((p) => p.id);
    expect(names("all")).toEqual(["p-thesis", "p-paper", "p-cv"]);
    expect(names("owned")).toEqual(["p-thesis", "p-cv"]);
    expect(names("shared")).toEqual(["p-paper"]);
  });

  it("searches name and owner case-insensitively", async () => {
    const list = await createMockApi().listProjects();
    expect(visibleProjects(list, "all", "  MASTER ", MOCK_ADMIN_ID).map((p) => p.id)).toEqual(["p-thesis"]);
    expect(visibleProjects(list, "all", "lindqvist", MOCK_ADMIN_ID).map((p) => p.id)).toEqual(["p-paper"]);
    expect(visibleProjects(list, "owned", "lindqvist", MOCK_ADMIN_ID)).toEqual([]);
  });

  it("sorts by last change, newest first, without touching the input", async () => {
    const list = await createMockApi().listProjects();
    const shuffled = [list[2], list[0], list[1]];
    shuffled[0] = { ...shuffled[0], updatedAt: Date.now() + 1000 };
    expect(visibleProjects(shuffled, "all", "", MOCK_ADMIN_ID).map((p) => p.id)).toEqual(["p-cv", "p-thesis", "p-paper"]);
    expect(shuffled.map((p) => p.id)).toEqual(["p-cv", "p-thesis", "p-paper"]);
  });
});

function ctxFor(userId: string) {
  const api = createMockApi({ signedInAs: userId });
  return api.me().then(
    ({ user }): PageContext => ({ api, me: user, path: "/projects", go: () => undefined, setMe: () => undefined }),
  );
}

describe("renderDashboard", () => {
  it("shows owner actions only on own projects", async () => {
    const page = renderDashboard(await ctxFor(MOCK_ADMIN_ID));
    document.body.replaceChildren(page);
    await tick();
    const actions = (id: string) =>
      [...page.querySelectorAll(`tr[data-project-id="${id}"] [data-action]`)].map((b) => (b as HTMLElement).dataset.action);
    expect(actions("p-thesis")).toEqual(["open", "rename", "share", "delete"]);
    expect(actions("p-paper")).toEqual(["open", "leave"]);
    expect(page.querySelectorAll('tr[data-project-id] a[download]')).toHaveLength(3);
  });

  it("filters by button and search field", async () => {
    const page = renderDashboard(await ctxFor(MOCK_USER_ID));
    document.body.replaceChildren(page);
    await tick();
    const rows = () => [...page.querySelectorAll<HTMLElement>("tr[data-project-id]")].map((r) => r.dataset.projectId);
    expect(rows()).toEqual(["p-thesis", "p-paper"]);
    page.querySelector<HTMLButtonElement>('[data-filter="owned"]')!.click();
    expect(rows()).toEqual(["p-paper"]);
    page.querySelector<HTMLButtonElement>('[data-filter="all"]')!.click();
    const search = page.querySelector<HTMLInputElement>(".w-search")!;
    search.value = "master";
    search.dispatchEvent(new Event("input"));
    expect(rows()).toEqual(["p-thesis"]);
    search.value = "zzz";
    search.dispatchEvent(new Event("input"));
    expect(page.querySelector(".w-empty-small")).not.toBeNull();
  });

  it("shows the empty state with a create button", async () => {
    const ctx = await ctxFor(MOCK_ADMIN_ID);
    for (const p of await ctx.api.listProjects()) {
      if (p.role === "owner") await ctx.api.deleteProject(p.id);
      else await ctx.api.removeMember(p.id, MOCK_ADMIN_ID);
    }
    const page = renderDashboard(ctx);
    await tick();
    expect(page.querySelector(".w-empty button")).not.toBeNull();
  });
});
