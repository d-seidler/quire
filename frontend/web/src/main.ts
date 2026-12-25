// Entry of the hosted web app (served by quire-server). Routes: see router.ts.
// In mode "mock" (screenshots, `vite --mode mock`) an in-memory backend replaces the server;
// it starts signed in as an admin unless the URL has `?signedOut`.

import "@quire/ui/styles.css";
import "./web.css";
import { createApiClient, type ApiClient } from "./api/client";
import { startApp } from "./app";

async function main() {
  let api: ApiClient;
  if (import.meta.env.MODE === "mock") {
    const { createMockApi } = await import("./api/mock");
    const signedOut = new URLSearchParams(location.search).has("signedOut");
    api = createMockApi({ signedInAs: signedOut ? null : undefined });
  } else {
    api = createApiClient();
  }
  const app = await startApp(document.querySelector<HTMLElement>("#app")!, api);
  if (import.meta.env.MODE === "mock") {
    // For scripts/screenshot.mjs --js: navigate without reloading the mock state.
    (window as unknown as { quire: unknown }).quire = {
      go: (path: string) => app.router.go(path),
      signOut: () => app.signOut(),
    };
  }
}

void main();
