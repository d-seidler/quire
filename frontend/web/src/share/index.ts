// Share dialog of a project (dashboard now, editor page in wave 3): members with roles,
// adding existing accounts by email and invite links. Only the owner can change anything;
// everybody else sees the members read-only.

import type { ApiClient } from "../api/client";
import { ApiError } from "../api/client";
import type { Member, Project, ProjectInvite, Role, User } from "../api/types";
import { avatar, busy, button, confirmDialog, copyRow, copyText, field, h, input, messageLine, openDialog, relativeTime, select } from "../dom";
import { errorMessage, roleLabel, t } from "../i18n";

export const MEMBER_ROLES: readonly Exclude<Role, "owner">[] = ["read", "review", "edit"];
export const EXPIRY_DAYS = [1, 7, 14, 30] as const;

/** The owner manages everything; nobody else changes anything here. */
export function canManage(project: Pick<Project, "role">): boolean {
  return project.role === "owner";
}

/** Whether `me` may change the role of / remove `member`. */
export function canEditMember(project: Pick<Project, "role">, member: Member, me: Pick<User, "id">): boolean {
  return canManage(project) && member.role !== "owner" && member.user.id !== me.id;
}

/** Role options for a member row (owner: the three roles plus "transfer ownership"). */
export function roleOptions(): [Role, string][] {
  return [...MEMBER_ROLES.map((r): [Role, string] => [r, roleLabel(r)]), ["owner", t("transferTitle")]];
}

