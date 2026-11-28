/**
 * The SPA-side shim for the `openai-compatible` upstream's UI descriptor
 * (ADR-018 D5/D6): the type folder `upstreams/openai-compatible/` owns the
 * descriptor (`ui.ts` — React-free, browser-safe pure TypeScript), and this
 * shim is the web-internal address the type registry
 * (`web/src/upstreams/index.ts`) imports it through. Only `ui.ts` may ride
 * this edge — the folder's `index.ts`/`config.ts` are runtime-side modules
 * (`src/config` helpers, Bun APIs) the browser bundle must never reach.
 */
export * from "../../../upstreams/openai-compatible/ui.ts";
