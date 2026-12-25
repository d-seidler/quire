import type { MentionCandidate } from "../collab/types";
import { t } from "./i18n";

const nameCharacter = /[\p{L}\p{M}\p{N}_@]/u;

function findMentions(text: string, candidates: MentionCandidate[]) {
  const names = [...candidates].filter(({ name }) => name).sort((a, b) => b.name.length - a.name.length);
  const matches: { start: number; end: number; candidate: MentionCandidate }[] = [];
  for (let start = text.indexOf("@"); start !== -1; start = text.indexOf("@", start + 1)) {
    if (nameCharacter.test(text.slice(0, start).match(/.$/su)?.[0] ?? "")) continue;
    const candidate = names.find(({ name }) => {
      const end = start + 1 + name.length;
      return text.slice(start + 1, end).toLowerCase() === name.toLowerCase() &&
        !nameCharacter.test(String.fromCodePoint(text.codePointAt(end) ?? 0));
    });
    if (!candidate) continue;
    const end = start + 1 + candidate.name.length;
    matches.push({ start, end, candidate });
    start = end - 1;
  }
  return matches;
}

export function mentionFields(text: string, candidates: MentionCandidate[] = []) {
  const mentions = [...new Set(findMentions(text, candidates).map(({ candidate }) => candidate.id))];
  return mentions.length ? { mentions } : {};
}

export function renderMentions(
  node: HTMLElement, text: string, ids: string[] | undefined, candidates: MentionCandidate[], me: string,
) {
  let offset = 0;
  for (const { start, end, candidate } of findMentions(text, candidates)) {
    if (!ids?.includes(candidate.id)) continue;
    const chip = node.ownerDocument.createElement("span");
    chip.className = "review-mention";
    chip.classList.toggle("is-self", candidate.id === me);
    chip.textContent = text.slice(start, end);
    node.append(text.slice(offset, start), chip);
    offset = end;
  }
  node.append(text.slice(offset));
}

export function attachMentions(
  area: HTMLTextAreaElement, candidates: () => MentionCandidate[], saveDraft: () => void,
) {
  const list = area.ownerDocument.createElement("div");
  list.className = "review-mention-options";
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", t("mentionOptions"));
  list.hidden = true;
  let start = 0;
  let end = 0;
  let selected = 0;
  let matches: MentionCandidate[] = [];

  function close() {
    list.hidden = true;
    list.replaceChildren();
  }

  function choose(candidate: MentionCandidate) {
    area.setRangeText("@" + candidate.name + " ", start, end, "end");
    close();
    saveDraft();
    area.focus();
  }

  function highlight() {
    [...list.children].forEach((option, index) => option.setAttribute("aria-pressed", String(index === selected)));
    list.children[selected]?.scrollIntoView?.({ block: "nearest" });
  }

  function update() {
    end = area.selectionStart;
    const before = area.value.slice(0, end);
    start = before.lastIndexOf("@");
    const query = before.slice(start + 1).toLowerCase();
    close();
    if (area.selectionEnd !== end || start < 0 || /[\r\n]/.test(query) ||
      nameCharacter.test(before.slice(0, start).match(/.$/su)?.[0] ?? "")) return;
    matches = candidates().filter(({ name }) => {
      const lower = name.toLowerCase();
      return lower.startsWith(query) || lower.split(/\s+/).some((word) => word.startsWith(query));
    });
    if (!matches.length) return;
    selected = 0;
    for (const candidate of matches) {
      const option = area.ownerDocument.createElement("button");
      option.type = "button";
      option.tabIndex = -1;
      option.textContent = candidate.name;
      option.addEventListener("mousedown", (event) => event.preventDefault());
      option.addEventListener("click", () => choose(candidate));
      list.append(option);
    }
    list.hidden = false;
    highlight();
  }

  area.addEventListener("input", update);
  area.addEventListener("click", update);
  area.addEventListener("blur", close);
  area.addEventListener("keyup", (event) => {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) update();
  });
  area.addEventListener("keydown", (event) => {
    if (list.hidden || event.isComposing) return;
    switch (event.key) {
      case "Escape": close(); break;
      case "Enter":
        if (event.shiftKey) return;
        choose(matches[selected]);
        break;
      case "Tab": choose(matches[selected]); break;
      case "ArrowUp":
      case "ArrowDown":
        selected = (selected + matches.length + (event.key === "ArrowUp" ? -1 : 1)) % matches.length;
        highlight();
        break;
      default: return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  });
  return list;
}