export async function openShareDialog(api: ApiClient, projectId: string, me: User): Promise<void> {
  const d = openDialog(t("loading"), "w-share");
  const title = d.dialog.querySelector(".w-dialog-title")!;
  const error = messageLine();
  const content = h("div", "w-share-content");
  d.body.append(error.el, content);

  /** Links of invites created in this dialog (the server returns them only once). */
  const freshLinks = new Map<string, string>();
  let project: Project;
  let invites: ProjectInvite[] = [];

  const run = (fn: () => Promise<void>) => busy(null, error.set, fn);

  const reload = async () => {
    project = await api.getProject(projectId);
    invites = canManage(project) ? await api.listInvites(projectId) : [];
    title.textContent = t("shareTitle", { name: project.name });
    render();
  };

  const render = () => {
    const parts: HTMLElement[] = [membersSection()];
    if (canManage(project)) parts.push(addMemberSection(), invitesSection());
    else parts.push(h("p", "w-muted w-share-hint", t("readOnlyHint")));
    content.replaceChildren(...parts);
  };

  const membersSection = (): HTMLElement => {
    const list = h("ul", "w-member-list");
    for (const m of project.members) {
      const who = h(
        "span",
        "w-member-who",
        h("span", "w-member-name", m.user.name + (m.user.id === me.id ? ` (${t("you")})` : "")),
        h("span", "w-muted w-member-email", m.user.email),
      );
      const row = h("li", "w-member", avatar(m.user.name, m.user.color), who);
      row.dataset.userId = m.user.id;
      if (canEditMember(project, m, me)) {
        const sel = select(roleOptions(), m.role);
        sel.classList.add("w-role-select");
        sel.setAttribute("aria-label", `${t("roleLabel")}: ${m.user.name}`);
        sel.addEventListener("change", () => void changeRole(m, sel.value as Role, sel));
        const remove = button(t("removeMember"), "w-btn-quiet w-member-remove");
        remove.setAttribute("aria-label", `${t("removeMember")}: ${m.user.name}`);
        remove.addEventListener("click", async () => {
          if (!(await confirmDialog(t("removeMember"), t("removeConfirm", { name: m.user.name }), t("removeMember")))) return;
          await run(async () => {
            await api.removeMember(projectId, m.user.id);
            await reload();
          });
        });
        row.append(sel, remove);
      } else {
        row.append(h("span", "w-role-badge", roleLabel(m.role)));
      }
      list.append(row);
    }
    return h("section", "w-share-section", h("h3", undefined, t("members")), list);
  };

  const changeRole = async (m: Member, role: Role, sel: HTMLSelectElement) => {
    if (role === "owner") {
      const ok = await confirmDialog(t("transferTitle"), t("transferConfirm", { name: m.user.name }), t("transferTitle"));
      if (!ok) {
        sel.value = m.role;
        return;
      }
    }
    const done = await run(async () => {
      await api.setRole(projectId, m.user.id, role);
      await reload();
    });
    if (!done) sel.value = m.role;
  };

  const addMemberSection = (): HTMLElement => {
    const email = field(t("email"), input("email", "", { autocomplete: "off", placeholder: "name@example.org" }));
    const role = field(t("roleLabel"), select(MEMBER_ROLES.map((r) => [r, roleLabel(r)]), "edit"));
    const submit = button(t("add"), "w-btn-primary", "submit");
    const form = h("form", "w-inline-form", email.el, role.el, h("div", "w-field w-field-btn", submit));
    form.noValidate = true;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const value = email.input.value.trim();
      email.setError(null);
      if (!value) {
        email.setError(t("fieldRequired"));
        email.input.focus();
        return;
      }
      void busy(submit, email.setError, async () => {
        try {
          await api.addMember(projectId, value, role.input.value as Role);
        } catch (err) {
          if (err instanceof ApiError && err.code === "not_found") throw new Error(t("err_noAccount"));
          if (err instanceof ApiError && err.code === "conflict") throw new Error(t("err_alreadyMember"));
          throw err;
        }
        await reload();
        content.querySelector<HTMLInputElement>(".w-inline-form input")?.focus();
      });
    });
    return h("section", "w-share-section", h("h3", undefined, t("addMember")), h("p", "w-muted", t("addMemberHint")), form);
  };

  const invitesSection = (): HTMLElement => {
    const section = h("section", "w-share-section", h("h3", undefined, t("invites")));
    if (invites.length === 0) section.append(h("p", "w-muted", t("noInvites")));
    const list = h("ul", "w-invite-list");
    for (const inv of invites) {
      const meta = [
        inv.maxUses !== null ? t("usesOf", { uses: inv.uses, max: inv.maxUses }) : t("uses", { uses: inv.uses }),
        t("expires", { when: relativeTime(inv.expiresAt) }),
      ].join(" · ");
      const row = h(
        "li",
        "w-invite",
        h("span", "w-role-badge", roleLabel(inv.role)),
        h("span", "w-invite-main", h("span", undefined, inv.email ?? t("anyone")), h("span", "w-muted", meta)),
      );
      row.dataset.inviteId = inv.id;
      const link = freshLinks.get(inv.id);
      if (link) {
        const copy = button(t("copyLink"), "w-btn-quiet");
        copy.addEventListener("click", () => void copyText(link, copy));
        row.append(copy);
      }
      const revoke = button(t("revoke"), "w-btn-quiet w-danger-text");
      revoke.addEventListener("click", () =>
        void run(async () => {
          await api.revokeInvite(projectId, inv.id);
          freshLinks.delete(inv.id);
          await reload();
        }),
      );
      row.append(revoke);
      list.append(row);
    }
    if (invites.length) section.append(list);
    section.append(h("h4", undefined, t("newInvite")), inviteForm());
    return section;
  };

  let lastLink: string | null = null;

  const inviteForm = (): HTMLElement => {
    const role = field(t("roleLabel"), select(MEMBER_ROLES.map((r) => [r, roleLabel(r)]), "edit"));
    const email = field(t("inviteEmail"), input("email", "", { autocomplete: "off" }), t("inviteEmailHint"));
    const expiry = field(
      t("expiry"),
      select(EXPIRY_DAYS.map((n) => [String(n), t("expiryDays", { count: n })]), "14"),
    );
    const maxUses = field(t("maxUses"), input("number", "", { min: "1", step: "1", inputmode: "numeric" }), t("maxUsesHint"));
    const submit = button(t("createLink"), "w-btn-primary", "submit");
    const form = h("form", "w-invite-form", role.el, email.el, expiry.el, maxUses.el, h("div", "w-field w-field-btn", submit));
    form.noValidate = true;
    const wrap = h("div", "w-subform", form);
    if (lastLink) wrap.append(h("p", "w-muted", t("newLink")), copyRow(lastLink, t("copyLink")));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const uses = maxUses.input.value.trim();
      maxUses.setError(null);
      if (uses && !(Number.isInteger(Number(uses)) && Number(uses) >= 1)) {
        maxUses.setError(t("err_invalid"));
        maxUses.input.focus();
        return;
      }
      void busy(submit, error.set, async () => {
        const inv = await api.createInvite(projectId, {
          role: role.input.value as Exclude<Role, "owner">,
          email: email.input.value.trim() || null,
          expiresInDays: Number(expiry.input.value),
          maxUses: uses ? Number(uses) : null,
        });
        if (inv.link) {
          freshLinks.set(inv.id, inv.link);
          lastLink = inv.link;
        }
        await reload();
      });
    });
    return wrap;
  };

  try {
    await reload();
    content.querySelector<HTMLElement>(".w-inline-form input")?.focus();
  } catch (err) {
    title.textContent = t("share");
    error.set(errorMessage(err));
  }
  return d.closed;
}
