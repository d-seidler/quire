// Local profile and shared workspace presence.

import "./share.css";
import { bindLabel, relabelTree, translatedText } from "../workspace/relabel";
import { displayAiName } from "../collab/i18n";
import { t } from "./i18n";
import type { CollabUser, Invite, Role, ShareStatus } from "../collab/types";
import type { Bus } from "../bus";

/** Compatibility type used by the shared workspace and legacy adapter. */
export interface ShareApi {
  status(): Promise<ShareStatus>;
  createInvite(role: Exclude<Role, "owner">, label: string): Promise<Invite>;
  revokeInvite(token: string): Promise<void>;
  connect(link: string): Promise<ShareStatus>;
  disconnect(): Promise<void>;
  /** Own display name and colour (stored per installation). */
  setUser(name: string, color: string): Promise<CollabUser>;
}

export interface ShareDialogHandle {
  open(): Promise<void>;
  close(): void;
  relabel(): void;
  destroy(): void;
}

// Desktop creates the dialog separately using the workspace bus.
const dialogsByBus = new WeakMap<Bus, Set<ShareDialogHandle>>();

export function relabelShareDialogs(bus: Bus): void {
  for (const dialog of dialogsByBus.get(bus) ?? []) dialog.relabel();
}

const MAX_AVATARS = 6;

const COLORS: readonly { hex: string; label: string }[] = [
  { hex: "#2563eb", label: "blue" },
  { hex: "#0d9488", label: "teal" },
  { hex: "#15803d", label: "green" },
  { hex: "#b45309", label: "ochre" },
  { hex: "#dc2626", label: "red" },
  { hex: "#db2777", label: "pink" },
  { hex: "#7c3aed", label: "violet" },
  { hex: "#475569", label: "slate" },
];

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children);
  return el;
}

