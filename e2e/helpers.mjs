// Shared helpers of the end-to-end tests (run by scripts/e2e.sh, which starts the server and
// sets E2E_BASE_URL, E2E_ADMIN_LINK, E2E_ADMIN_EMAIL, E2E_ADMIN_NAME).

import { mkdirSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

export const BASE = process.env.E2E_BASE_URL;
export const SHOTS = "target/e2e";
export const TIMEOUT = 20_000;

/** Polls `fn` until it returns a truthy value; throws with `what` and the last value on timeout. */
export async function until(what, fn, timeout = TIMEOUT) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what} (last: ${String(last).slice(0, 300)})`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Waits until the element's text contains `text`. */
export function hasText(locator, text, timeout) {
  return until(`text ${JSON.stringify(text)} in ${locator}`, async () => {
    const count = await locator.count();
    for (let i = 0; i < count; i++) {
      if ((await locator.nth(i).innerText()).includes(text)) return true;
    }
    return false;
  }, timeout);
}

/** Waits until no element of the locator contains `text`. */
export function lacksText(locator, text, timeout) {
  return until(`no text ${JSON.stringify(text)} in ${locator}`, async () => {
    const count = await locator.count();
    for (let i = 0; i < count; i++) {
      if ((await locator.nth(i).innerText()).includes(text)) return false;
    }
    return true;
  }, timeout);
}

/** Text of the shared editor (CodeMirror lines joined by newlines, without remote cursors). */
export function editorText(page) {
  return page.locator("#editor .cm-content").first().evaluate((el) =>
    [...el.querySelectorAll(".cm-line")].map((line) => {
      const copy = line.cloneNode(true);
      // Drop remote cursors and labels (widgets), but keep text that a remote selection marks.
      for (const w of copy.querySelectorAll("[class*=ySelectionCaret], [class*=ySelectionInfo], [contenteditable=false]")) w.remove();
      return copy.textContent.replace(/⁠/g, "");
    }).join("\n"),
  );
}

export async function waitEditorText(page, text, timeout) {
  return until(`editor text ${JSON.stringify(text)}`, async () => (await editorText(page)).includes(text), timeout);
}

/** Text of the rendered PDF pages (pdf.js text layers), whitespace collapsed. */
export async function pdfText(page) {
  const parts = await page.locator("#viewer .textLayer").allInnerTexts();
  return parts.join(" ").replace(/\s+/g, " ");
}

export async function waitPdfText(page, text, timeout) {
  return until(`PDF text ${JSON.stringify(text)}`, async () => (await pdfText(page)).includes(text), timeout);
}

/** Screenshots of every page into target/e2e/<name>-<label>.png. */
export async function screenshots(name, pages) {
  mkdirSync(SHOTS, { recursive: true });
  const safe = name.replace(/[^\w-]+/g, "_");
  for (const [label, page] of Object.entries(pages)) {
    if (!page || page.isClosed()) continue;
    await page.screenshot({ path: `${SHOTS}/${safe}-${label}.png`, fullPage: false }).catch(() => undefined);
  }
}

/** Files of a ZIP archive (stored or deflated entries) from its central directory. */
export function unzip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("not a ZIP archive");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central directory");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
    const data = buf.subarray(start, start + size);
    files.set(name, method === 8 ? inflateRawSync(data) : Buffer.from(data));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}
