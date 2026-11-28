/**
 * The openai-compatible upstream's src-side shim (ADR-018 D5/D6): the type
 * folder `upstreams/openai-compatible/` owns the implementation, its config
 * grammar (`config.ts`) and its UI descriptor (`ui.ts`); this shim layer
 * keeps the src-internal address stable and is what an external submodule
 * mounts against (mount → shim → register). Nothing in-tree imports here —
 * consumers import the bundle folder directly.
 */
export * from "../../upstreams/openai-compatible/index.ts";
