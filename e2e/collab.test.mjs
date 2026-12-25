// Milestone M1: two people work on one project in the hosted web app. Two browser contexts
// (A = admin, B = invited account) against the server started by scripts/e2e.sh. The steps
// build on each other and run in order; after a failed step the rest are skipped.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import {
  BASE, editorText, hasText, lacksText, pdfText, screenshots, until, unzip, waitEditorText, waitPdfText,
} from "./helpers.mjs";

const ADMIN = { email: process.env.E2E_ADMIN_EMAIL, name: process.env.E2E_ADMIN_NAME, password: "correct horse battery" };
const BEA = { email: "bea@example.org", name: "Bea Beispiel", password: "another long secret" };
const PROJECT = "Field Notes";
const TEXT = "= Field Notes\n\nPelican\n\nwritten by Ada";

let browser;
let ctxA;
let ctxB;
/** @type {import("playwright").Page} */ let a;
/** @type {import("playwright").Page} */ let b;
let projectId = "";
let failed = false;
const errors = [];

before(async () => {
  assert.ok(BASE, "E2E_BASE_URL is not set (run through scripts/e2e.sh)");
  browser = await chromium.launch();
  const options = { baseURL: BASE, locale: "en-US", viewport: { width: 1500, height: 950 }, acceptDownloads: true };
  ctxA = await browser.newContext(options);
  ctxB = await browser.newContext(options);
  a = await ctxA.newPage();
  b = await ctxB.newPage();
  for (const [who, page] of [["A", a], ["B", b]]) {
    page.on("pageerror", (e) => errors.push(`${who} pageerror: ${e.message}`));
    // window.confirm (restore, …) is answered with OK.
    page.on("dialog", (d) => void d.accept());
  }
});

after(async () => {
  if (errors.length) console.log(errors.join("\n"));
  await browser?.close();
});

/** One scenario; screenshots of both pages on failure, later steps skipped. */
function step(name, fn) {
  test(name, async (t) => {
    if (failed) return t.skip("an earlier step failed");
    try {
      await fn();
    } catch (err) {
      failed = true;
      await screenshots(name, { A: a, B: b });
      throw err;
    }
  });
}

async function register(page, link, user) {
  await page.goto(link);
  const form = page.locator(".w-card form");
  await form.waitFor();
  await until("prefilled name", async () => (await page.locator("input[autocomplete=name]").inputValue()) === user.name);
  const email = page.locator("input[type=email]");
  if (!(await email.inputValue())) await email.fill(user.email);
  assert.equal(await email.inputValue(), user.email);
  const [password, repeat] = await page.locator("input[type=password]").all();
  await password.fill(user.password);
  await repeat.fill(user.password);
  await form.locator("button[type=submit]").click();
  await page.waitForURL("**/projects");
  await page.locator(".w-dashboard").waitFor();
  // Bug (c): signed in, the account's language (kept from registration) applies everywhere.
  await hasText(page.locator(".w-new-project"), "New project");
}

async function typeInEditor(page, text, { replace = false } = {}) {
  const content = page.locator("#editor .cm-content").first();
  await content.click();
  if (replace) await page.keyboard.press("ControlOrMeta+a");
  else await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText(text);
}

async function openProjectFromDashboard(page) {
  await page.goto("/projects");
  await page.locator(`tr[data-project-id="${projectId}"] a.w-project-link`).click();
  await page.waitForURL(`**/project/${projectId}`);
  await page.locator("#editor .cm-content").first().waitFor();
}

step("1 admin registers via the link, invites B, B registers", async () => {
  await register(a, process.env.E2E_ADMIN_LINK, ADMIN);
  assert.equal(await a.evaluate(() => document.documentElement.lang), "en");

  await a.goto("/admin");
  const form = a.locator(".w-subform form");
  await form.waitFor();
  await form.locator("input[type=email]").fill(BEA.email);
  await form.locator("input[type=text]").fill(BEA.name);
  await form.locator("button[type=submit]").click();
  const link = await until("invite link", async () => {
    const field = a.locator(".w-subform .w-copy-input");
    return (await field.count()) ? field.inputValue() : null;
  });
  assert.match(link, /\/invite\/account\/.+\?name=Bea/);
  await register(b, link, BEA);
  assert.equal(await b.evaluate(() => document.documentElement.lang), "en");
});

