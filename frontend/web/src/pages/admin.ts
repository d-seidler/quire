// Administration: users (admin / disabled toggles) and account invites.

import type { AccountInvite, AdminUser } from "../api/types";
import type { PageContext } from "../context";
import { busy, button, copyRow, field, formatDate, h, input, messageLine, relativeTime } from "../dom";
import { t } from "../i18n";

/** The invite link with the given name for the registration form (`?name=`; the server keeps no name). */
export function inviteLink(link: string | null | undefined, name: string): string | null {
  if (!link) return null;
  const value = name.trim();
  if (!value) return link;
  const url = new URL(link);
  url.searchParams.set("name", value);
  return url.toString();
}

export function renderAdmin(ctx: PageContext): HTMLElement {
  const { api } = ctx;
  const me = ctx.me!;
  const error = messageLine();
  const usersBox = h("div", "w-table-wrap", h("p", "w-muted", t("loading")));
  const invitesBox = h("div", undefined);
  let lastLink: string | null = null;

  const loadUsers = async () => {
    const users = await api.adminUsers();
    usersBox.replaceChildren(usersTable(users), h("p", "w-muted w-small", t("selfHint")));
  };

  const toggle = (u: AdminUser, key: "isAdmin" | "disabled", label: string): HTMLElement => {
    const box = input("checkbox");
    box.checked = u[key];
    box.disabled = u.id === me.id;
    box.setAttribute("aria-label", `${label}: ${u.name}`);
    box.addEventListener("change", () => {
      const value = box.checked;
      void busy(null, error.set, async () => {
        await api.adminUpdateUser(u.id, { [key]: value });
      }).then((ok) => {
        if (!ok) box.checked = !value;
      });
    });
    return box;
  };

  const usersTable = (users: AdminUser[]): HTMLElement => {
    const head = h(
      "tr",
      undefined,
      ...["colName", "colEmail", "colAdmin", "colDisabled", "colProjects", "colCreated"].map((k) => {
        const th = h("th", k === "colProjects" ? "w-num" : k === "colAdmin" || k === "colDisabled" ? "w-center-cell" : undefined, t(k));
        th.scope = "col";
        return th;
      }),
    );
    const rows = users.map((u) => {
      const row = h(
        "tr",
        u.disabled ? "w-row-disabled" : undefined,
        h("td", undefined, u.name + (u.id === me.id ? ` (${t("you")})` : "")),
        h("td", "w-muted", u.email),
        h("td", "w-center-cell", toggle(u, "isAdmin", t("colAdmin"))),
        h("td", "w-center-cell", toggle(u, "disabled", t("colDisabled"))),
        h("td", "w-num", String(u.projectCount)),
        h("td", "w-muted", formatDate(u.createdAt)),
      );
      row.dataset.userId = u.id;
      return row;
    });
    return h("table", "w-table w-users", h("thead", undefined, head), h("tbody", undefined, ...rows));
  };

  const loadInvites = async () => {
    const invites = await api.adminAccountInvites();
    invitesBox.replaceChildren(invitesList(invites), inviteForm());
  };

  const invitesList = (invites: AccountInvite[]): HTMLElement => {
    if (invites.length === 0) return h("p", "w-muted", t("noAccountInvites"));
    const list = h("ul", "w-invite-list");
    for (const inv of invites) {
      const revoke = button(t("revoke"), "w-btn-quiet w-danger-text");
      revoke.addEventListener("click", () => void busy(revoke, error.set, async () => {
        await api.adminRevokeAccountInvite(inv.id);
        await loadInvites();
      }));
      const meta = [t("createdAt", { when: relativeTime(inv.createdAt) }), t("expires", { when: relativeTime(inv.expiresAt) })].join(" · ");
      list.append(
        h(
          "li",
          "w-invite",
          h("span", "w-invite-main", h("span", undefined, inv.email ?? t("anyEmail")), h("span", "w-muted", meta)),
          inv.makeAdmin ? h("span", "w-role-badge", t("adminBadge")) : null,
          revoke,
        ),
      );
    }
    return list;
  };

  const inviteForm = (): HTMLElement => {
    const email = field(t("inviteEmail"), input("email", "", { autocomplete: "off" }), t("inviteEmailHint"));
    const name = field(t("inviteName"), input("text", "", { autocomplete: "off" }), t("inviteNameHint"));
    const admin = input("checkbox");
    admin.id = "w-make-admin";
    const adminLabel = h("label", "w-check", admin, t("makeAdmin"));
    const submit = button(t("create"), "w-btn-primary", "submit");
    const form = h("form", "w-inline-form", email.el, name.el, h("div", "w-field w-field-btn", adminLabel), h("div", "w-field w-field-btn", submit));
    form.noValidate = true;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      void busy(submit, email.setError, async () => {
        const inv = await api.adminCreateAccountInvite({ email: email.input.value.trim() || null, makeAdmin: admin.checked });
        lastLink = inviteLink(inv.link, name.input.value);
        await loadInvites();
      });
    });
    const wrap = h("div", "w-subform", h("h3", undefined, t("newAccountInvite")), form);
    if (lastLink) wrap.append(h("p", "w-muted", t("newLink")), copyRow(lastLink, t("copyLink")));
    return wrap;
  };

  void busy(null, error.set, () => Promise.all([loadUsers(), loadInvites()]).then(() => undefined));

  return h(
    "main",
    "w-page",
    h("h1", "w-page-title", t("adminTitle")),
    error.el,
    h("section", "w-panel", h("h2", undefined, t("users")), usersBox),
    h("section", "w-panel", h("h2", undefined, t("accountInvites")), invitesBox),
  );
}