/** Local user name and colour settings. */
export function createShareDialog(api: { status(): Promise<Pick<ShareStatus, "me">>; setUser: ShareApi["setUser"] }, bus: Bus): ShareDialogHandle {
  const dialog = h("dialog", "sh-dialog");
  dialog.setAttribute("aria-labelledby", "sh-dialog-title");

  const title = h("h2", "sh-title", translatedText(() => t("title")));
  title.id = "sh-dialog-title";
  const closeBtn = h("button", "sh-close", "×");
  closeBtn.type = "button";
  bindLabel(closeBtn, () => { closeBtn.setAttribute("aria-label", t("close")); });
  bindLabel(closeBtn, () => { closeBtn.title = t("closeTitle"); });

  const errorBox = h("div", "sh-error");
  errorBox.setAttribute("role", "alert");
  errorBox.hidden = true;

  const body = h("div", "sh-body");
  const inner = h("div", "sh-dialog-inner", h("div", "sh-header", title, closeBtn), errorBox, body);
  dialog.append(inner);
  document.body.append(dialog);

  let currentStatus: Pick<ShareStatus, "me"> | null = null;
  let errorMsg: string | null = null;
  let pendingName: string | null = null;
  let userSeq = 0;
  let openGeneration = 0;
  let destroyed = false;

  const show = () => {
    if (destroyed) return;
    if (!dialog.isConnected) document.body.append(dialog);
    if (dialog.open) return;
    // jsdom lacks HTMLDialogElement.showModal(), so fall back to the open attribute.
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  };

  const close = () => {
    if (!dialog.open) return;
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  };

  const renderError = () => {
    errorBox.textContent = errorMsg ?? "";
    errorBox.hidden = errorMsg === null;
  };

  const reportError = (err: unknown) => {
    const text = errorText(err);
    errorMsg = text;
    renderError();
    bus.emit("status", { text, kind: "error" });
  };

  const clearError = () => {
    if (errorMsg === null) return;
    errorMsg = null;
    renderError();
  };

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    clearError();
    try {
      await fn();
    } catch (err) {
      reportError(err);
    }
  };

  const renderSelfSection = (status: Pick<ShareStatus, "me">): HTMLElement => {
    const nameInput = h("input", "sh-input sh-name-input");
    nameInput.type = "text";
    nameInput.value = status.me.name;
    bindLabel(nameInput, () => { nameInput.placeholder = t("displayName"); });
    bindLabel(nameInput, () => { nameInput.setAttribute("aria-label", t("displayName")); });

    const saveName = async () => {
      const trimmed = nameInput.value.trim();
      if (!trimmed) {
        nameInput.value = status.me.name;
        return;
      }
      const baseline = pendingName ?? status.me.name;
      if (trimmed === baseline) {
        nameInput.value = trimmed;
        return;
      }
      pendingName = trimmed;
      const seq = ++userSeq;
      try {
        await runAction(async () => {
          const updated = await api.setUser(trimmed, status.me.color);
          if (seq !== userSeq) return;
          if (currentStatus) currentStatus = { ...currentStatus, me: updated };
          renderBody();
        });
      } finally {
        pendingName = null;
      }
    };

    nameInput.addEventListener("change", () => void saveName());
    nameInput.addEventListener("blur", () => void saveName());

    const swatches = h("div", "sh-swatches");
    const activeColor = status.me.color.toLowerCase();
    for (const c of COLORS) {
      const btn = h("button", "sh-swatch");
      btn.type = "button";
      btn.style.backgroundColor = c.hex;
      btn.dataset.color = c.hex;
      bindLabel(btn, () => {
        btn.title = t(c.label);
        btn.setAttribute("aria-label", btn.title);
      });
      btn.setAttribute("aria-pressed", String(c.hex.toLowerCase() === activeColor));
      btn.addEventListener("click", () => {
        const currentName = nameInput.value.trim() || status.me.name;
        const seq = ++userSeq;
        void runAction(async () => {
          const updated = await api.setUser(currentName, c.hex);
          if (seq !== userSeq) return;
          if (currentStatus) currentStatus = { ...currentStatus, me: updated };
          renderBody();
        });
      });
      swatches.append(btn);
    }

    return h(
      "section",
      "sh-section",
      h("h3", undefined, translatedText(() => t("me"))),
      h("div", "sh-row", h("span", "sh-label", translatedText(() => t("name"))), nameInput),
      h("div", "sh-row", h("span", "sh-label", translatedText(() => t("color"))), swatches),
    );
  };

  const renderBody = () => {
    if (!currentStatus) {
      body.replaceChildren();
      return;
    }
    body.replaceChildren(renderSelfSection(currentStatus));
  };

  const onCancel = (e: Event) => {
    e.preventDefault();
    close();
  };
  const onDialogClick = (e: MouseEvent) => {
    if (e.target === dialog) close();
  };
  const onDocKeydown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && dialog.open) {
      e.preventDefault();
      close();
    }
  };

  closeBtn.addEventListener("click", close);
  dialog.addEventListener("cancel", onCancel);
  dialog.addEventListener("click", onDialogClick);
  document.addEventListener("keydown", onDocKeydown);

  const dialogs = dialogsByBus.get(bus) ?? new Set<ShareDialogHandle>();
  dialogsByBus.set(bus, dialogs);
  const handle: ShareDialogHandle = {
    async open() {
      if (destroyed) return;
      const gen = ++openGeneration;
      clearError();
      show();
      try {
        const status = await api.status();
        if (destroyed || gen !== openGeneration) return;
        currentStatus = status;
        renderBody();
      } catch (err) {
        if (destroyed || gen !== openGeneration) return;
        reportError(err);
      }
    },
    close,
    relabel() {
      relabelTree(dialog);
    },
    destroy() {
      dialogs.delete(handle);
      destroyed = true;
      openGeneration++;
      close();
      closeBtn.removeEventListener("click", close);
      dialog.removeEventListener("cancel", onCancel);
      dialog.removeEventListener("click", onDialogClick);
      document.removeEventListener("keydown", onDocKeydown);
      dialog.remove();
    },
  };
  dialogs.add(handle);
  return handle;
}