step("2 admin creates a project and shares it with B (edit)", async () => {
  await a.goto("/projects");
  await a.locator(".w-new-project").click();
  const dialog = a.locator("dialog.w-dialog");
  await dialog.locator("input[type=text]").fill(PROJECT);
  await dialog.locator("button[type=submit]").click();
  await a.waitForURL("**/project/*");
  projectId = decodeURIComponent(new URL(a.url()).pathname.split("/").pop());
  await a.locator("#editor .cm-content").first().waitFor();
  // Bug (a): the PDF shows the file's text right after opening, without an edit.
  await waitPdfText(a, PROJECT);

  await a.locator(".w-project-share").click();
  const share = a.locator("dialog.w-share");
  const add = share.locator("form.w-inline-form");
  await add.locator("input[type=email]").fill(BEA.email);
  await add.locator("select").selectOption("edit");
  await add.locator("button[type=submit]").click();
  await hasText(share.locator(".w-member-list"), BEA.name);
  const role = share.locator(".w-member").filter({ hasText: BEA.name }).locator("select");
  assert.equal(await role.inputValue(), "edit");
  await share.locator(".w-dialog-close").click();
});

step("3 both open the project; A types, B sees it and both PDFs update", async () => {
  await openProjectFromDashboard(b);
  assert.equal(await b.evaluate(() => document.documentElement.lang), "en");
  await waitPdfText(b, PROJECT);
  await typeInEditor(a, TEXT, { replace: true });
  await waitEditorText(b, "Pelican");
  await waitPdfText(a, "Pelican");
  await waitPdfText(b, "Pelican");
  await hasText(b.locator("#status"), "1 page");
  // Bug (a) again: B reopens the page and sees the current text in the PDF without typing.
  await b.reload();
  await b.locator("#editor .cm-content").first().waitFor();
  await waitPdfText(b, "Pelican");
  assert.equal(await editorText(b), TEXT);
});

step("4 B comments with a mention; A's bell opens the thread; A replies; B sees it", async () => {
  for (const page of [a, b]) {
    if (!(await page.locator(".review-margin").isVisible())) await page.locator(".review-btn").click();
    await page.locator(".review-margin").waitFor();
  }
  // Select the word "Pelican" (alone on line 3) and comment on it.
  const line = b.locator("#editor .cm-line").filter({ hasText: /^Pelican$/ });
  await line.dblclick({ position: { x: 8, y: 6 } });
  await b.keyboard.press("ControlOrMeta+Alt+m");
  const composer = b.locator(".review-margin-composer textarea");
  await composer.waitFor();
  await composer.pressSequentially("Please check @Ada");
  await b.locator(".review-mention-options button").filter({ hasText: ADMIN.name }).click();
  await composer.pressSequentially("thanks");
  await composer.press("Enter");
  await hasText(b.locator(".review-margin-card"), "Please check");

  const bell = a.locator(".nb-button");
  await until("unread badge on A's bell", async () => {
    const badge = a.locator(".nb-badge");
    return (await badge.isVisible()) && (await badge.innerText()).trim() !== "";
  });
  await bell.click();
  const item = a.locator(".nb-item.nb-unread").filter({ hasText: "Please check" });
  await item.first().click();
  const card = a.locator(".review-margin-card").filter({ hasText: "Please check" });
  await card.waitFor();
  const reply = card.locator("textarea");
  await reply.waitFor();
  await reply.fill("Checked, looks fine");
  await reply.press("Enter");
  // Unfocused cards are collapsed to their first message: B opens the thread.
  const thread = b.locator(".review-margin-card").filter({ hasText: "Please check" });
  await until("reply in B's thread", async () => (await thread.textContent()).includes("Checked, looks fine"));
  await thread.locator(".review-margin-meta").first().click();
  await hasText(thread, "Checked, looks fine");
});

step("5 A turns on track changes for everyone; B's edit becomes a suggestion; A accepts", async () => {
  const track = a.locator(".review-track").first();
  await track.locator("summary").click();
  const everyone = track.locator('input[data-track-member=""]');
  await everyone.check();
  await track.locator("summary").click();
  await until("tracking shown for B", async () =>
    (await b.locator(".review-track button").first().getAttribute("aria-pressed")) === "true");

  await typeInEditor(b, "\n\nSuggested by Bea");
  const suggestion = a.locator(".review-margin-card").filter({ hasText: "Suggested by Bea" });
  await suggestion.waitFor({ timeout: 20_000 });
  await hasText(b.locator(".review-margin-card"), "Suggested by Bea");
  await suggestion.locator('button[aria-label="Accept"]').click();
  await lacksText(a.locator(".review-margin-card"), "Suggested by Bea");
  await lacksText(b.locator(".review-margin-card"), "Suggested by Bea");
  await waitEditorText(a, "Suggested by Bea");
  await waitEditorText(b, "Suggested by Bea");
  await waitPdfText(a, "Suggested by Bea");

  // Back to direct editing for the following steps.
  await track.locator("summary").click();
  await everyone.uncheck();
  await track.locator("summary").click();
  await until("tracking off for B", async () =>
    (await b.locator(".review-track button").first().getAttribute("aria-pressed")) === "false");
});

