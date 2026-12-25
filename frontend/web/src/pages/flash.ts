// One-shot message for the next page (e.g. "removed from the project" after leaving it).
// The app shows it above the next rendered page.

let pending: string | null = null;

export function setFlash(message: string): void {
  pending = message;
}

/** The pending message (once). */
export function takeFlash(): string | null {
  const message = pending;
  pending = null;
  return message;
}