/** One person currently in the project (from Yjs awareness of the project room). */
export interface PresenceEntry {
  clientId: number;
  user: CollabUser;
  /** File the person has open, if known. */
  file: string | null;
  /** True for this app's own entry. */
  self: boolean;
}

export interface PresenceBarHandle {
  set(entries: PresenceEntry[]): void;
  relabel(): void;
  destroy(): void;
}

/**
 * Row of round avatars (initials on the user's colour, AI with a small
 * badge, own entry last and outlined) for the toolbar; tooltip with name and
 * file; at most 6 avatars then "+n". Clicking an avatar emits bus "open-file"
 * for that person's file (not for self).
 */
export function createPresenceBar(container: HTMLElement, bus: Bus): PresenceBarHandle {
  const root = h("div", "sh-presence");
  container.replaceChildren(root);

  return {
    set(entries) {
      const others = entries.filter((e) => !e.self);
      const selves = entries.filter((e) => e.self);
      const ordered = [...others, ...selves];

      let visible: PresenceEntry[];
      let hidden: PresenceEntry[];
      if (ordered.length <= MAX_AVATARS) {
        visible = ordered;
        hidden = [];
      } else if (selves.length > 0 && selves.length < MAX_AVATARS) {
        // Keep self visible at the end while capping total rendered avatars at MAX_AVATARS.
        const maxOthers = MAX_AVATARS - selves.length;
        visible = [...others.slice(0, maxOthers), ...selves];
        hidden = others.slice(maxOthers);
      } else {
        visible = ordered.slice(0, MAX_AVATARS);
        hidden = ordered.slice(MAX_AVATARS);
      }

      const nodes: HTMLElement[] = visible.map((entry) => {
        const clickable = !entry.self && Boolean(entry.file);
        const btn = h("button", "sh-avatar", h("span", "sh-avatar-initials", initials(entry.user.name)));
        btn.type = "button";
        btn.style.backgroundColor = entry.user.color;
        bindLabel(btn, () => {
          const name = entry.user.kind === "ai" ? displayAiName(entry.user.name) : entry.user.name;
          btn.title = entry.file ? `${name} – ${entry.file}` : name;
          btn.setAttribute("aria-label", btn.title);
        });

        if (entry.self) btn.classList.add("sh-avatar-self");
        if (!clickable) btn.classList.add("sh-avatar-inert");
        if (entry.user.kind === "ai") btn.append(h("span", "sh-ai-badge", translatedText(() => t("ai"))));

        btn.addEventListener("click", () => {
          if (!entry.self && entry.file) bus.emit("open-file", { path: entry.file });
        });
        return btn;
      });

      if (hidden.length > 0) {
        const more = h("span", "sh-presence-more", `+${hidden.length}`);
        bindLabel(more, () => {
          more.title = hidden.map(({ user }) => user.kind === "ai" ? displayAiName(user.name) : user.name).join(", ");
        });
        nodes.push(more);
      }

      root.replaceChildren(...nodes);
    },
    relabel() {
      relabelTree(root);
    },
    destroy() {
      container.replaceChildren();
    },
  };
}

/** Initials for an avatar: "Dennis Seidler" → "DS", "Claude (KI)" → "C", "" → "?". */
export function initials(name: string): string {
  const cleaned = name.replace(/\([^)]*\)/g, " ").trim();
  const words = cleaned.split(/\s+/).filter((w) => /^\p{L}/u.test(w));
  if (words.length === 0) {
    const fallback = name.trim();
    return fallback ? Array.from(fallback)[0].toUpperCase() : "?";
  }
  const first = Array.from(words[0])[0];
  if (words.length === 1) return first.toUpperCase();
  const last = Array.from(words[words.length - 1])[0];
  return (first + last).toUpperCase();
}