step("5b B as reviewer: suggestions only, enforced by the server; A rejects and accepts", async () => {
  // Commenters may only suggest; the server refuses anything else (S-13), so this also checks
  // that a real browser's suggestions pass the server's checks and both sides converge.
  const setRole = async (value) => {
    await a.locator(".w-project-share").click();
    const share = a.locator("dialog.w-share");
    const role = share.locator(".w-member").filter({ hasText: BEA.name }).locator("select");
    await role.selectOption(value);
    await until(`role ${value} saved`, async () => (await role.inputValue()) === value);
    await share.locator(".w-dialog-close").click();
  };
  await setRole("review");
  await until("B records suggestions as reviewer", async () =>
    (await b.locator(".review-track button").first().getAttribute("aria-pressed")) === "true");
  await b.locator("#editor .cm-content").first().waitFor();

  await typeInEditor(b, "\n\nReviewer line");
  const insert = a.locator(".review-margin-card").filter({ hasText: "inserted:" });
  await insert.waitFor({ timeout: 20_000 });
  await waitEditorText(a, "Reviewer line");

  const line = b.locator("#editor .cm-line").filter({ hasText: /^written by Ada$/ });
  await line.click();
  await b.keyboard.press("End");
  for (let i = 0; i < 3; i++) await b.keyboard.press("Backspace");
  const removal = a.locator(".review-margin-card").filter({ hasText: "deleted:" });
  await removal.waitFor({ timeout: 20_000 });
  await hasText(removal, "Ada");

  await removal.locator('button[aria-label="Reject"]').click();
  await insert.locator('button[aria-label="Accept"]').click();
  await waitEditorText(a, "written by Ada");
  await waitEditorText(a, "Reviewer line");
  await until("A and B converge", async () => (await editorText(a)) === (await editorText(b)));
  await lacksText(a.locator(".review-margin-card"), "inserted:");
  await lacksText(a.locator(".review-margin-card"), "deleted:");

  // A formatting button is a change like any other: B's bold arrives as suggestions.
  await b.locator("#editor .cm-line").filter({ hasText: /^Reviewer line$/ }).click();
  await b.keyboard.press("Home");
  await b.locator('.format-btn[data-format="bold"]').click();
  await waitEditorText(a, "*Reviewer* line");
  const bold = a.locator(".review-margin-card").filter({ hasText: "inserted:" });
  await until("B's bold is suggested", async () => (await bold.count()) > 0);
  while ((await bold.count()) > 0) {
    const left = await bold.count();
    await bold.first().locator('button[aria-label="Reject"]').click();
    await until("rejected", async () => (await bold.count()) < left);
  }
  await until("bold is gone on both sides", async () =>
    !(await editorText(a)).includes("*Reviewer*") && (await editorText(a)) === (await editorText(b)));
  await setRole("edit");
  await until("B edits directly again", async () =>
    (await b.locator(".review-track button").first().getAttribute("aria-pressed")) === "false");
});

step("6 chat both ways", async () => {
  await a.locator('[data-rail="chat"]').click();
  await b.locator('[data-rail="chat"]').click();
  await a.locator(".chat-input").fill("Hi Bea, chat works?");
  await a.locator(".chat-input").press("Enter");
  await hasText(b.locator(".chat-list"), "Hi Bea, chat works?");
  await b.locator(".chat-input").fill("Yes, loud and clear");
  await b.locator(".chat-input").press("Enter");
  await hasText(a.locator(".chat-list"), "Yes, loud and clear");
});

step("7 history: snapshot with a message, change, restore the file", async () => {
  const before = await editorText(a);
  await a.locator(".history-btn").click();
  const panel = a.locator("#verlauf");
  await panel.locator(".hist-msg-input").fill("Before the experiment");
  await panel.locator(".hist-snapshot").click();
  const version = panel.locator(".hist-version").filter({ hasText: "Before the experiment" });
  await version.waitFor();
  await panel.locator(".hist-close").click();

  await typeInEditor(a, "\n\nExperiment line");
  await waitEditorText(b, "Experiment line");

  await a.locator(".history-btn").click();
  await version.locator(".hist-ver-msg").click();
  const restore = panel.locator(".hist-file").filter({ hasText: "main.typ" }).locator(".hist-restore-btn");
  await restore.click();
  // The history panel covers A's editor (a hidden CodeMirror does not redraw): check B first,
  // then close the panel and check A.
  await until("restored text for B", async () => (await editorText(b)) === before);
  if (await panel.isVisible()) await panel.locator(".hist-close").click();
  await until("restored text for A", async () => (await editorText(a)) === before);
});

