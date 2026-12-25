// Account: profile (name, colour, language), password, personal access tokens.

import { getLocale, setLocale, type Locale } from "@quire/ui/i18n";
import type { AccessToken, TokenValidity } from "../api/types";
import type { PageContext } from "../context";
import { busy, button, confirmDialog, copyRow, field, h, input, messageLine, relativeTime, select } from "../dom";
import { t } from "../i18n";

const COLORS = ["#2563eb", "#0d9488", "#15803d", "#b45309", "#dc2626", "#db2777", "#7c3aed", "#475569"];
const MIN_PASSWORD = 10;

export function renderAccount(ctx: PageContext): HTMLElement {
  const { api } = ctx;
  const me = ctx.me!;

  // ---- profile
  const name = field(t("name"), input("text", me.name, { autocomplete: "name" }));
  let color = me.color;
  const swatches = h("div", "w-swatches");
  swatches.setAttribute("role", "radiogroup");
  swatches.setAttribute("aria-label", t("color"));
  for (const c of COLORS) {
    const b = button("", "w-swatch");
    b.style.backgroundColor = c;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-label", c);
    b.setAttribute("aria-checked", String(c.toLowerCase() === color.toLowerCase()));
    b.addEventListener("click", () => {
      color = c;
      for (const s of swatches.children) s.setAttribute("aria-checked", String(s === b));
    });
    swatches.append(b);
  }
  const colorField = h("div", "w-field", h("span", "w-label", t("color")), swatches);
  const language = field(t("language"), select([["de", "Deutsch"], ["en", "English"]], me.locale));
  const profileMsg = messageLine("w-form-ok");
  const profileErr = messageLine();
  const profileSave = button(t("save"), "w-btn-primary", "submit");
  const profileForm = h("form", "w-form w-form-narrow", name.el, colorField, language.el, profileErr.el, profileMsg.el, h("div", "w-actions w-actions-start", profileSave));
  profileForm.noValidate = true;
  profileForm.addEventListener("submit", (e) => {
    e.preventDefault();
    profileMsg.set(null);
    const value = name.input.value.trim();
    name.setError(value ? null : t("fieldRequired"));
    if (!value) return;
    const locale = language.input.value as Locale;
    void busy(profileSave, profileErr.set, async () => {
      const user = await api.updateMe({ name: value, color, locale });
      ctx.setMe(user);
      setLocale(locale);
      profileMsg.set(t("saved"));
    });
  });

  // ---- password
  const current = field(t("currentPassword"), input("password", "", { autocomplete: "current-password" }));
  const next = field(t("newPassword"), input("password", "", { autocomplete: "new-password" }), t("passwordTooShort"));
  const repeat = field(t("passwordRepeat"), input("password", "", { autocomplete: "new-password" }));
  const pwMsg = messageLine("w-form-ok");
  const pwErr = messageLine();
  const pwSave = button(t("changePassword"), "w-btn-primary", "submit");
  const pwForm = h("form", "w-form w-form-narrow", current.el, next.el, repeat.el, pwErr.el, pwMsg.el, h("div", "w-actions w-actions-start", pwSave));
  pwForm.noValidate = true;
  pwForm.addEventListener("submit", (e) => {
    e.preventDefault();
    pwMsg.set(null);
    current.setError(current.input.value ? null : t("fieldRequired"));
    next.setError(next.input.value.length >= MIN_PASSWORD ? null : t("passwordTooShort"));
    repeat.setError(repeat.input.value === next.input.value ? null : t("passwordMismatch"));
    const bad = pwForm.querySelector<HTMLInputElement>("[aria-invalid=true]");
    if (bad) {
      bad.focus();
      return;
    }
    void busy(pwSave, pwErr.set, async () => {
      await api.changePassword({ current: current.input.value, new: next.input.value });
      pwForm.reset();
      pwMsg.set(t("passwordChanged"));
      created.replaceChildren();
      await busy(null, tokensErr.set, loadTokens);
    });
  });

  // ---- tokens
  const tokensErr = messageLine();
  const tokenList = h("div", undefined, h("p", "w-muted", t("loading")));
  const created = h("div", "w-token-created");
  const tokenName = field(t("tokenName"), input("text", "", { autocomplete: "off" }));
  const validity = field(t("tokenValidity"), select(
    [30, 90, 365].map((days) => [String(days), t("tokenDays", { days: String(days) })]),
    "90",
  ));
  validity.input.options[1].defaultSelected = true;
  const tokenCreate = button(t("create"), "w-btn-primary", "submit");
  const tokenForm = h("form", "w-inline-form", tokenName.el, validity.el, h("div", "w-field w-field-btn", tokenCreate));
  tokenForm.noValidate = true;

  const renderTokens = (tokens: AccessToken[]) => {
    if (tokens.length === 0) {
      tokenList.replaceChildren(h("p", "w-muted", t("noTokens")));
      return;
    }
    const list = h("ul", "w-invite-list");
    const date = new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium", timeStyle: "short" });
    for (const tok of tokens) {
      const del = button(t("delete"), "w-btn-quiet w-danger-text");
      del.setAttribute("aria-label", `${t("delete")}: ${tok.name}`);
      del.addEventListener("click", async () => {
        if (!(await confirmDialog(t("delete"), t("deleteTokenConfirm", { name: tok.name }), t("delete")))) return;
        await busy(null, tokensErr.set, async () => {
          await api.deleteToken(tok.id);
          await loadTokens();
        });
      });
      const meta = [
        t("createdAt", { when: relativeTime(tok.createdAt) }),
        t("tokenExpiresAt", { when: date.format(tok.expiresAt) }),
        t("lastUsed", { when: tok.lastUsed === null ? t("never") : relativeTime(tok.lastUsed) }),
      ].join(" · ");
      list.append(h("li", "w-invite", h("span", "w-invite-main", h("span", undefined, tok.name), h("span", "w-muted", meta)), del));
    }
    tokenList.replaceChildren(list);
  };
  const loadTokens = async () => renderTokens(await api.listTokens());

  tokenForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const value = tokenName.input.value.trim();
    tokenName.setError(value ? null : t("fieldRequired"));
    if (!value) {
      tokenName.input.focus();
      return;
    }
    void busy(tokenCreate, tokenName.setError, async () => {
      const tok = await api.createToken(value, Number(validity.input.value) as TokenValidity);
      created.replaceChildren(h("p", "w-muted", t("tokenCreated")), copyRow(tok.token));
      tokenForm.reset();
      await loadTokens();
    });
  });
  void busy(null, tokensErr.set, loadTokens);

  return h(
    "main",
    "w-page",
    h("h1", "w-page-title", t("accountTitle")),
    h(
      "div",
      "w-columns",
      h("section", "w-panel", h("h2", undefined, t("profile")), profileForm),
      h("section", "w-panel", h("h2", undefined, t("changePassword")), pwForm),
    ),
    h(
      "section",
      "w-panel",
      h("h2", undefined, t("tokens")),
      h("p", "w-muted", t("tokensHint")),
      tokensErr.el,
      tokenList,
      created,
      tokenForm,
    ),
  );
}
