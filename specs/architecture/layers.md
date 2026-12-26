# Architecture: Layers

## Context

llm-gateway is an OpenAI-protocol proxy: clients speak the OpenAI API, and the gateway forwards each request to the provider upstream selected by the model alias, streaming the answer back. The value of the design is in the seams — HTTP handling, routing, and provider specifics must stay decoupled, because upstreams are added over time while the client-facing HTTP surface stays fixed. This document fixes the layer hierarchy, the dependency direction, and each layer's responsibility, so a new upstream or a new route never requires reworking the core.

Stack on MVP: TypeScript on Bun, Hono as the HTTP framework, JSON configuration.

## Layer Hierarchy

| Layer | Location | Responsibility |
| ----- | ---------------- | -------------- |
| entry point | `src/index.ts` | reads config, constructs upstreams, wires the registry, builds the app, starts the listener |
| Hono app | `src/httpapi/*` | HTTP concerns only: middleware (request logging, error mapping), route mounting, route handlers (`handlers/`: models catalog, completions dispatch, management endpoints), the `/docs` documentation surface ([ADR-011](../decisions/011-openapi-docs-surface.md): the build-time description module `openapi.ts` + generator `generate-openapi.ts`, the runtime-served dep-free shell `docs-shell.ts` and the static artifact mount) |
| gateway router | `src/gateway/router.ts` | alias-table routing ([ADR-008](../decisions/008-alias-table-routing.md)): resolves a model alias to the entry's usable routes, balance- and health-selected through the route balancer; a null resolution leaves the 404 decision to the HTTP layer |
| route balancer | `src/gateway/balancer.ts` | per-alias route selection (round-robin / weighted round-robin / priority), the session-affinity bindings over exact session ids ([ADR-024](../decisions/024-persistent-derived-session-ids.md)), and in-memory per-route health with failover ([load-balancing.md](../domains/load-balancing.md)); wrapped by the routing table, never contacts an upstream itself |
| session directory | `src/gateway/session-directory.ts` | turns a keyless chat turn's derived conversation key into a stable minted `sid:` session id ([ADR-024](../decisions/024-persistent-derived-session-ids.md)): digest index over the rolling chain (canonical first, then continuation candidates), idle sweep at the configured `affinity.sessionIdleSeconds` (head-first, full pass on the sweep cadence), per-session digest cap, LRU bound; created beside the rebuildable table, so a rebuild keeps every session id while the balancer's bindings reset |
| upstream registry | `upstreams/registry.ts` | holds upstream instances keyed by upstream id; exact-match lookup; populated at startup, written by the management CRUD's hot-apply, disposed at shutdown |
| upstreams | `upstreams/*` (`src/upstreams/*` = re-export shims) | speak one provider dialect each; the openai-compatible upstream is a pure pass-through proxy, the submodule-mounted opencode-free upstream lists the opencode.ai free catalog and relays the free-tier chat wire contract (CLI-profile headers carrying the minted `opencode-session-id`, slim-tools body, session pool) through its optional configured proxy (ADR-014) |

Cross-cutting modules importable by every layer:

- shared protocol types: `src/types.ts`
- leveled logging (trace/debug/info/warning/error/none, stderr): `src/logging/logger.ts`

