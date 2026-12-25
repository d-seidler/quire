#!/usr/bin/env node
// Headless screenshot of the UI against the in-memory mock backend (no Tauri, no server), for
// checking layout changes without a window. Starts Vite on a free port, opens Chromium, waits,
// optionally runs JavaScript in the page, saves a PNG and stops everything.
//
//   node scripts/screenshot.mjs <out.png> [--web] [--size 1400x900] [--wait 1500]
//        [--js "<code run in the page before the screenshot>"] [--dark]
//
// Default entry: the desktop app (frontend/desktop, mode "mock"); --web: frontend/web.
// Browsers: PLAYWRIGHT_BROWSERS_PATH (default /Volumes/Builds/quire/playwright).

import { createServer } from "vite";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= "/Volumes/Builds/quire/playwright";
const { chromium } = await import("playwright");

const args = process.argv.slice(2);
const out = args.find((a) => !a.startsWith("--") && !isValue(a));
function isValue(a) {
  const i = args.indexOf(a);
  return i > 0 && ["--size", "--wait", "--js"].includes(args[i - 1]);
}
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
if (!out) {
  console.error("usage: node scripts/screenshot.mjs <out.png> [--web] [--size WxH] [--wait ms] [--js code] [--dark]");
  process.exit(2);
}
const [width, height] = opt("--size", "1400x900").split("x").map(Number);
const wait = Number(opt("--wait", "1500"));
const js = opt("--js", null);
const web = args.includes("--web");
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

const server = await createServer({
  configFile: resolve(root, web ? "vite.web.config.ts" : "vite.config.ts"),
  mode: "mock",
  logLevel: "error",
  server: { port: 0, strictPort: false, hmr: false },
});
await server.listen();
const url = server.resolvedUrls?.local?.[0];
const browser = await chromium.launch();
let code = 0;
try {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: args.includes("--dark") ? "dark" : "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForTimeout(wait);
  if (js) {
    await page.evaluate(js);
    await page.waitForTimeout(500);
  }
  await page.screenshot({ path: out });
  console.log(`saved ${out} (${width}x${height}, ${url})`);
  if (errors.length) console.log("page errors:\n" + errors.join("\n"));
} catch (e) {
  console.error(e);
  code = 1;
} finally {
  await browser.close();
  await server.close();
}
process.exit(code);
