import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

/**
 * The SPA builds for the /ui namespace (ADR-006): every asset URL the emitted
 * index.html carries — bundled module scripts and public files alike — resolves
 * under /ui/. The gateway serves the build output there
 * (src/httpapi/app.ts: the /ui prefix is a namespace, not a directory level),
 * and the vite dev server hosts the app under /ui/ the same way.
 *
 * The per-type UI descriptors (ADR-018) live outside `web/` — the type
 * folders `upstreams/<type>/ui.ts` at the repository root — so the dev
 * server's filesystem allowance must cover the repo root or the imports
 * refuse to serve; `vite build` needs no allowance (it inlines the imports).
 */
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

export default defineConfig({
  base: "/ui/",
  server: {
    fs: {
      allow: [repoRoot],
    },
  },
});