step("7b A uploads an image, a folder and a new version; B sees them and the PDF uses them", async () => {
  // 1x1 PNGs, green and blue.
  const green = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const row = (page, path) => page.locator(`.sb-row[data-path="${path}"]`);
  const input = a.locator(".sb-upload-input");
  for (const page of [a, b]) {
    if (!(await page.locator(".sb-files").isVisible())) await page.locator('[data-rail="files"]').click();
  }
  await input.setInputFiles({ name: "aufbau.png", mimeType: "image/png", buffer: Buffer.from(green, "base64") });
  await row(a, "aufbau.png").waitFor();
  await row(b, "aufbau.png").waitFor();

  // A dropped folder keeps its structure; umlauts arrive composed. Scripts cannot put a folder
  // into a DataTransfer, so its entry is a stand-in; the request to the server is real.
  const drop = await a.evaluateHandle((b64) => {
    const file = new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "Gera\u0308t.png", { type: "image/png" });
    const leaf = { name: file.name, isDirectory: false, file: (ok) => ok(file) };
    const parts = [[leaf], []];
    const folder = { name: "bilder", isDirectory: true, createReader: () => ({ readEntries: (ok) => ok(parts.shift()) }) };
    const original = DataTransferItem.prototype.webkitGetAsEntry;
    DataTransferItem.prototype.webkitGetAsEntry = function () {
      DataTransferItem.prototype.webkitGetAsEntry = original;
      return folder;
    };
    const dt = new DataTransfer();
    dt.items.add(file);
    return dt;
  }, green);
  for (const type of ["dragenter", "dragover", "drop"]) await a.locator(".sb-files").dispatchEvent(type, { dataTransfer: drop });
  await row(a, "bilder/Ger\u00e4t.png").waitFor();
  await row(b, "bilder").click();
  await row(b, "bilder/Ger\u00e4t.png").waitFor();

  // The real figure button finds the image, and the document compiles with it.
  const before = await editorText(a);
  await typeInEditor(a, "\n\n");
  await a.locator('.format-btn[data-format="figure"]').click();
  await a.locator(".cm-tooltip-autocomplete li").filter({ hasText: "aufbau.png" }).click();
  await waitEditorText(b, 'image("aufbau.png"');
  await until("compiles without errors for B", async () =>
    (await b.locator(".cm-lint-marker-error").count()) === 0 && (await a.locator(".cm-lint-marker-error").count()) === 0);
  assert.notEqual(await editorText(a), before);

  // Replacing asks first; B's compiler fetches the new version.
  const fetched = b.waitForResponse((r) => r.request().method() === "GET" && r.url().includes("/file?path=aufbau.png"));
  let asked = "";
  a.once("dialog", (d) => { asked = d.message(); }); // answered with OK like every dialog
  const answer = a.waitForResponse((r) => r.url().endsWith("/upload"));
  await input.setInputFiles({ name: "aufbau.png", mimeType: "image/png", buffer: Buffer.from(green, "base64") });
  assert.equal((await answer).status(), 200);
  assert.match(asked, /aufbau\.png/);
  assert.equal((await fetched).status(), 200);
});

step("8 ZIP download contains main.typ with the current text", async () => {
  const current = await editorText(a);
  await a.locator(".qs-menu-btn").click();
  const [download] = await Promise.all([
    a.waitForEvent("download"),
    a.locator('.qs-menu-item[data-menu="zip"]').click(),
  ]);
  const path = await download.path();
  const { readFileSync } = await import("node:fs");
  const files = unzip(readFileSync(path));
  assert.ok(files.has("main.typ"), `ZIP entries: ${[...files.keys()].join(", ")}`);
  assert.ok(files.has("aufbau.png"), `ZIP entries: ${[...files.keys()].join(", ")}`);
  assert.equal(files.get("main.typ").toString("utf8"), current);
});

step("9 A removes B; B's page leaves to the dashboard with a message", async () => {
  await a.locator(".w-project-share").click();
  const share = a.locator("dialog.w-share");
  await share.locator(".w-member").filter({ hasText: BEA.name }).locator(".w-member-remove").click();
  // confirmDialog: the last opened dialog, its primary button.
  await a.locator("dialog.w-confirm .w-btn-danger").click();
  await lacksText(share.locator(".w-member-list"), BEA.name);
  await share.locator(".w-dialog-close").click();

  await b.waitForURL("**/projects", { timeout: 20_000 });
  await hasText(b.locator(".w-flash"), PROJECT);
  await until("project gone from B's list", async () =>
    (await b.locator(`tr[data-project-id="${projectId}"]`).count()) === 0);
});
