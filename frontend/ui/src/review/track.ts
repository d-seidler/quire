import "./margin.css";
import { canEdit, isTracking, type CollabUser, type MentionCandidate, type Role, type TrackChanges } from "../collab/types";
import { t } from "./i18n";

export interface TrackChangesControlOptions {
  get(): TrackChanges;
  set(next: TrackChanges): void;
  onChange(cb: () => void): () => void;
  me: () => CollabUser;
  role: () => Role;
  members: () => MentionCandidate[];
}

export function createTrackChangesControl(container: HTMLElement, o: TrackChangesControlOptions) {
  const doc = container.ownerDocument;
  const root = doc.createElement("div");
  root.className = "review-track";
  const toggle = doc.createElement("button");
  toggle.type = "button";
  const settings = doc.createElement("details");
  const summary = doc.createElement("summary");
  summary.textContent = "▾";
  const panel = doc.createElement("div");
  panel.className = "review-track-panel";
  settings.append(summary, panel);
  root.append(toggle, settings);
  container.append(root);
  settings.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !settings.open) return;
    settings.open = false;
    summary.focus();
  });
  const dismiss = (event: PointerEvent) => {
    if (settings.open && !root.contains(event.target as Node)) settings.open = false;
  };
  doc.addEventListener("pointerdown", dismiss);

  function update(change: (next: TrackChanges) => void) {
    if (!canEdit(o.role())) return;
    const current = o.get();
    const next = { everyone: current.everyone, users: { ...current.users } };
    change(next);
    o.set(next);
    render();
  }

  toggle.onclick = () => update((next) => {
    const id = o.me().id;
    next.users = { ...next.users, [id]: !isTracking(next, id, o.role()) };
  });

  function render() {
    const role = o.role();
    const editable = canEdit(role);
    const current = o.get();
    const enabled = isTracking(current, o.me().id, role);
    const active = panel.contains(doc.activeElement) ? doc.activeElement as HTMLElement : null;
    toggle.textContent = t("tracking") + " · " + t(role === "review" ? "reviewTracking" : enabled ? "on" : "off");
    toggle.setAttribute("aria-pressed", String(enabled));
    toggle.disabled = !editable;
    root.title = editable ? "" : t("noResolve");
    summary.setAttribute("aria-label", t("trackingOptions"));

    const label = doc.createElement("label");
    const everyone = doc.createElement("input");
    everyone.type = "checkbox";
    everyone.setAttribute("role", "switch");
    everyone.checked = current.everyone;
    everyone.disabled = !editable;
    everyone.dataset.trackMember = "";
    everyone.onchange = () => update((next) => { next.everyone = everyone.checked; });
    label.append(t("everyone"), everyone);
    panel.replaceChildren(label);
    if (active?.dataset.trackMember === "") everyone.focus();
    for (const member of o.members()) {
      const wrapper = doc.createElement("div");
      wrapper.className = "review-track-member";
      const row = doc.createElement("label");
      const override = Object.hasOwn(current.users, member.id) ? current.users[member.id] : undefined;
      const control = doc.createElement("input");
      control.type = "checkbox";
      control.setAttribute("role", "switch");
      control.disabled = !editable;
      control.checked = override ?? current.everyone;
      control.dataset.trackMember = member.id;
      control.onchange = () => update((next) => {
        next.users = { ...next.users, [member.id]: control.checked };
      });
      const inherit = doc.createElement("button");
      inherit.type = "button";
      inherit.textContent = t("inherit");
      inherit.setAttribute("aria-label", member.name + " · " + t("inherit"));
      inherit.setAttribute("aria-pressed", String(override === undefined));
      inherit.disabled = !editable;
      inherit.dataset.trackMember = member.id;
      inherit.onclick = () => update((next) => { delete next.users[member.id]; });
      row.append(member.name, control);
      wrapper.append(row, inherit);
      panel.append(wrapper);
      if (active?.dataset.trackMember === member.id) {
        (active.tagName === "BUTTON" ? inherit : control).focus();
      }
    }
    if (!editable) {
      const hint = doc.createElement("small");
      hint.textContent = t("noResolve");
      panel.append(hint);
    }
  }

  const unsubscribe = o.onChange(render);
  render();
  return {
    relabel: render,
    destroy() {
      unsubscribe();
      doc.removeEventListener("pointerdown", dismiss);
      root.remove();
    },
  };
}
