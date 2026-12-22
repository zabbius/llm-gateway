/**
 * The SPA-side shim for the `opencode-free` upstream's UI descriptor
 * (ADR-018 D5/D6): the type folder `upstreams/opencode-free/` — mounted as
 * a git submodule — owns the browser-safe descriptor module; this shim
 * gives the SPA bundle its stable import address (`export *` re-export,
 * exactly like the `openai-compatible` shim beside it). Only `ui.ts` rides
 * this edge: the type folder's `index.ts`/`config.ts` are runtime-side
 * modules the browser bundle must never reach.
 */
export * from "../../../upstreams/opencode-free/ui.ts";
