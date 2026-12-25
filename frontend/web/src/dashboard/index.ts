// Project dashboard (Overleaf-like): new project / ZIP upload and filters on the left,
// search and the project table on the right.

import type { ProjectSummary } from "../api/types";
import type { PageContext } from "../context";
import { busy, button, confirmDialog, field, formatSize, h, input, messageLine, openDialog, relativeTime } from "../dom";
import { errorMessage, roleLabel, t } from "../i18n";
import { openShareDialog } from "../share";

export type ProjectFilter = "all" | "owned" | "shared";

/** Filter, search (name and owner, case-insensitive) and sort by last change (newest first). */
export function visibleProjects(
  list: readonly ProjectSummary[],
  filter: ProjectFilter,
  query: string,
  meId: string,
): ProjectSummary[] {
  const q = query.trim().toLocaleLowerCase();
  return list
    .filter((p) => filter === "all" || (filter === "owned") === (p.owner.id === meId))
    .filter((p) => !q || p.name.toLocaleLowerCase().includes(q) || p.owner.name.toLocaleLowerCase().includes(q))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 16×16 stroke icons of the row actions. */
const ICONS = {
  open: "M6.5 3H3v10h10V9.5M9 3h4v4M13 3 7.5 8.5",
  rename: "M10.5 2.5l3 3L6 13H3v-3z",
  download: "M8 2.5v7.5M4.5 6.5 8 10l3.5-3.5M3 13.5h10",
  share: "M8.5 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0M1.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4M12.5 4.5v4M10.5 6.5h4",
  delete: "M2.5 4.5h11M6.5 4.5V2.5h3v2M4 4.5l.8 9h6.4l.8-9",
  leave: "M9 2.5H3v11h6M6.5 8h7.5M11.5 5.5 14 8l-2.5 2.5",
};

function svgIcon(name: keyof typeof ICONS): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "15");
  svg.setAttribute("height", "15");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

const FILTERS: [ProjectFilter, string][] = [
  ["all", "filterAll"],
  ["owned", "filterOwned"],
  ["shared", "filterShared"],
];

