# Routing

## Purpose

Maps OpenAI-protocol requests onto configured model aliases and, through them, onto the upstream registry. The LLM surface mounts at `/llm/v1/*` (namespace: [ADR-005](../decisions/005-gateway-surface-namespace.md)); the model namespace is the config's alias table ([ADR-008](../decisions/008-alias-table-routing.md)): a client model id is a `models[].alias`, balanced across the entry's routes by its `balance.strategy` with per-route health tracking ([load-balancing.md](./load-balancing.md)); `GET /llm/v1/models` serves the gateway's own alias catalog (entries ascending by alias `id`), scoped to the authenticated client, with `GET /llm/v1/models/:alias` retrieving one entry of it; the canonical method table's endpoints ([ADR-018](../decisions/018-full-openai-method-surface.md)) dispatch as pure pass-through — JSON bodies re-serialized per attempt with the rewritten `model`. At startup — after the registry's probes resolve — every configured route is cross-checked against the upstreams' retained startup catalogs (the route inventory below); findings warn and never abort startup, and the verdicts stay log-only startup facts. The table itself is built through a rebuildable holder: a runtime models mutation ([ADR-012](../decisions/012-runtime-management-crud.md)) constructs a fresh build over the freshly persisted block and atomically swaps it in — the next request resolves the new state without a restart, in-flight requests complete against the build that dispatched them, and the rebuild's fresh balancer starts from neutral health and empty session affinity. Alongside dispatch, the routing domain aggregates client-facing model metadata: each alias's raw upstream listings and its manual `limits` fold into one `AliasMetadata` record (the Alias metadata section below); the aggregate projects onto the client surface as the alias catalog entry's optional `limit` / `capabilities` / `modalities` fields and onto the management surface as the `meta` key of every `GET /api/models` entry ([gateway-management.md](../contracts/gateway-management.md)).

## Key Files

- `src/gateway/router.ts` — the alias table (`createRoutingTable`: alias → usable routes → balance- and health-selected route, plus the per-alias retry-policy lookup (`retryPolicy`, [ADR-020](../decisions/020-model-retry-policy.md))) and the rebuildable holder (`createRebuildableRoutingTable`: the stable table object the handlers capture; `rebuild(models)` swaps a fresh build in atomically — [ADR-012](../decisions/012-runtime-management-crud.md)), plus the per-client ACL helper (`clientMayUse`)
- `src/gateway/balancer.ts` — the route balancer the table wraps: strategies, selection, per-route health, failure classification
- `src/gateway/crosscheck.ts` — the pure route-inventory cross-check (`crossCheckRoutes`: every configured route vs the retained startup catalogs → matched / missing / unknown)
- `src/gateway/modelmetadata.ts` — the first-wins detector chain over one raw listing entry (LM Studio → aggregator → OpenAI-standard; `0 == undeclared`)
- `src/gateway/metastore.ts` — the per-upstream metadata store (`MetadataStore`: seed from the startup probes, wholesale replacement on a successful discovery, retain-last-good on a failed one)
- `src/gateway/aliasmeta.ts` — the pure alias-metadata builder (`buildAliasMetadata`: per-route detection, element-wise minimum with the manual `limits`, strict capability AND)
- `src/httpapi/handlers/models.ts` — `GET /llm/v1/models` alias-catalog handler and its `GET /llm/v1/models/:alias` single-entry retrieval (the same entry construction and projection; the 404/403 pair in the dispatch's order)
- `src/httpapi/handlers/completions.ts` — the canonical method table's dispatch handlers ([ADR-018](../decisions/018-full-openai-method-surface.md)): `POST /llm/v1/chat/completions` and `POST /llm/v1/completions` — one shared resolution path and failover loop, the forwarded upstream `path` taken from the table (`upstreams/methods.ts`), and the ADR-020 routing-pass retry wrapped around the loop (the per-request `retryPolicy` read, the `intervalMs` pause through the injected `sleep`, raced against the client's disconnect — an aborted request ends the schedule, the unsent failure body cancelled once a repeat pass is actually scheduled)
- `src/httpapi/handlers/model-aliases.ts` — the management models CRUD ([ADR-012](../decisions/012-runtime-management-crud.md)): the store's validate → persist → apply, then `rebuild(models)` over the freshly persisted block

