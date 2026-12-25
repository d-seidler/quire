import type { DeleteItem } from "../collab/types";
import type { Placed } from "./index";

export interface ReviewCard {
  id: string;
  primary: Placed;
  deletion?: Placed<DeleteItem>;
}

export function groupCards(items: Placed[]): ReviewCard[] {
  const deletions = new Map<number, Map<string, Placed<DeleteItem>[]>>();
  for (const { item, from, to } of items) {
    if (item.kind !== "delete") continue;
    const authors = deletions.get(from) ?? new Map<string, Placed<DeleteItem>[]>();
    const matches = authors.get(item.author.id) ?? [];
    matches.push({ item, from, to });
    authors.set(item.author.id, matches);
    deletions.set(from, authors);
  }
  const paired = new Set<string>();
  const cards = items.flatMap((primary): ReviewCard[] => {
    const { item, from } = primary;
    if (item.kind === "comment" && item.resolved) return [];
    const deletion = item.kind === "insert" ? deletions.get(from)?.get(item.author.id)?.shift() : undefined;
    if (deletion) paired.add(deletion.item.id);
    return [{ id: item.id, primary, deletion }];
  });
  return cards.filter(({ id }) => !paired.has(id));
}

export function layoutCards(
  cards: { id: string; top: number; height: number }[],
  focusedId: string | null,
  gap = 6,
): Map<string, number> {
  const ordered = [...cards].sort((a, b) => a.top - b.top);
  const focus = ordered.findIndex(({ id }) => id === focusedId);
  const result = new Map<string, number>();
  let nextTop = focus < 0 ? -Infinity : ordered[focus].top;
  for (let i = Math.max(0, focus); i < ordered.length; i++) {
    const card = ordered[i];
    const top = Math.max(card.top, nextTop);
    result.set(card.id, top);
    nextTop = top + card.height + gap;
  }
  nextTop = focus < 0 ? Infinity : ordered[focus].top;
  for (let i = focus - 1; i >= 0; i--) {
    const card = ordered[i];
    const top = Math.min(card.top, nextTop - card.height - gap);
    result.set(card.id, top);
    nextTop = top;
  }
  return result;
}
