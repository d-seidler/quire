// Project page `/project/:id`: the shared workspace (@quire/ui/workspace) over a server project,
// full window (the app's top bar is not shown on this route). Query `?thread=<id>&path=<file>`
// focuses a review thread after loading (links from notifications of other projects).

import type { Notification } from "@quire/ui/notify";
import type { MenuItem } from "@quire/ui/shell";
import type { WorkspaceHandle } from "@quire/ui/workspace";
import type { Project } from "../api/types";
import { openWebProject, type WebProject } from "../backend";
import { iconLabel } from "@quire/ui/icons";
import type { PageContext } from "../context";
import { button, h } from "../dom";
import { errorMessage, t } from "../i18n";
import { openShareDialog } from "../share";
import { setFlash } from "./flash";
import { accountMenu } from "../topbar";
import { projectWorkspaceOptions, serverProjectInfo } from "./project-workspace";

/** A page element that must be cleaned up when the route is left. */
export type PageElement = HTMLElement & { destroy?(): void };

export interface ProjectPageOptions {
  /** Opens the project (default: `openWebProject`, in mode "mock" the in-memory fake). */
  open?: (ctx: PageContext, id: string) => Promise<WebProject>;
}

/** Where a notification of another project (or without a thread) leads. */
export function notificationPath(n: Notification): string {
  const base = `/project/${encodeURIComponent(n.projectId)}`;
  if (n.kind === "shared") return base;
  const q = new URLSearchParams({ thread: n.threadId, path: n.path });
  return `${base}?${q}`;
}

function defaultOpen(ctx: PageContext, id: string): Promise<WebProject> {
  if (import.meta.env.MODE === "mock") {
    return import("./project-mock").then((m) => m.openMockProject(ctx.api, id, ctx.me!));
  }
  return openWebProject(ctx.api, id, ctx.me!);
}

export function renderProject(ctx: PageContext, id: string, options: ProjectPageOptions = {}): PageElement {
  const page: PageElement = h("main", "w-project");
  page.append(h("p", "w-project-loading w-muted", t("loading")));
  const offs: (() => void)[] = [];
  let ws: WorkspaceHandle | null = null;
  let project: WebProject | null = null;
  let left = false;

  page.destroy = () => {
    if (left) return;
    left = true;
    for (const off of offs.splice(0)) off();
    ws?.destroy();
    project?.destroy();
  };

  const showError = (err: unknown) => {
    const back = h("a", "w-back", t("back"));
    back.href = "/projects";
    page.replaceChildren(
      h(
        "div",
        "w-project-error",
        h("h1", "w-page-title", t("projectOpenFailed")),
        h("p", "w-form-error", errorMessage(err)),
        back,
      ),
    );
  };

  const open = options.open ?? defaultOpen;
  void open(ctx, id).then(
    (wp) => {
      if (left) return wp.destroy();
      project = wp;
      void mount(wp).catch((err) => ws?.reportError(err));
    },
    (err) => {
      if (!left) showError(err);
    },
  );

  async function mount(wp: WebProject) {
    // Loaded with the first project: editor and PDF viewer stay out of the dashboard's bundle.
    const { mountWorkspace } = await import("@quire/ui/workspace");
    if (left) return;
    const share = button("", "share-btn w-project-share");
    const shareLabel = iconLabel(share, "share");
    shareLabel.textContent = t("share");
    share.addEventListener("click", () => void openShareDialog(ctx.api, id, ctx.me!));
    const offline = h("span", "w-project-offline", t("reconnecting"));
    offline.hidden = true;
    offline.setAttribute("role", "status");

    // The app's top bar is hidden on this page: the account menu sits in the editor's top bar.
    let account = accountMenu(ctx, { compact: true });
    const host = h("div", "w-project-workspace");
    page.replaceChildren(host);
    const menu = (defaults: MenuItem[]): MenuItem[] => [
      { id: "projects", section: "file", label: t("toProjects"), run: () => ctx.go("/projects") },
      // The app's top bar (with the account menu) is hidden on this page.
      { id: "account", section: "file", label: t("menuAccount"), run: () => ctx.go("/account") },
      {
        id: "zip",
        section: "file",
        label: t("downloadZip"),
        run: () => {
          const a = h("a");
          a.href = ctx.api.zipUrl(id);
          a.download = "";
          a.click();
        },
      },
      ...defaults.map((item) =>
        item.id === "lang-de" || item.id === "lang-en"
          ? {
              ...item,
              run: () => {
                item.run();
                void ctx.api.updateMe({ locale: item.id === "lang-de" ? "de" : "en" }).catch(() => undefined);
              },
            }
          : item,
      ),
    ];
    const workspace = mountWorkspace(host, {
      ...projectWorkspaceOptions(wp, id, (n) => ctx.go(notificationPath(n))),
      menu,
      home: { label: () => t("toProjects"), run: () => ctx.go("/projects") },
      topBar: [offline, share, account],
      onRelabel() {
        shareLabel.textContent = t("share");
        offline.textContent = t("reconnecting");
        const fresh = accountMenu(ctx, { compact: true });
        account.replaceWith(fresh);
        account = fresh;
      },
    });
    ws = workspace;

    const showProject = (p: Project) => {
      workspace.setProjectName(p.name);
      document.title = `${p.name} – Quire`;
      workspace.refreshRole();
    };
    offs.push(
      wp.onProjectChange(showProject),
      wp.onRemoved(() => {
        setFlash(t("projectRemoved", { name: wp.project().name }));
        ctx.go("/projects");
      }),
      wp.onConnection((online) => {
        offline.hidden = online;
      }),
      wp.onMembersChange(() => workspace.margin?.refresh()),
    );

    const p = wp.project();
    const info = await serverProjectInfo(wp);
    if (left) return;
    await workspace.attach(info, { name: p.name, title: `${p.name} – Quire`, tooltip: p.name, compile: true });
    const query = new URL(ctx.path, "http://x").searchParams;
    const thread = query.get("thread");
    const path = query.get("path");
    if (thread && path && !left) await workspace.focusThread(path, thread);
  }

  return page;
}