## Core Types

The types this domain describes live with their implementations and are
compiler-checked: the routing table and its rebuildable holder
(`createRoutingTable`, `createRebuildableRoutingTable`, `clientMayUse`) in
`src/gateway/router.ts`; the balancer surface (`RouteSelection`,
`RouteBalancer`, `routeId` = `alias|upstream|model`, the health thresholds)
in `src/gateway/balancer.ts`; the route inventory (`RouteHealthEntry`,
`crossCheckRoutes`) in `src/gateway/crosscheck.ts`; the metadata types
(`AliasMetadata`, `MetadataStore`, `detectModelMetadata`) in
`src/gateway/aliasmeta.ts` / `metastore.ts` / `modelmetadata.ts`; the
gateway error envelope in `src/httpapi/errors.ts` — its normative
status/type/code table is [client-gateway.md](../contracts/client-gateway.md)
"Error Propagation". `router.test.ts`, `balancer.test.ts`,
`crosscheck.test.ts`, `aliasmeta.test.ts` and `modelmetadata.test.ts`
enforce the behavior.

Alias metadata types:


Resolution rules:

- alias is not configured → `404` `model_not_found`;
- alias is configured but not in the authenticated client's `clients[].models` → `403` (`invalid_request_error`, `param: "model"`, no code) — existence and permission are different answers ([ADR-008](../decisions/008-alias-table-routing.md));
- no `clients` block → no ACL: `clientMayUse(undefined, alias)` is true for every configured alias. Whether a request reaches that check unauthenticated is the gate's question, not the ACL's: with the runtime configuration store wired (every production start) the client gate mounts even over an empty registry and answers `401` fail-closed until the CRUD creates the first client ([ADR-012](../decisions/012-runtime-management-crud.md)); only a store-less embedding with no `clients` block serves the surface ungated ([ADR-007](../decisions/007-gateway-auth.md));
- route selection follows the entry's `balance.strategy` restricted to healthy routes ([load-balancing.md](./load-balancing.md)): `round-robin` rotates the routes in config order; `weighted-round-robin` rotates a weight-expanded schedule (each route appears `weight` times — proportional over every full cycle, deterministic within it); a route opened by consecutive pre-first-byte failures is skipped for its cooldown, then retried once as a half-open probe; a request carrying a session-affinity key (`X-Session-Id` header, else `user`, else the session directory's minted id for a keyless chat dialog — [ADR-024](../decisions/024-persistent-derived-session-ids.md)) is served by its bound route first, falling back to the strategy when that route is ineligible;
- a pre-first-byte upstream failure (synthesized 502/504/502-TLS/502-proxy, relayed 5xx, relayed 429) marks the route and the dispatch advances to the entry's next eligible route; failover exhausted within the request relays the last upstream failure unchanged, and an alias whose every route is open answers `503` `upstream_unavailable` without any upstream contact ([load-balancing.md](./load-balancing.md)); when the alias carries a `retry` block ([ADR-020](../decisions/020-model-retry-policy.md)), such an error-ending pass is repeated — after the fixed `intervalMs` pause — up to `retries` times, each pass re-running selection, health and failover exactly like a new request, and only the accumulated error of the last pass reaches the client ([load-balancing.md](./load-balancing.md));
- upstream unreachable / timed out → `504` `upstream_timeout` (the `opencode-free` relay splits a socket death before the first byte into `upstream_connection_error`); a non-JSON upstream error body → `502` `upstream_error`; a TLS verification failure on a pinned upstream → `502` `upstream_tls_error` ([ADR-004](../decisions/004-per-upstream-tls-pinning.md)); the upstream's configured proxy refusing or failing the connection → `502` `upstream_proxy_error` ([ADR-014](../decisions/014-per-upstream-outbound-proxy.md)) — all synthesized by the upstream as a `Response` (`forward()` never rejects; specs/contracts/gateway-upstream.md). An unexpected rejection maps through the app's error middleware to a `502` `api_error` envelope;
- whether the upstream knows the selected route's model name is the upstream's verdict — the route's model text is forwarded verbatim and the upstream answer relayed unchanged.

