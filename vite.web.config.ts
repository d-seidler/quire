import { defineConfig } from "vite";
import { alias } from "./vite.config";

// Hosted web app, served by quire-server (crates/quire-server). In development
// API and WebSocket requests go to a local quire-server on port 39500.
export default defineConfig({
  root: "frontend/web",
  clearScreen: false,
  resolve: { alias },
  server: {
    port: 1421,
    strictPort: true,
    proxy: { "/api": { target: "http://127.0.0.1:39500", ws: true } },
  },
  worker: { format: "es" },
  build: { outDir: "../../dist-web", emptyOutDir: true, target: "es2022" },
});
