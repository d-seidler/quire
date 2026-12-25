// Row of formatting buttons between the tabs and the text. The commands are in format.ts.
import type { EditorView } from "@codemirror/view";
import { iconLabel, type IconName } from "../icons";
import {
  formatState,
  insertEquation,
  insertFigure,
  insertLink,
  insertReference,
  insertTable,
  setHeading,
  toggleInline,
  toggleList,
  type FormatState,
} from "./format";
import { t } from "./i18n";

export interface FormatTarget {
  view: EditorView;
  canUndo: boolean;
  canRedo: boolean;
  undo(): void;
  redo(): void;
}

export interface FormatBar {
  readonly dom: HTMLElement;
  /** Shows what applies at the cursor; hidden without a target (no Typst file, read-only). */
  update(): void;
  relabel(): void;
}

const LEVELS = 5;

interface Item {
  key: string;
  icon: IconName;
  run(target: FormatTarget): void;
  enabled?(f: FormatState, target: FormatTarget): boolean;
  pressed?(f: FormatState): boolean;
}

const inline = (key: "bold" | "italic" | "code" | "math", icon: IconName): Item => ({
  key,
  icon,
  run: ({ view }) => toggleInline(view, key),
  enabled: (f) => f.inline || f[key],
  pressed: (f) => f[key],
});
const list = (key: "bullet" | "numbered", icon: IconName): Item => ({
  key,
  icon,
  run: ({ view }) => toggleList(view, key),
  enabled: (f) => f.block,
  pressed: (f) => f.list === key,
});

const GROUPS: { name: string; items: Item[] }[] = [
  {
    name: "undo",
    items: [
      { key: "undo", icon: "undo", run: (target) => target.undo(), enabled: (_, target) => target.canUndo },
      { key: "redo", icon: "redo", run: (target) => target.redo(), enabled: (_, target) => target.canRedo },
    ],
  },
  { name: "text", items: [inline("bold", "bold"), inline("italic", "italic"), inline("code", "source")] },
  { name: "lists", items: [list("bullet", "list-bullet"), list("numbered", "list-numbered")] },
  {
    name: "math",
    items: [
      inline("math", "math"),
      { key: "equation", icon: "equation", run: ({ view }) => insertEquation(view), enabled: (f) => f.insert },
    ],
  },
  {
    name: "insert",
    items: [
      { key: "link", icon: "link", run: ({ view }) => insertLink(view, { linkText: t("fieldText") }), enabled: (f) => f.inline },
      { key: "reference", icon: "reference", run: ({ view }) => insertReference(view), enabled: (f) => f.inline },
      {
        key: "figure",
        icon: "image",
        run: ({ view }) => insertFigure(view, { caption: t("fieldCaption"), label: t("fieldLabel") }),
        enabled: (f) => f.insert,
      },
      {
        key: "table",
        icon: "table",
        run: ({ view }) => insertTable(view, { caption: t("fieldCaption"), label: t("fieldLabel"), column: t("fieldColumn") }),
        enabled: (f) => f.insert,
      },
    ],
  },
];

export function createFormatBar(target: () => FormatTarget | null): FormatBar {
  const dom = document.createElement("div");
  dom.className = "format-bar";
  dom.setAttribute("role", "toolbar");
  dom.hidden = true;

  /** Runs a command on the open file and gives the focus back to the text. */
  const run = (command: (target: FormatTarget) => void) => {
    const now = target();
    if (!now) return;
    command(now);
    now.view.focus();
    update();
  };

  const style = document.createElement("select");
  style.className = "format-style";
  const options = Array.from({ length: LEVELS + 1 }, (_, level) => new Option("", String(level)));
  style.append(...options);
  style.addEventListener("change", () => run(({ view }) => setHeading(view, Number(style.value))));

  const buttons: { item: Item; button: HTMLButtonElement; label: HTMLElement }[] = [];
  for (const { name, items } of GROUPS) {
    const group = document.createElement("div");
    group.className = "format-group";
    group.dataset.group = name;
    for (const item of items) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "format-btn";
      button.dataset.format = item.key;
      const label = iconLabel(button, item.icon, { iconOnly: true });
      // The selection in the text stays as it is.
      button.addEventListener("mousedown", (e) => e.preventDefault());
      button.addEventListener("click", () => run(item.run));
      group.append(button);
      buttons.push({ item, button, label });
    }
    dom.append(group);
    if (name === "undo") dom.append(style);
  }

  function update() {
    const now = target();
    dom.hidden = now === null;
    if (!now) return;
    const f = formatState(now.view.state);
    style.value = String(Math.min(f.heading, LEVELS));
    style.disabled = !f.block;
    for (const { item, button } of buttons) {
      button.disabled = !(item.enabled?.(f, now) ?? true);
      if (!item.pressed) continue;
      const pressed = item.pressed(f);
      button.classList.toggle("active", pressed);
      button.setAttribute("aria-pressed", String(pressed));
    }
  }

  function relabel() {
    dom.setAttribute("aria-label", t("formatBar"));
    style.title = t("format_style");
    style.setAttribute("aria-label", t("format_style"));
    options.forEach((o, level) => {
      o.textContent = level ? t("headingLevel", { level }) : t("normalText");
    });
    for (const { item, button, label } of buttons) {
      label.textContent = t(`format_${item.key}`);
      button.title = label.textContent;
    }
  }
  relabel();
  return { dom, update, relabel };
}