Endpoint map:

| Endpoint | Handling |
| -------- | -------- |
| `GET /llm/v1/models` | catalog: routing-table aliases (client-scoped when a clients block is configured) → `{ id, object: "model", created: <process start epoch>, owned_by: "llm-gateway" }` per alias, plus the metadata projection (Alias metadata below) where the alias's aggregate knows a dimension → `{ "object": "list", "data": [...] }` — no upstream contact |
| `GET /llm/v1/models/:alias` | single-entry retrieval from that catalog: `routes(:alias)` → `404 model_not_found` when null → ACL check → `403` when the authenticated client may not address it (existence ≠ permission, ADR-008) → the catalog entry — the exact list item, projection included — serialized on its own; every outcome answered from memory, no upstream contact |
| `POST /llm/v1/chat/completions` | `routes(body.model)` (404 when null) → ACL check → the routing passes ([load-balancing.md](./load-balancing.md)): the failover loop — `select` → `upstream.forward({ path: "chat/completions", … })` with `body.model` = the route's model, advancing on pre-first-byte failures; every route open → `503 upstream_unavailable` — and, when the alias's `retry` block is set (ADR-020), an error-ending pass repeats after the `intervalMs` pause (up to `retries` + 1 passes; a servable answer is final) |
| `POST /llm/v1/completions` | same as chat/completions with `path: "completions"` |
| `POST` / `PUT` / `DELETE` on `/api/models` (management CRUD) | the store's validate → persist → apply ([ADR-012](../decisions/012-runtime-management-crud.md) D1), then `rebuild(models)` over the freshly persisted block — the new/changed/deleted alias is visible to the catalog and the dispatch on the very next request; a referenced delete answers `409 resource_in_use` before anything moves ([gateway-management.md](../contracts/gateway-management.md)) |

## Alias metadata

