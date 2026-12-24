/**
 * The opencode-free upstream's src-side shim (ADR-018 D5/D6): the type
 * folder `upstreams/opencode-free/` — mounted as the git submodule
 * `https://git.sourcecraft.dev/zabbius/llm-gateway-opencode-free.git` — owns
 * the implementation, its config grammar (`config.ts`) and its UI
 * descriptor (`ui.ts`); this shim layer keeps the src-internal address
 * stable and is what an external submodule mounts against (mount → shim →
 * register). Nothing in-tree imports here — consumers import the bundle
 * folder directly.
 */
export * from "../../upstreams/opencode-free/index.ts";
