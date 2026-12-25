// Pages around signing in: login, register via account invite, accept a project invite.

import { ApiError } from "../api/client";
import type { PageContext } from "../context";
import { busy, button, field, formatDate, h, input, messageLine, type Field } from "../dom";
import { getLocale } from "@quire/ui/i18n";
import { errorMessage, roleLabel, t } from "../i18n";
import { safeNext } from "../router";

const MIN_PASSWORD = 10;

function card(title: string, ...children: HTMLElement[]): HTMLElement {
  const heading = h("h1", "w-card-title", title);
  return h("div", "w-center", h("div", "w-brand-big", t("appName")), h("div", "w-card", heading, ...children));
}

function required(...fields: Field<HTMLInputElement>[]): boolean {
  let first: HTMLInputElement | null = null;
  for (const f of fields) {
    const empty = !f.input.value.trim();
    f.setError(empty ? t("fieldRequired") : null);
    if (empty) first ??= f.input;
  }
  first?.focus();
  return first === null;
}

export function renderLogin(ctx: PageContext, next: string | null): HTMLElement {
  const email = field(t("email"), input("email", "", { autocomplete: "username", autofocus: "" }));
  const password = field(t("password"), input("password", "", { autocomplete: "current-password" }));
  const error = messageLine();
  const submit = button(t("loginSubmit"), "w-btn-primary w-btn-block", "submit");
  const form = h("form", "w-form", email.el, password.el, error.el, submit);
  form.noValidate = true;
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!required(email, password)) return;
    void busy(submit, error.set, async () => {
      const state = await ctx.api.login({ email: email.input.value.trim(), password: password.input.value });
      ctx.setMe(state.user);
      ctx.go(safeNext(next), { replace: true });
    }).then((ok) => {
      if (!ok) password.input.select();
    });
  });
  const intro = next && safeNext(next) !== "/projects" ? h("p", "w-muted", t("loginNext")) : null;
  const page = card(t("loginTitle"), ...(intro ? [intro] : []), form, h("p", "w-muted w-card-foot", t("loginHint")));
  queueMicrotask(() => email.input.focus());
  return page;
}

/** The name the admin gave for an account invite (`?name=` of the invite link), or "". */
export function inviteName(path: string): string {
  return new URL(path, "http://x").searchParams.get("name")?.trim() ?? "";
}

export function renderRegister(ctx: PageContext, token: string): HTMLElement {
  const body = h("div", "w-card-body", h("p", "w-muted", t("loading")));
  const page = card(t("registerTitle"), body);

  void ctx.api.accountInvite(token).then(
    (info) => {
      const email = field(
        t("email"),
        input("email", info.email ?? "", { autocomplete: "email" }),
        info.email ? t("registerEmailLocked") : undefined,
      );
      if (info.email) email.input.readOnly = true;
      const name = field(t("name"), input("text", inviteName(ctx.path), { autocomplete: "name" }));
      const password = field(t("password"), input("password", "", { autocomplete: "new-password", minlength: String(MIN_PASSWORD) }), t("passwordTooShort"));
      const repeat = field(t("passwordRepeat"), input("password", "", { autocomplete: "new-password" }));
      const error = messageLine();
      const submit = button(t("registerSubmit"), "w-btn-primary w-btn-block", "submit");
      const form = h("form", "w-form", email.el, name.el, password.el, repeat.el, error.el, submit);
      form.noValidate = true;
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        if (!required(email, name, password, repeat)) return;
        if (password.input.value.length < MIN_PASSWORD) {
          password.setError(t("passwordTooShort"));
          password.input.focus();
          return;
        }
        if (password.input.value !== repeat.input.value) {
          repeat.setError(t("passwordMismatch"));
          repeat.input.focus();
          return;
        }
        void busy(submit, error.set, async () => {
          const state = await ctx.api.register({
            inviteToken: token,
            email: email.input.value.trim(),
            name: name.input.value.trim(),
            password: password.input.value,
          });
          // New accounts keep the language they registered in (the server default is German).
          const locale = getLocale();
          const user = state.user.locale === locale ? state.user : await ctx.api.updateMe({ locale }).catch(() => state.user);
          ctx.setMe(user);
          ctx.go("/projects", { replace: true });
        });
      });
      body.replaceChildren(h("p", "w-muted", t("registerIntro", { date: formatDate(info.expiresAt) })), form);
      (info.email ? name : email).input.focus();
    },
    () => {
      const link = h("a", undefined, t("toLogin"));
      link.href = "/login";
      body.replaceChildren(h("p", "w-form-error", t("registerInvalid")), h("p", undefined, link));
    },
  );
  return page;
}

export function renderProjectInvite(ctx: PageContext, token: string): HTMLElement {
  const body = h("div", "w-card-body", h("p", "w-muted", t("loading")));
  const page = card(t("inviteTitle"), body);
  void ctx.api.inviteInfo(token).then(
    (info) => {
      const text = info.invitedBy
        ? t("inviteText", { inviter: info.invitedBy.name, project: info.projectName })
        : t("inviteTextAnon", { project: info.projectName });
      const error = messageLine();
      const join = button(t("inviteJoin"), "w-btn-primary w-btn-block");
      join.addEventListener("click", () => {
        void busy(join, error.set, async () => {
          const project = await ctx.api.acceptInvite(token);
          ctx.go(`/project/${encodeURIComponent(project.id)}`, { replace: true });
        });
      });
      body.replaceChildren(
        h("p", "w-invite-text", text),
        h("p", "w-muted", t("inviteRole", { role: roleLabel(info.role) })),
        error.el,
        join,
      );
      join.focus();
    },
    (err) => {
      const link = h("a", undefined, t("back"));
      link.href = "/projects";
      const gone = err instanceof ApiError && (err.code === "not_found" || err.code === "expired");
      body.replaceChildren(h("p", "w-form-error", gone ? t("inviteInvalid") : errorMessage(err)), h("p", undefined, link));
    },
  );
  return page;
}