export function renderDashboard(ctx: PageContext): HTMLElement {
  const { api } = ctx;
  const me = ctx.me!;
  let projects: ProjectSummary[] | null = null;
  let filter: ProjectFilter = "all";
  let query = "";

  const error = messageLine();
  const newBtn = button(t("newProject"), "w-btn-primary w-btn-block w-new-project");
  const zipBtn = button(t("uploadZip"), "w-btn-block w-upload-zip");
  const filterNav = h("nav", "w-filters");
  filterNav.setAttribute("aria-label", t("filters"));
  const side = h("aside", "w-side", newBtn, zipBtn, filterNav);

  const search = input("search", "", { placeholder: t("search"), "aria-label": t("searchLabel") });
  search.classList.add("w-search");
  const count = h("span", "w-muted w-count");
  const tableWrap = h("div", "w-table-wrap");
  const main = h("main", "w-main", h("div", "w-toolbar", search, count), error.el, tableWrap);
  const page = h("div", "w-dashboard", side, main);

  const renderFilters = () => {
    filterNav.replaceChildren(
      ...FILTERS.map(([f, key]) => {
        const b = button(t(key), "w-filter");
        b.dataset.filter = f;
        b.setAttribute("aria-pressed", String(filter === f));
        b.addEventListener("click", () => {
          filter = f;
          renderFilters();
          renderTable();
        });
        return b;
      }),
    );
  };

  const load = async () => {
    try {
      projects = await api.listProjects();
      error.set(null);
    } catch (err) {
      error.set(errorMessage(err));
      projects = projects ?? [];
    }
    renderTable();
  };

  const renderTable = () => {
    if (!projects) {
      tableWrap.replaceChildren(h("p", "w-muted", t("loading")));
      return;
    }
    if (projects.length === 0) {
      const cta = button(t("emptyCreate"), "w-btn-primary");
      cta.addEventListener("click", newProjectDialog);
      tableWrap.replaceChildren(
        h("div", "w-empty", h("h2", undefined, t("emptyTitle")), h("p", "w-muted", t("emptyText")), cta),
      );
      count.textContent = "";
      return;
    }
    const rows = visibleProjects(projects, filter, query, me.id);
    count.textContent = t("projectCount", { count: rows.length });
    if (rows.length === 0) {
      tableWrap.replaceChildren(h("p", "w-muted w-empty-small", t("noMatches")));
      return;
    }
    const head = h(
      "tr",
      undefined,
      ...["colName", "colOwner", "colRole", "colUpdated"].map((k) => th(t(k))),
      th(t("colSize"), "w-num"),
      th(t("colActions"), "w-col-actions"),
    );
    const body = h("tbody", undefined, ...rows.map(projectRow));
    tableWrap.replaceChildren(h("table", "w-table w-projects", h("thead", undefined, head), body));
  };

  const th = (label: string, className?: string) => {
    const el = h("th", className, label);
    el.scope = "col";
    return el;
  };

  const projectRow = (p: ProjectSummary): HTMLTableRowElement => {
    const owner = p.owner.id === me.id;
    const link = h("a", "w-project-link", p.name);
    link.href = `/project/${encodeURIComponent(p.id)}`;
    const updated = h("td", "w-muted", relativeTime(p.updatedAt));
    updated.title = new Date(p.updatedAt).toLocaleString();
    // Fixed slots so the icons line up between owned and shared rows.
    const actions = h("div", "w-row-actions");
    const action = (label: string, icon: keyof typeof ICONS, onClick: () => void, danger = false) => {
      const b = button("", `w-icon-btn${danger ? " w-danger-text" : ""}`);
      b.append(svgIcon(icon));
      b.title = label;
      b.setAttribute("aria-label", `${label}: ${p.name}`);
      b.dataset.action = icon;
      b.addEventListener("click", onClick);
      actions.append(b);
    };
    const gap = () => actions.append(h("span", "w-icon-gap"));
    action(t("open"), "open", () => ctx.go(`/project/${encodeURIComponent(p.id)}`));
    if (owner) action(t("rename"), "rename", () => renameDialog(p));
    else gap();
    const zip = h("a", "w-icon-btn", svgIcon("download"));
    zip.href = api.zipUrl(p.id);
    zip.setAttribute("download", `${p.name}.zip`);
    zip.title = t("downloadZip");
    zip.setAttribute("aria-label", `${t("downloadZip")}: ${p.name}`);
    actions.append(zip);
    if (owner) {
      action(t("share"), "share", () => void openShareDialog(api, p.id, me).then(load));
      action(t("delete"), "delete", () => void removeProject(p), true);
    } else {
      gap();
      action(t("leave"), "leave", () => void leaveProject(p), true);
    }
    const row = h(
      "tr",
      undefined,
      h("td", "w-col-name", link),
      h("td", undefined, owner ? t("you") : p.owner.name),
      h("td", undefined, h("span", "w-role-badge", roleLabel(p.role))),
      updated,
      h("td", "w-muted w-num", formatSize(p.sizeBytes)),
      h("td", "w-col-actions", actions),
    );
    row.dataset.projectId = p.id;
    return row;
  };

  /** Dialog with one form; it closes when `submit` resolves true. */
  const formDialog = (title: string, fields: HTMLElement[], submitLabel: string, submit: (btn: HTMLButtonElement, showErr: (m: string | null) => void) => Promise<boolean>) => {
    const d = openDialog(title);
    const err = messageLine();
    const ok = button(submitLabel, "w-btn-primary", "submit");
    const cancel = button(t("cancel"));
    cancel.addEventListener("click", () => d.close());
    const form = h("form", "w-form", ...fields, err.el, h("div", "w-actions", cancel, ok));
    form.noValidate = true;
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (await submit(ok, err.set)) d.close();
    });
    d.body.append(form);
    form.querySelector<HTMLInputElement>("input")?.focus();
    return d;
  };

  const newProjectDialog = () => {
    const name = field(t("projectName"), input("text", "", { autocomplete: "off", required: "" }));
    formDialog(t("newProject"), [name.el], t("create"), async (btn, showErr) => {
      const value = name.input.value.trim();
      name.setError(value ? null : t("fieldRequired"));
      if (!value) return false;
      let id = "";
      const ok = await busy(btn, showErr, async () => {
        id = (await api.createProject(value)).id;
      });
      if (ok) ctx.go(`/project/${encodeURIComponent(id)}`);
      return ok;
    });
  };

  const zipDialog = () => {
    const file = field(t("zipFile"), input("file", "", { accept: ".zip,application/zip" }));
    const name = field(t("projectName"), input("text", "", { autocomplete: "off" }));
    file.input.addEventListener("change", () => {
      const f = file.input.files?.[0];
      if (f && !name.input.value) name.input.value = f.name.replace(/\.zip$/i, "");
    });
    formDialog(t("uploadZip"), [file.el, name.el], t("upload"), async (btn, showErr) => {
      const f = file.input.files?.[0];
      const value = name.input.value.trim();
      file.setError(f ? null : t("fieldRequired"));
      name.setError(value ? null : t("fieldRequired"));
      if (!f || !value) return false;
      const ok = await busy(btn, showErr, async () => {
        await api.importZip(value, f);
      });
      if (ok) await load();
      return ok;
    });
  };

  const renameDialog = (p: ProjectSummary) => {
    const name = field(t("projectName"), input("text", p.name, { autocomplete: "off" }));
    formDialog(t("renameTitle"), [name.el], t("save"), async (btn, showErr) => {
      const value = name.input.value.trim();
      name.setError(value ? null : t("fieldRequired"));
      if (!value) return false;
      const ok = await busy(btn, showErr, async () => {
        await api.updateProject(p.id, { name: value });
      });
      if (ok) await load();
      return ok;
    });
    const el = document.querySelector<HTMLInputElement>(".w-dialog input");
    el?.select();
  };

  const removeProject = async (p: ProjectSummary) => {
    if (!(await confirmDialog(t("delete"), t("deleteConfirm", { name: p.name }), t("delete")))) return;
    await busy(null, error.set, async () => {
      await api.deleteProject(p.id);
    });
    await load();
  };

  const leaveProject = async (p: ProjectSummary) => {
    if (!(await confirmDialog(t("leave"), t("leaveConfirm", { name: p.name }), t("leave")))) return;
    await busy(null, error.set, async () => {
      await api.removeMember(p.id, me.id);
    });
    await load();
  };

  newBtn.addEventListener("click", newProjectDialog);
  zipBtn.addEventListener("click", zipDialog);
  search.addEventListener("input", () => {
    query = search.value;
    renderTable();
  });

  renderFilters();
  renderTable();
  void load();
  return page;
}