The upstreams domain lives at the repo root: `upstreams/` holds the shared modules (`upstream.ts`, `registry.ts`, `proxy.ts`, `tls-pinning.ts`, `socks-bridge.ts`) with their tests, the mock doubles (`upstreams/testing/`), and the TLS fixtures (`upstreams/fixtures/`). The rest of `src` reaches the shared modules through the `src/upstreams/` shim layer — one 1:1 re-export per module (`export * from "../../upstreams/<module>.ts"`; `testing/` mirrors the same way). Typed upstream modules live in per-type subfolders of the same home (MVP: `upstreams/openai-compatible/` — `index.ts` the implementation plus the `{ type, descriptor, factory }` module constant, `config.ts` the type's config grammar, `ui.ts` the management-UI descriptor, ADR-017) and are imported by bundle path directly (`../upstreams/openai-compatible/index.ts`); the src-side shims stay the stable address an external submodule mounts against (mount → shim → register). The `opencode-free` folder is that path in action — a git submodule under `upstreams/opencode-free/` (`https://git.sourcecraft.dev/zabbius/llm-gateway-opencode-free.git`), integrated through one bundle entry in the entry point. A type folder imports its grammar helpers (validators, normalizers, the mask literal, the value quoter) from `src/config/schema.ts` — the one downward edge ADR-017 allows the domain home, so the grammar lives with the implementation that reads it and cannot drift from the engine.

## Dependency Diagram

```
+--------------------------------------------------------------------+
| entry point: src/index.ts                                          |
| reads config, constructs upstreams, wires the registry,            |
| builds the Hono app, starts the listener                           |
+----------------------------------+---------------------------------+
                                   | constructs and wires
                                   v
+--------------------------------------------------------------------+
| HTTP layer (Hono app): src/httpapi                                 |
| middleware (request logging, error mapping), route mounting;       |
| route handlers: models catalog, completions dispatch               |
+----------------------------------+---------------------------------+
                                   | delegates matched requests
                                   v
+--------------------------------------------------------------------+
| gateway core: src/gateway/router.ts + balancer.ts +               |
| session-directory.ts                                               |
| alias resolution: alias -> healthy balance-selected route ->       |
| upstream; pre-first-byte failure -> next eligible route; minted    |
| session ids survive a rebuild (ADR-024), bindings reset with it    |
+----------------------------------+---------------------------------+
                                   | looks up by upstream id
                                   v
+--------------------------------------------------------------------+
| upstream registry: upstreams/registry.ts                           |
| upstream id -> instance; populated at startup, then written only   |
| by the management CRUD's hot-apply (add/replace/remove, ADR-012);  |
| disposed at shutdown (every instance, in config order)             |
+--------------------------------------------------------------------+
                                   | hands out instances
                                   | (always as the interface)
                                   v
+--------------------------------------------------------------------+
| upstream interface: upstreams/upstream.ts                          |
| the only upstream shape the core and the registry see              |
+--------------------------------------------------------------------+
                                   | implemented by every upstream
                                   v
+--------------------------------------------------------------------+
| upstreams: upstreams/*                                             |
| (src/upstreams/* = 1:1 re-export shims into src)                   |
| one provider dialect per upstream                                  |
| shipped: openai-compatible/ + submodule opencode-free/ (ADR-017)   |
+--------------------------------------------------------------------+
```

## Invariants

Import rules (the dependency contract of the gateway):

Type-only imports (`import type`, type-only re-exports) carry shared vocabulary across layers with no runtime coupling; the numbered rules below govern runtime imports. The production type-only edges: HTTP-layer modules import registry and upstream vocabulary directly from `src/upstreams/*` (the shims over the root `upstreams/` domain), the redacted-view type from `src/config/redact.ts`, the `AuthConfig`/`ClientConfig`/`ModelConfig` vocabulary from `src/config/schema.ts`, and the `ConfigStore` type from `src/config/store.ts` — the one runtime value on these edges is the `RUNTIME_PROBE_BUDGET_MS` constant `handlers/upstreams.ts` imports from `registry.ts` (the probe budget the CRUD shares with startup; a number, no registry behavior); the three runtime values the HTTP layer reaches through the `src/upstreams/` shims are that constant plus two pure helpers: `handlers/completions.ts` imports `findOpenAiMethod` from the `methods.ts` shim (the canonical method-table lookup, ADR-018 — a table read, no upstream behavior) and `handlers/tls-fingerprint.ts` imports `fetchLeafCertificate` from the `tls-pinning.ts` shim (the bare-handshake leaf read behind `POST /api/tls-fingerprint`, ADR-016 — no upstream instance, no credential); `upstreams/upstream.ts` re-exports `UpstreamConfig`/`UpstreamType` from `src/config/schema.ts`; the gateway core re-exports the `UpstreamRegistry` type for the `createApp` signature. One runtime value edge runs from the gateway core into config: `session-directory.ts` imports `DEFAULT_SESSION_IDLE_SECONDS` and `conversation-key.ts` imports `DEFAULT_CONTINUATION_WINDOW_MESSAGES` from `src/config/schema.ts` — the two numbers behind the directory's idle TTL and the derivation's candidate window (values only, no config behavior).

1. Dependencies point strictly downward: entry point → Hono app → gateway core → upstreams. A layer imports only layers below it plus cross-cutting modules; upward imports and import cycles never occur.
2. Only the config domain reads the config file — `load.ts` at startup (through the entry point) and `store.ts` on a management mutation's persist — and only the entry point names concrete upstream classes. Every other layer receives already-constructed instances or interfaces; concrete upstream imports live in exactly one place — the startup wiring in `src/index.ts`.
3. At runtime the Hono app (`src/httpapi/app.ts`) imports the gateway core only — never the registry, an upstream, or the config loader; its registry and config references are the type-only vocabulary above (injected instances arrive from the entry point).
4. The gateway core and the registry reference upstreams exclusively through the upstream interface (`upstreams/upstream.ts`); a concrete upstream name never appears in core code.
5. Upstreams import only upstream-layer modules (the shared interface, sibling helpers such as `upstreams/tls-pinning.ts` and `upstreams/proxy.ts`) and cross-cutting modules (shared types, logging); their config touch is the type-only vocabulary re-export above plus the one downward descriptor edge ADR-017 grants the type folder — a module's `config.ts` imports its grammar helpers (validators, normalizers, the mask literal, the value quoter) from `src/config/schema.ts` — and they never import the HTTP layer, the router, or the registry.
6. The upstream interface sits at the bottom of the graph: at runtime it imports only shared types (its config-vocabulary re-export is type-only), and both the core and the upstreams depend on it.
7. Cross-cutting modules (`src/types.ts`, `src/logging/logger.ts`) are imported by any layer and import no project module except shared types.

Structural invariants:

- The process has exactly one entry point; all wiring happens there.
- The registry is the only holder of upstream instances; it is written at startup and by the management CRUD's hot-apply (add/replace/remove, [ADR-012](../decisions/012-runtime-management-crud.md)), and a completion request only reads it.
- The Hono app is the only layer that maps a thrown error to an HTTP status (`app.onError` → the 502 `upstream_error` envelope) and the only one that answers routing decisions (404/403/503) through the shared mapper; an upstream never throws across the boundary — it synthesizes its own 502/504 `Response` per [gateway-upstream.md](../contracts/gateway-upstream.md#error-propagation).
- The upstream interface is the only upstream shape visible outside the upstreams domain (`upstreams/*` at the repo root, mirrored into `src` by the `src/upstreams/` re-export shims).
- The wire-contract description module (`src/httpapi/openapi.ts`, the `/docs` surface — [ADR-011](../decisions/011-openapi-docs-surface.md)) is a **build-time** HTTP-layer module: the OpenAPI document is compiled from its `OPENAPI_ROUTES` / `ROUTE_DESCRIPTIONS` tables by `generate-openapi.ts` (`bun run apidocs`), the gateway never imports it, and `hono-openapi` + `zod` are devDependencies. The module imports only within the layer (plus its descriptive dependencies) — a wire description never depends on the modules whose behavior it documents (no `config/`, `gateway/`, or `upstreams/` import) — and it stays descriptive: it validates no request and mutates no response. The runtime's one docs module, `docs-shell.ts` (the Swagger UI shell constant), is dependency-free by design, and `app.ts` serves the generated `dist/openapi.json` statically.

## Anti-Patterns

- Importing a concrete upstream inside the router or registry code to "call one provider quickly" — every upstream call goes through the interface and every lookup goes through the registry; a hardcoded upstream breaks alias routing.
- Passing the whole config object down into the router or upstreams — each component receives only its own slice (its upstream entry, its log level); global config knowledge couples every layer to the config schema.
- Putting provider-specific fixups (header renames, body massaging, credential header format) into the router — the router stays provider-agnostic; dialects live in upstreams.
- Mounting provider-specific routes directly on the Hono app (`app.route("/acme", ...)`) — clients keep a single OpenAI surface; provider selection happens only via the model alias.
- Upstreams importing Hono types or client-facing helpers — upstreams face the provider, not the client.
- Making decisions in the entry point beyond wiring (choosing an upstream per request, rewriting model lists) — the entry point constructs and starts; it does not serve requests.
- A registry mutated by a completion request (upstreams registered lazily per request) — upstreams exist from startup on, and only the management CRUD's hot-apply changes the set.