One alias's client-facing metadata is aggregated, not stored: every route's raw upstream listing entry (matched in the upstream's snapshot by provider-native model id) runs through the detector chain, and the route results fold with the entry's manual `limits` into one `AliasMetadata`. The build is pure and read-only — it consumes the store's current slice, contacts no upstream, and freezes its output. The dedicated domain doc [model-metadata.md](./model-metadata.md) carries the normative detail: the detector field contract (1:1 with the c0wrk chain, [ADR-010](../decisions/010-alias-model-metadata.md)), the surface shapes, and the discovery endpoint contract.

Discovery model (where the snapshots come from):

- at startup, after the registry's probes resolve, every ok probe's retained catalog seeds that upstream's snapshot (discovery at start); failed probes — and ok probes whose upstream retains no catalog — seed nothing;
- the operator refreshes one upstream's snapshot on demand through the live listing's `discover=1` query parameter — `GET /api/upstreams/:id/models?discover=1`, one `listModels()` within the startup probe budget, no retries ([ADR-009](../decisions/009-management-live-model-listing.md); [gateway-management.md](../contracts/gateway-management.md)): a success swaps the slice wholesale before the answer, a failure or expired budget leaves the last good snapshot serving (retain-last-good) and surfaces as the listing's `502` envelope;
- the management CRUD's upstream writes keep the slices honest without an operator round: a create/update whose blocking probe succeeded with a retained catalog seeds the fresh slice; anything else — a failed probe, no retained catalog, a delete — clears it ([ADR-012](../decisions/012-runtime-management-crud.md) D8);
- an on-demand refresh replaces an upstream's snapshot wholesale when it succeeds; an empty listing is a fact, not a failure ("provider lists zero models"); a failed refresh never touches the store: the last good snapshot keeps serving, so a broken re-discovery cannot degrade alias metadata.

Aggregation rules per alias:

- limits — `contextWindow` / `outputLimit` are the element-wise minimum over the routes that declared the dimension, then the minimum with the entry's manual `limits` value when one is configured: the alias can land on any route, so its budget is the smallest budget any route can serve;
- capabilities — the strict AND: a flag is true only when every route declared it true; one route without a full capabilities declaration — or without any metadata at all — leaves the alias's capabilities undeclared. When every route fully declares, the AND is authoritative and false flags are emitted as false;
- an alias with not a single known dimension gets no entry at all — absent means unknown, never a fabricated zero or an all-false block.

Client-facing projection (where the aggregate surfaces — both folds run per request, read-only, no upstream contact):

- the alias catalog (`GET /llm/v1/models` and its single-entry retrieval `GET /llm/v1/models/:alias`, `src/httpapi/handlers/models.ts`): an entry whose alias has a known context window gains `limit: { context, output }` — `context` positive, `output` `0` when the output limit is not declared (the c0wrk wire contract's "0 == undeclared"); the `capabilities` (`tools.supported` ← tool-call flag, `reasoning.supported` ← reasoning flag, `temperature` verbatim) + `modalities` (`input`: `["text"]`, plus `"image/png"` when image input is declared) pair appears only on the full four-flag declaration the strict AND yields. An alias without any known metadata serializes byte-for-byte as the bare four-key OpenAI entry ([client-gateway.md](../contracts/client-gateway.md));
- the management surface (`GET /api/models` and its single-entry read, `src/httpapi/handlers/model-aliases.ts`): every managed alias entry carries `meta` — `{ contextWindow, outputLimit, capabilities }` with JSON `null` where the aggregate is unknown and the strict-AND four-flag object verbatim where it is declared ([gateway-management.md](../contracts/gateway-management.md));
- both folds read the store's *current* slice against the store's current `models` block — a successful `discover=1` listing (or a CRUD write whose blocking probe retained a catalog) is visible on the next read; a failed one changes nothing (retain-last-good).

```
store.seed(registry.status())                    (startup, after the probes resolve)
  └ ok probe with a retained catalog → the upstream's initial snapshot
GET /api/upstreams/:id/models?discover=1 ── success ── set(id, listing) → wholesale swap (frozen)
                                        └── failed ─── store untouched (retain-last-good)
upstream CRUD write ── probe ok + retained catalog ── set(id, catalog)
                 └── otherwise (failed probe, delete) ── clear(id)
buildAliasMetadata(models, store)                (pure, frozen output)
  └ per route: detectModelMetadata(entry in store.entries(route.upstream))
      ├ limits: element-wise min over declaring routes → min with the manual limits
      ├ capabilities: strict AND — a flag true only when every route declared true
      └ no known dimension → no entry for the alias
```

## Flow

Dispatch on `/llm/v1/chat/completions` — the one shared dispatch behind every canonical-table model-scoped method (ADR-018); only the client path, the forwarded upstream path and the body kind differ (alias `gpt-4o-fast` → route `openai`/`gpt-4o-mini`, round-robin selected):

```
Client                          Gateway                                   Upstream
  │ POST /llm/v1/chat/completions  │                                         │
  │ { "model": "gpt-4o-fast" }     │                                         │
  │───────────────────────────────►│ parse body                              │
  │                                │ table.routes("gpt-4o-fast") — else 404  │
  │                                │ clientMayUse(client, alias) — else 403  │
  │                                │ failover loop (load-balancing.md):      │
  │                                │   table.select("gpt-4o-fast", tried,    │
  │                                │     affinityKey) — session affinity     │
  │                                │     (ADR-024) picks first               │
  │                                │     ├ balance strategy picks the route  │
  │                                │     │  among healthy ones               │
  │                                │     └ route → upstream "openai",        │
  │                                │       upstreamModel "gpt-4o-mini"       │
  │                                │ body.model := "gpt-4o-mini"             │
  │                                │ upstream.forward("chat/completions") ───►│
  │                                │◄──────── response / SSE stream ─────────│
  │                                │ pre-first-byte failure (5xx/429)?       │
  │                                │   mark route, try next eligible route   │
  │◄─── relayed unchanged ─────────│ everything open → 503 upstream_unavailable
```

Alias catalog on `GET /llm/v1/models`:

```
client ── GET /llm/v1/models ──► gateway
gateway   table.aliases() (config order — the handler sorts the answer ascending by alias `id`)
            └ client authenticated? → keep only aliases in its clients[].models
          every kept alias → { id: alias, object: "model",
                               created: <process start epoch>,
                               owned_by: "llm-gateway" }
          + buildAliasMetadata(models, store).get(alias) → limit / capabilities /
            modalities, present only where the aggregate knows (per-request fold,
            no upstream contact; absent metadata → exactly the four base keys)
client ◀─ { "object": "list", "data": [...] }   (no upstream contact — cannot degrade)
```

Startup route inventory (runs once in the entry point, after the registry's probes resolve and before the listener binds — step [5b] of the startup flow in [data-flow.md](../architecture/data-flow.md)):

```
registry.create() ──► probe outcomes frozen (each ok probe carries its retained catalog)
gateway   crossCheckRoutes(models, registry.status())     (pure, frozen inputs)
            └ per route {alias → upstream/model}:
                catalog lists the model    → "matched"
                catalog lacks the model    → "missing" → one warn line per route
                no catalog to compare against → "unknown" → silent (the upstream's
                                            single probe warning already covers it)
gateway   info line: route counts (matched / missing / unknown)
startup continues — findings never abort (warn-never-abort)
the verdicts stay log-only startup facts — no HTTP surface serves them
```

## Invariants

- Every client-visible model id is a configured alias; aliases match `^[^\s/]+$` (no whitespace, no `/`) and are unique across the config — a model id is a single URL path segment.
- Resolution is exact: no fuzzy or prefix matching ("gpt" never resolves "gpt-4o-fast").
- `GET /llm/v1/models` returns one flat list — entries are never grouped or nested, the entries are ascending by alias `id` (a plain codepoint comparison — config order is not the answer's order), and it is answered entirely from the routing table: no upstream is contacted, so it never degrades.
- With a `clients` block configured, the catalog lists only the authenticated client's aliases, and a dispatch request for an alias outside that set answers `403` before any upstream contact; an unconfigured alias answers `404` the same way.
- The only transformation routing makes on a dispatching request is replacing `body.model` with the selected route's provider-native model; the remaining bytes are forwarded as received.
- Route selection is deterministic per alias (config-order rotation; weight-expanded schedule for weighted round-robin) and advances only on actual selections — session-affinity picks included ([ADR-024](../decisions/024-persistent-derived-session-ids.md)); health restricts the candidate set but never reorders it ([load-balancing.md](./load-balancing.md)).
- Dispatch responses are relayed unchanged — status, headers, and body (including SSE); routing never rewrites them. Failover advances only before the first byte; once a response streams (or is otherwise servable) it is final.
- Every POST method of the canonical method table ([ADR-018](../decisions/018-full-openai-method-surface.md)) — chat/completions and completions — shares the same resolution path; only the forwarded upstream `path` differs, and it comes from the table itself (`upstreams/methods.ts`). Paths outside the table are not mounted: they answer the envelope 404.
- The startup route inventory cross-checks every configured route against the upstreams' retained startup catalogs and only warns: a verified-missing model warns once per route, and a route without a comparable catalog (failed probe, no retained snapshot, or an id absent from the statuses) reports `"unknown"` and stays silent — the upstream's single startup-probe warning covers it. The verdicts are log-only startup facts.
- Inventory findings never abort startup; the gateway serves regardless of the verdicts.
- A runtime models mutation rebuilds the table wholesale ([ADR-012](../decisions/012-runtime-management-crud.md) D2/D9): a fresh `createRoutingTable` build over the freshly persisted block is atomically swapped into the stable holder object — in-flight requests complete against the build that dispatched them, the next request resolves the new state without a restart, and the rebuild's fresh balancer starts from neutral route health and an empty session-affinity map (stale verdicts or bindings describing a prior configuration are never carried over).
- Alias metadata snapshots are keyed by upstream id and hold raw unprefixed entries; the store only ever swaps a snapshot whole: a failed discovery mutates nothing (retain-last-good), and a successful one replaces the snapshot atomically on the single-threaded event loop.
- `buildAliasMetadata` is a pure function of the frozen config slice and the store's current snapshots: it never contacts an upstream, never mutates the store, and returns a frozen table in which an absent field means unknown — never a fabricated `0` or an all-false capability block.
- An alias metadata record exists only when at least one dimension is known: limits aggregate as the element-wise minimum over the declaring routes and then with the entry's manual `limits`; capability flags aggregate as the strict AND — true only when every route declared true.
- The metadata projection is absent-when-unknown everywhere: a catalog entry without a known context window carries no `limit` key, one without the full four-flag declaration carries no `capabilities`/`modalities`, a bare alias serializes exactly the four OpenAI keys, and a management `meta` key reports JSON `null` for every unknown dimension — never a fabricated value. Both folds read the store's current slice per request, contact no upstream, and a failed refresh leaves what they serve unchanged.

## Configuration

Routing's model namespace is the config's `models` block: every entry's `alias` becomes addressable, its `routes[]` name the serving `(upstream, model)` pairs, and its `balance.strategy` selects the rotation. Cross-block references are validated at startup (`routes[].upstream` → `upstreams[].id`, `clients[].models` → `models[].alias`), so a routing table built at startup always resolves. An absent `models` block leaves the table empty: no alias resolves and the LLM surface answers `404 model_not_found` everywhere. See [Configuration](./configuration.md).

## Extension Points

- A new OpenAI-protocol method (a new row of the canonical table, ADR-018) mounts through the same shared dispatch handlers; the registry and upstreams need no changes.
- A new balance strategy extends `BALANCE_STRATEGIES` (`src/config/schema.ts`) and the schedule expansion in `src/gateway/balancer.ts` — the HTTP layer is untouched.
- Route-level auth or quotas — future cross-cutting concerns attach between request parsing and `select`; the client ACL (ADR-008) already occupies that seam.
- A new provider listing shape adds one detector to the chain in `src/gateway/modelmetadata.ts` (most-specific shape first); alias metadata picks it up per route with no other change — `detectModelMetadata` stays the only parsing seam between raw listings and aggregated metadata.

## Related Specs

- [Load balancing](./load-balancing.md) — the strategies, health state, and failure classification behind `select`/`report`
- [Upstreams](./upstreams/README.md) — the registry routing resolves upstreams through
- [Upstream contract](./upstreams/upstream-contract.md) — what `forward()` does with a dispatched request, and the retained startup catalogs the route inventory compares against
- [Configuration](./configuration.md) — source of the alias table (`models`, `clients[].models`)
- [Client <-> Gateway contract](../contracts/client-gateway.md) — the client-facing id scheme, the `/models` shape, and the 401/403/404 table
- [Management Clients <-> Gateway contract](../contracts/gateway-management.md) — the management CRUD the rebuild serves (`POST`/`PUT`/`DELETE` on `/api/models`) and the `meta` key the managed entries carry
- [ADR-012: runtime management CRUD](../decisions/012-runtime-management-crud.md) — the rebuildable holder, the hot-apply, and the health/affinity reset the rebuild causes
- [Observability](./observability.md) — per-request log lines emitted on this path, plus the startup inventory's warn/info lines
