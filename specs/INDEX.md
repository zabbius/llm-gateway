# INDEX

Navigation for the specification system. One glance to find the right document for a task; formats and update rules live in [META.md](./META.md).

## Task → Spec

| Task | Read first | Also relevant |
| ---- | ---------- | ------------- |
| Start working on the project (understand the system) | [architecture/layers.md](./architecture/layers.md), [architecture/data-flow.md](./architecture/data-flow.md) | [META.md](./META.md), this INDEX |
| Add an upstream for a NEW provider type | [domains/upstreams/README.md](./domains/upstreams/README.md), [domains/upstreams/upstream-contract.md](./domains/upstreams/upstream-contract.md) | [contracts/gateway-upstream.md](./contracts/gateway-upstream.md), [decisions/001-upstream-per-provider-type.md](./decisions/001-upstream-per-provider-type.md), [decisions/008-alias-table-routing.md](./decisions/008-alias-table-routing.md), [decisions/018-per-type-upstream-configs.md](./decisions/018-per-type-upstream-configs.md) (the type's config grammar: descriptor + module bundle entry), [domains/configuration.md](./domains/configuration.md) |
| Add a connection of an EXISTING type (e.g. another OpenAI-compatible provider) | [domains/upstreams/openai-compatible.md](./domains/upstreams/openai-compatible.md) | [domains/configuration.md](./domains/configuration.md), [contracts/gateway-upstream.md](./contracts/gateway-upstream.md) |
| Pin a self-signed / internal-PKI upstream (TLS `tlsFingerprint`) | [decisions/004-per-upstream-tls-pinning.md](./decisions/004-per-upstream-tls-pinning.md) | [domains/upstreams/openai-compatible.md](./domains/upstreams/openai-compatible.md), [domains/configuration.md](./domains/configuration.md), `tools/tls-fingerprint.ts` |
| Fill or clear an upstream's TLS pin from the SPA (the editor's Get affordance, the `POST /api/tls-fingerprint` probe, empty-means-clear) | [decisions/017-management-tls-fingerprint-probe.md](./decisions/017-management-tls-fingerprint-probe.md) | [contracts/gateway-management.md](./contracts/gateway-management.md) (the probe route, the write-body grammar), [domains/frontend.md](./domains/frontend.md) (the Upstreams editor), [decisions/004-per-upstream-tls-pinning.md](./decisions/004-per-upstream-tls-pinning.md), [decisions/016-uniform-optional-value-write-policy.md](./decisions/016-uniform-optional-value-write-policy.md) (the clear signal) |
| Route one upstream through an outbound proxy (`proxy`) | [decisions/015-per-upstream-outbound-proxy.md](./decisions/015-per-upstream-outbound-proxy.md) | [domains/configuration.md](./domains/configuration.md) (`proxy` grammar), [domains/upstreams/openai-compatible.md](./domains/upstreams/openai-compatible.md), [contracts/gateway-upstream.md](./contracts/gateway-upstream.md) |
| Change the routing scheme (model aliases, per-client ACL, dispatch) | [domains/routing.md](./domains/routing.md), [decisions/008-alias-table-routing.md](./decisions/008-alias-table-routing.md) | [contracts/client-gateway.md](./contracts/client-gateway.md), [architecture/data-flow.md](./architecture/data-flow.md), [domains/configuration.md](./domains/configuration.md) (`models` schema), [decisions/019-full-openai-method-surface.md](./decisions/019-full-openai-method-surface.md) (the adopted method set the dispatch serves, ADR-019) |
| Change balancing, route health, or session affinity (strategies, weights, priority tiers, error cooldowns, failover, cooldowns, 503 semantics, session ids/bindings — explicit (`X-Session-Id`, `user`) or the session directory's minted id for a keyless dialog) | [domains/load-balancing.md](./domains/load-balancing.md), [decisions/025-persistent-derived-session-ids.md](./decisions/025-persistent-derived-session-ids.md) (the session directory — `src/gateway/session-directory.ts` — and the exact-key bindings; supersedes ADR-009) | [domains/routing.md](./domains/routing.md), [architecture/data-flow.md](./architecture/data-flow.md), [contracts/client-gateway.md](./contracts/client-gateway.md) (the 503 envelope, the session-affinity keys: `X-Session-Id`, `user`, the directory-derived session id), [domains/configuration.md](./domains/configuration.md) (`balance` grammar, the `affinity` block — idle TTL, continuation window), [decisions/020-priority-balance-error-cooldown.md](./decisions/020-priority-balance-error-cooldown.md) (the priority strategy, the per-route error cooldown — ADR-020) |
| Change the per-alias retry policy (the `models[].retry` block — repeat routing passes above failover, the fixed interval) | [decisions/021-model-retry-policy.md](./decisions/021-model-retry-policy.md) (ADR-021) | [domains/configuration.md](./domains/configuration.md) (the `retry` grammar), [domains/load-balancing.md](./domains/load-balancing.md) (the repeat pass above the failover loop), [domains/routing.md](./domains/routing.md) (the dispatch repeat pass), [contracts/client-gateway.md](./contracts/client-gateway.md) (the timing caveat), [domains/frontend.md](./domains/frontend.md) (the SPA editor fields) |
| Change the client-facing OpenAI surface (endpoints, error envelope, model list shape) | [contracts/client-gateway.md](./contracts/client-gateway.md) | [domains/routing.md](./domains/routing.md), [architecture/data-flow.md](./architecture/data-flow.md), [decisions/005-gateway-surface-namespace.md](./decisions/005-gateway-surface-namespace.md) (surface namespace), [decisions/019-full-openai-method-surface.md](./decisions/019-full-openai-method-surface.md) (the canonical method table, ADR-019) |
| Add or change a management endpoint (`/api/*`: the status probe, the runtime CRUD over upstreams/models/clients, the live model listing with its `discover=1` swap) | [contracts/gateway-management.md](./contracts/gateway-management.md) | [decisions/005-gateway-surface-namespace.md](./decisions/005-gateway-surface-namespace.md), [decisions/010-management-live-model-listing.md](./decisions/010-management-live-model-listing.md), [decisions/013-runtime-management-crud.md](./decisions/013-runtime-management-crud.md) (runtime CRUD, the mutation ADR), [architecture/data-flow.md](./architecture/data-flow.md) (the startup mount, the mutation lifecycle), [contracts/client-gateway.md](./contracts/client-gateway.md) (shared error envelope), [architecture/security-model.md](./architecture/security-model.md) (credential masking, the atomic persist), [decisions/016-uniform-optional-value-write-policy.md](./decisions/016-uniform-optional-value-write-policy.md) (the keep / clear / reject grammar for `apiKey` / `tlsFingerprint` / `proxy` on every write body), [decisions/017-management-tls-fingerprint-probe.md](./decisions/017-management-tls-fingerprint-probe.md) (the fingerprint probe — the third sanctioned request-time contact), [decisions/024-spa-cascade-delete.md](./decisions/024-spa-cascade-delete.md) (the SPA-side cascade delete — the boundary stays cascade-free) |
| Change the machine-readable API documentation (`/docs`: the OpenAPI document `GET /docs/openapi.json` served from the build-time artifact `dist/openapi.json`, the Swagger UI shell `GET /docs`, `bun run apidocs` + `src/httpapi/openapi.ts`) | [domains/api-docs.md](./domains/api-docs.md), [decisions/012-openapi-docs-surface.md](./decisions/012-openapi-docs-surface.md) | [contracts/client-gateway.md](./contracts/client-gateway.md), [contracts/gateway-management.md](./contracts/gateway-management.md) (the mirrored contracts), [decisions/005-gateway-surface-namespace.md](./decisions/005-gateway-surface-namespace.md) (namespace scheme), [architecture/layers.md](./architecture/layers.md) (httpapi ownership) |
| Work on alias model metadata (detectors, the listing's `discover=1` swap, aggregation, `meta`) | [domains/model-metadata.md](./domains/model-metadata.md), [decisions/011-alias-model-metadata.md](./decisions/011-alias-model-metadata.md) | [domains/routing.md](./domains/routing.md) ("Alias metadata"), [contracts/gateway-management.md](./contracts/gateway-management.md) (the managed entries' `meta`, the `discover=1` swap, the CRUD probes), [contracts/client-gateway.md](./contracts/client-gateway.md) (catalog metadata fields), [domains/configuration.md](./domains/configuration.md) (`limits` schema), [domains/upstreams/openai-compatible.md](./domains/upstreams/openai-compatible.md) (two-leg probe) |
| Add or change gateway auth (login, sessions, password hashing, client Bearer keys) | [decisions/007-gateway-auth.md](./decisions/007-gateway-auth.md), [architecture/security-model.md](./architecture/security-model.md) | [contracts/gateway-management.md](./contracts/gateway-management.md) (session gate, auth actions), [contracts/client-gateway.md](./contracts/client-gateway.md) (client Bearer gate on `/llm/v1/*`), [domains/configuration.md](./domains/configuration.md) (`auth` + `clients` schema), [domains/frontend.md](./domains/frontend.md) (SPA login flow), `tools/hash-password.ts` |
| Change upstream interaction (paths, headers, timeouts, retries) | [contracts/gateway-upstream.md](./contracts/gateway-upstream.md) | [domains/upstreams/upstream-contract.md](./domains/upstreams/upstream-contract.md), [domains/upstreams/openai-compatible.md](./domains/upstreams/openai-compatible.md) |
| Change the config file schema (add a field, new upstream type fields) | [domains/configuration.md](./domains/configuration.md) | [config.example.json](../config.example.json) (keep in sync — enforced by test), [architecture/data-flow.md](./architecture/data-flow.md) (startup), [contracts/gateway-upstream.md](./contracts/gateway-upstream.md) (upstream entries), [decisions/016-uniform-optional-value-write-policy.md](./decisions/016-uniform-optional-value-write-policy.md) (whitespace-only `apiKey` / `tlsFingerprint` / `proxy` is a startup problem), [decisions/018-per-type-upstream-configs.md](./decisions/018-per-type-upstream-configs.md) (per-type fields are descriptor work in the type's module, not schema edits) |
| Serve the gateway over TLS, or change listener options (address, TLS) | [decisions/006-tls-listener-server-block.md](./decisions/006-tls-listener-server-block.md) | [domains/configuration.md](./domains/configuration.md) (`server` schema), [architecture/data-flow.md](./architecture/data-flow.md) (PEM read before bind), [architecture/security-model.md](./architecture/security-model.md) (TLS ≠ authentication), `tools/generate-tls-cert.sh` |
| Change log levels or logging behavior | [domains/observability.md](./domains/observability.md), [decisions/003-pino-stderr-logging.md](./decisions/003-pino-stderr-logging.md) | [domains/configuration.md](./domains/configuration.md) (`logLevel`) |
| Change the startup / wiring sequence | [architecture/data-flow.md](./architecture/data-flow.md), [architecture/layers.md](./architecture/layers.md) | [domains/configuration.md](./domains/configuration.md) |
| Touch credentials, key handling, or log redaction | [architecture/security-model.md](./architecture/security-model.md) | [domains/observability.md](./domains/observability.md), [contracts/gateway-upstream.md](./contracts/gateway-upstream.md) (Authorization policy) |
| Work on the frontend (SPA) | [domains/frontend.md](./domains/frontend.md) | [decisions/005-gateway-surface-namespace.md](./decisions/005-gateway-surface-namespace.md) (`/ui/*` mount, client-side routing), [decisions/014-adopt-react-bootstrap.md](./decisions/014-adopt-react-bootstrap.md) (the `react-bootstrap` component layer), [contracts/gateway-management.md](./contracts/gateway-management.md) (the management API the UI consumes) |
| Decide whether a change needs an ADR, or record one | [META.md](./META.md) (Update Protocol → ADR bar) | [decisions/_template.md](./decisions/_template.md), existing ADRs in `decisions/` |
| Write or edit code (comment classification, de-duplication passes) | [CODING_STANDARDS.md](./CODING_STANDARDS.md), [decisions/022-comment-policy.md](./decisions/022-comment-policy.md) | [META.md](./META.md) (update rules), this INDEX |
| Create or restructure a spec document | [META.md](./META.md) (formats, update rules) | this INDEX (keep the listing current) |

## Layer Dependency Graph

Condensed from [architecture/layers.md](./architecture/layers.md) — the authoritative diagram with planned source paths. Dependencies point strictly downward; no layer imports upward, and no import cycles exist.

```
+------------------------------------------------------------------+
| entry point                                                      |
| reads config, constructs upstreams, wires the registry,          |
| builds the app, starts the listener                              |
+--------------------------------+---------------------------------+
                                 | constructs and wires
                                 v
+------------------------------------------------------------------+
| HTTP layer (Hono app)                                            |
| middleware (request logging, error mapping), route mounting,     |
| route handlers: models catalog, method dispatch (ADR-019)        |
+--------------------------------+---------------------------------+
                                 | delegates matched requests
                                 v
+------------------------------------------------------------------+
| gateway core                                                     |
| alias routing: alias -> balance-selected route -> upstream;      |
| the session directory (ADR-025, src/gateway/session-directory.ts)|
| beside the table: minted session ids survive a rebuild while its |
| route bindings reset                                             |
+--------------------------------+---------------------------------+
                                 | looks up by upstream id
                                 v
+------------------------------------------------------------------+
| upstream registry                                                |
| upstream id -> instance; populated at startup, then written only |
| by the management CRUD's hot-apply (add/replace/remove, ADR-013) |
+--------------------------------+---------------------------------+
                                 | hands out instances
                                 | (always as the interface)
                                 v
+------------------------------------------------------------------+
| upstream interface                                               |
| the only upstream shape the core and the registry see            |
+--------------------------------+---------------------------------+
                                 | implemented by every upstream
                                 v
+------------------------------------------------------------------+
| upstreams                                                        |
| one provider dialect per upstream;                               |
| shipped: openai-compatible + submodule opencode-free             |
+------------------------------------------------------------------+

Cross-cutting (importable by every layer, import nothing but shared types):
shared protocol types, leveled logging (pino to stderr).
```

Related cross-layer boundaries: [contracts/client-gateway.md](./contracts/client-gateway.md) (client ↔ gateway) and [contracts/gateway-upstream.md](./contracts/gateway-upstream.md) (gateway ↔ provider upstream).

## File Listing

```
specs/
├── META.md                                      spec formats and update rules
├── CODING_STANDARDS.md                          coding standards: the comment policy (the A–D classifier, manifest-first de-duplication passes), adopted by ADR-022
├── INDEX.md                                     this file
│
├── architecture/
│   ├── layers.md                                layer hierarchy, import rules, responsibilities
│   ├── data-flow.md                             startup and per-request lifecycle, failure exits
│   └── security-model.md                        trust boundaries, key storage, log redaction
│
├── domains/
│   ├── upstreams/
│   │   ├── README.md                            upstream domain overview
│   │   ├── upstream-contract.md                 the Upstream interface, connect → serve → dispose lifecycle
│   │   └── openai-compatible.md                 MVP upstream: pure proxy to an OpenAI-compatible provider API
│   ├── routing.md                               alias routing, client-scoped model catalog, dispatch, startup route inventory
│   ├── load-balancing.md                        per-alias route selection strategies, in-memory route health, session affinity, failover
│   ├── model-metadata.md                        per-alias limits/capabilities: the detector field contract (c0wrk port), aggregation, surface shapes, the listing's `discover=1` swap and the CRUD probes' seed/clear
│   ├── configuration.md                         config file location, JSON schema, startup validation, the runtime store's write-back (ADR-013)
│   ├── observability.md                         leveled pino logging to stderr
│   ├── frontend.md                              SPA shell (React + Bootstrap via react-bootstrap), /ui/* client-side routing + management sections
│   └── api-docs.md                              the /docs documentation surface: build-time OpenAPI artifact + Swagger UI shell, wire-schema module
│
├── contracts/
│   ├── client-gateway.md                        HTTP client <-> gateway (OpenAI protocol)
│   ├── gateway-management.md                    management API <-> operators/SPA (the mutation-capable /api/*: reads, the runtime CRUD write-back, the live upstream facilities)
│   └── gateway-upstream.md                      gateway upstreams <-> upstream provider APIs
│
└── decisions/
    ├── _template.md                                ADR template
    ├── 001-upstream-per-provider-type.md           upstream per provider connection, common interface
    ├── 002-hono-http-framework.md                  Hono on Bun, edge-only handlers
    ├── 003-pino-stderr-logging.md                  pino, JSON lines to stderr, no file logger
    ├── 004-per-upstream-tls-pinning.md             per-upstream TLS SPKI pinning via `tlsFingerprint`
    ├── 005-gateway-surface-namespace.md            surface namespace: LLM /llm/v1, management /api, SPA /ui
    ├── 006-tls-listener-server-block.md            listener under a `server` block, explicit TLS
    ├── 007-gateway-auth.md                         gateway auth: one stage, two credential classes — cookie sessions for the management surface, client Bearer keys for the LLM surface (ADR-007)
    ├── 008-alias-table-routing.md                  model id = configured alias, per-client ACL, balance
    ├── 009-session-affinity.md                     session affinity on the completion surface: key priority (explicit + derived), binding lifecycle — superseded by ADR-025
    ├── 010-management-live-model-listing.md        operator-triggered live model listing, `discover=1` folds the metadata swap in (ADR-010)
    ├── 011-alias-model-metadata.md                 alias model metadata: c0wrk detector port, discovery at start + on demand, min-rule limits, capability-AND (ADR-011)
    ├── 012-openapi-docs-surface.md                 the /docs documentation surface: build-time-generated OpenAPI artifact + Swagger UI shell, ungated static metadata (ADR-012)
    ├── 013-runtime-management-crud.md              runtime management CRUD on /api: config.json write-back (tmp + atomic rename), hot apply, `meta` on the models read, the mutation ADR (ADR-013)
    ├── 014-adopt-react-bootstrap.md                react-bootstrap as the SPA's component layer over the Bootstrap CSS, the shared ConfirmModal (ADR-014)
    ├── 015-per-upstream-outbound-proxy.md          per-upstream outbound proxy: the optional `proxy` field (http:/socks5: URL, explicit port, no userinfo), Bun 1.4.5 fetch facts (ADR-015)
    ├── 016-uniform-optional-value-write-policy.md  the uniform keep / clear / reject grammar for `apiKey` / `tlsFingerprint` / `proxy` on the file and the wire — absent / `null` / `""` = no value, whitespace-only refused, a required credential cannot be cleared (ADR-016)
    ├── 017-management-tls-fingerprint-probe.md     the TLS fingerprint probe `POST /api/tls-fingerprint` — bare handshake, https-only, direct; the pin served verbatim, empty-means-clear (ADR-017)
    ├── 018-per-type-upstream-configs.md            per-type upstream configs: `GatewayUpstreamModule` bundles ({ type, descriptor, factory }), the config engine + descriptor field classes, descriptor-projected masking, root `upstreams/` domain with src shims, submodule mount → shim → register (ADR-018)
    ├── 019-full-openai-method-surface.md           the canonical method surface: the completion pair through the shared pipeline — the method table (`upstreams/methods.ts`), SSE semantics (no injected stream:false, no parsed SSE), catalog-only `GET /models/{alias}` (ADR-019)
    ├── 020-priority-balance-error-cooldown.md      the priority balance strategy (tier order, config-order ties) and the per-route `errorCooldownSeconds` — first-failure mark including quota refusals, half-open recovery (ADR-020)
    ├── 021-model-retry-policy.md                   per-model routing-retry policy: the optional `models[].retry` block (`retries` 1–10 repeat routing passes after the first, `intervalMs` 0–60000 fixed pause before each repeat pass), absent block = feature off; accepted — FILE grammar, management surface and the dispatch repeat pass (error-ending passes only, servable answers final) all landed (ADR-021)
    ├── 022-comment-policy.md                       the coding standards document and its comment policy: the A–D classifier, the manifest-first pass mechanics, scope over `src/`, `upstreams/` and `web/src/` (ADR-022)
    ├── 023-upstream-response-contract.md           the upstream response boundary: `forward()` returns the domain's own `ProxyResponse` (status/headers/body stream), the dispatch's HTTP edge is the only platform-`Response` construction (ADR-023)
    ├── 024-spa-cascade-delete.md                   the SPA-side cascade delete: the management API stays cascade-free (409 resource_in_use), the SPA previews a client-built plan and runs an ordered chain of ordinary CRUD steps after the operator confirms — the confirm re-checking the snapshot before it runs (ADR-024)
    └── 025-persistent-derived-session-ids.md       persistent derived session ids: the in-memory session directory (minted `sid:` ids, digest index, `affinity` idle TTL + continuation window), the exact-key balancer bindings, rebuild-surviving identities (ADR-025, supersedes ADR-009)
```

All 41 spec files (3 architecture + 10 domain + 3 contracts + 25 ADRs) are listed above, alongside META.md, this INDEX, and the ADR template. After adding or removing a spec file, update this listing — see [META.md](./META.md), Update Protocol.
