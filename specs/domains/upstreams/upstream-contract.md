# Upstream Contract

## Role

Defines the interface every provider upstream implements and the `connect → serve → dispose` lifecycle the gateway drives it through.

## Key Files

- `upstreams/upstream.ts` — the `Upstream` interface and its request/response types, plus `UpstreamStatus` (the retained startup-probe outcome); instantiates the config domain's generic module contract as `GatewayUpstreamModule<UpstreamFactory>` (ADR-017)
- `upstreams/methods.ts` — the canonical OpenAI method table (ADR-018): the declared client surface — per method its shared path, verb, body kind and model scoping — that the client routes, the dispatch and this contract consume; nothing outside the table is routed
- `upstreams/registry.ts` — drives the lifecycle: constructs upstreams (factory dispatch on `type` through the entry-point-injected factory map), calls `connect()` at startup, retains each probe outcome (`status()` — the frozen snapshot the metadata seed and the route inventory consume at startup; no HTTP read serves it — ADR-012 D3), disposes the retired instance of a runtime `replace`/`remove`, and calls `dispose()` on every instance in config order at shutdown
- `upstreams/openai-compatible/` — the shipped module bundle (ADR-017): `index.ts` (the implementation + `openaiCompatibleModule`), `config.ts` (the type's config grammar as an `UpstreamTypeDescriptor`), `ui.ts` (`openaiCompatibleUi`, the management-UI descriptor)
- `upstreams/opencode-free/` — the `opencode-free` bundle, mounted as a git submodule (ADR-017 D6): `index.ts` — the implementation (`OpenCodeFreeUpstream` + `opencodeFreeModule`; `connect()`/`listModels()`/`discover()` fetch and filter the opencode.ai free-models catalog into unprefixed provider-native entries — the probe retains the frozen snapshot `status()` serves, failures reject with the log-safe reason; `forward()` relays the free-tier chat wire contract for `chat/completions` (`relay.ts`: the 11-header CLI profile over the in-memory session pool (the mint keyed per provider — the upstream id goes into the tail entropy, so the same conversation on different upstreams carries different `opencode-session-id`s, the `ses_…` values of the session headers), the slim-tools body with the env-ensure rule (2026-12-23): every proper `<env>…</env>` span of the first system message carries a `Working directory:` line (the provider validates each span — live-proven 429 otherwise); a span lacking the line is normalized in place (the canonical neutral-`.` line inserted first, the rest of the client's span verbatim), a message with no span gets the one-line `<env>` block appended at its end (a synthetic system message at position 0 when the body has none; a bare `<env>` prose mention is not a span), rolling-chain attribution, the bounded in-memory session pool — LRU eviction of the oldest active record past the cap, an exhausted record is never evicted — the 429 exhaustion short-circuit) — every other path synthesizes the `501` `not_implemented` envelope), `relay.ts` + `slim-tools.json` — the wire contract (mint, headers, pool, body adaptation, SSE aggregation) and its slim tool asset, `config.ts` — the grammar carrying the type's one field (the optional ADR-014 outbound `proxy`; the endpoints and the budgets stay fixed type constants), `ui.ts` — the UI descriptor (the proxy form field, no per-type columns)

## Behavior

### Interface

The contract's single source is `upstreams/upstream.ts`: the `Upstream`
interface (`connect`, `status?`, `discover?`, `listModels`, `forward`,
`dispose?`), `ProxyRequest` (path / `OpenAiHttpMethod` / streamed body /
headers) and `ProxyResponse`, `UpstreamStatus` (the retained probe
outcome), and `GatewayUpstreamModule<UpstreamFactory>` (the bundle
contract, ADR-017). The compiler holds every implementation to these
shapes; the `upstreams/*.test.ts` suites enforce the behavior.

### The canonical OpenAI method table (ADR-018)

`upstreams/methods.ts` declares the gateway's whole OpenAI client surface — one frozen table entry per method: the `path` shared by the client route (under `/llm/v1`) and the upstream leg (appended to `baseUrl`), and the HTTP verb. The adopted set is the completion pair of [ADR-018](../../decisions/018-full-openai-method-surface.md): chat/completions and completions, both POST, both JSON bodies carrying a required `model`. Everything outside the table — the unadopted OpenAI methods (embeddings, moderations, responses, reasoning, images, audio) and the deferred group-C management objects (files, fine-tuning, batches) — is not routed and answers the envelope 404. Every adopted method crosses the full pipeline — client Bearer gate, alias/ACL resolution, balancing/failover with session affinity, the model rewrite, `forward()`. Per-upstream capability declaration is deferred: an upstream that does not implement a table method answers its own 4xx, relayed unchanged. `GET /llm/v1/models/{alias}` is served from the alias catalog only — it is never an upstream call (ADR-018 D6).

### The module bundle (ADR-017)

An upstream type ships as one `GatewayUpstreamModule<UpstreamFactory>` — `{ type, descriptor, factory }` — declared complete in its own folder and registered by exactly one entry in the entry point's `UPSTREAM_MODULES`:

- `type` — the config `type` key the module serves (the open `UpstreamType` set is exactly the registered bundle's keys);
- `descriptor` — the type's config grammar as an `UpstreamTypeDescriptor` (`upstreams/<type>/config.ts`): the field keys beyond the engine's `{ type, id }` shell, each field's class (`required-credential` / `optional-pin-like` / `verbatim` / `plain`), validator, optional normalizer, problem formulations and masking class. The config engine consumes it for the file and wire grammars, the redaction view projects the management view from it, and the store's write-back serializes by it — the module's grammar cannot drift from the engine because they meet through this one object;
- `factory` — the constructor the registry dispatches on `type`.

Beside the config grammar a type folder carries `ui.ts` — the type's **UI descriptor**: a declarative, React-free description of the module's management-UI slice (form fields: labels, per-mode hints, placeholders, client-side validators, edit pre-fill and submit semantics — `omit-if-empty` keeps the stored value, `send-always-clear` sends the exact `""` clear signal; table columns: label, render, null handling). The SPA renders the section from descriptors; a new type's fields appear in the UI without the SPA learning the type.

### Lifecycle: connect → serve → dispose

```
   UpstreamRegistry.create()
           │  per config entry (type, id)
           ▼
    factory(entry, logger)   — the entry point injects the
           │                   `type` → factory map (layers.md);
           │                   the registry dispatches on `type`
           ▼
╔═══════════════════════════════════════╗
║ connect()  — once                     ║
║   validates the entry, probes the     ║
║   provider API (openai-compatible:    ║
║   listModels)                         ║
║   ok ────────► ready (probe retained) ║
║   fail ──────► probe failed: outcome  ║
║   retained, warn (type, id); startup  ║
║   goes on                             ║
╚═══════════════════════════════════════╝
           │  listening starts after every probe finished (ok or logged)
           ▼
╔═══════════════════════════════════════╗
║ serve  — many                         ║
║   forward() / listModels()            ║
║   stateless request handling;         ║
║   no per-request upstream state       ║
╚═══════════════════════════════════════╝
           │  stop() (SIGINT/SIGTERM, a test, embedding)
           ▼
╔═══════════════════════════════════════╗
║ dispose  — once, at teardown          ║
║   optional: releases what the         ║
║   instance owns beyond a request      ║
║   (a socks5:// proxy's bridge         ║
║   listener, ADR-014); idempotent,     ║
║   never throws                        ║
╚═══════════════════════════════════════╝
```

`connect()` runs once per process and is the phase boundary between configuration and traffic: no request reaches an upstream that has not completed `connect()`. A failed probe does not change this — the registry retains the outcome (`probe: "ok"` or `probe: "failed"` with the log-safe `reason`, consumed at startup by the metadata seed and the route inventory — no HTTP read serves it, [gateway-management.md](../../contracts/gateway-management.md) D3) and the upstream serves requests as usual (every upstream call re-attempts the provider). On success, an upstream that retains its probe result keeps the fetched model catalog as a frozen snapshot (`status()`), which the registry folds into the retained outcome once, at assembly: the snapshot seeds the alias-metadata store at startup and on the management create/update probes ([ADR-012](../../decisions/012-runtime-management-crud.md)), and the upstream-held snapshot is never refreshed at serve time (`listModels()` always re-fetches — the ADR-009 listing stores into the metadata store on its `discover=1` variant, never into the upstream, [ADR-009](../../decisions/009-management-live-model-listing.md)). A failed probe retains no catalog. Shutdown is a lifecycle phase, not an afterthought: the entry point's `stop()` — SIGINT/SIGTERM, a test, or an embedding host — calls `UpstreamRegistry.dispose()` before it stops the listener, so every instance's optional `dispose()` runs in config order and an owned resource such as a `socks5://` proxy's bridge listener (ADR-014) never outlives the gateway; the registry also disposes the instance a runtime `replace`/`remove` retires (ADR-012). `dispose()` is idempotent and never throws. The consequence for a SOCKS-proxied upstream is deliberate: replacing or removing it ends its in-flight proxied streams — the replacement is already registered and receives the new requests.

`discover()` is the optional serve-phase re-probe: an upstream that implements it re-runs the same legs its startup probe ran and resolves with a freshly fetched model snapshot. No management mount consults it — the discovery facility it once served was replaced (at [ADR-012](../../decisions/012-runtime-management-crud.md)) by the interface's mandatory `listModels()`, which the management mounts run directly ([ADR-009](../../decisions/009-management-live-model-listing.md) folded that run into the ADR-009 listing's `discover=1` variant) — so the method stays optional interface surface with no current caller. It never writes the startup snapshot — `status()` and the registry's folded-in catalog stay exactly what `connect()` retained — and it rejects with a log-safe reason when the probe fails (the caller decides how to surface that). For the openai-compatible upstream, `connect()` and `discover()` share one fetch+merge helper (see [openai-compatible.md](./openai-compatible.md)).

## Error Handling

- `connect()` rejects exactly when the startup probe failed, carrying a log-safe `reason` (never credential or config material): the registry records the outcome (`{probe: "ok"}` or `{probe: "failed", reason}`, folding in the upstream's frozen `models` snapshot on `"ok"` when the upstream retains its probe result) and logs the warning with the failing entry's `(type, id)`, and startup continues. A failed probe retains no model catalog. Startup aborts only for invalid configuration (see [Configuration](../configuration.md)).
- `discover()` rejects with a log-safe reason when its probe legs fail (openai-compatible: when the standard leg fails — the LM Studio native leg never fails a probe); it never writes the startup snapshot, and its outcome is the caller's to surface.
- `forward()` distinguishes two failure classes:
  - the provider answered — the upstream status and body are relayed unchanged (`4xx`/`5xx` pass-through);
  - the provider is unreachable, the connection refused, or it timed out — the upstream synthesizes `504` with the OpenAI error envelope (`type: "api_error"`, `code: "upstream_timeout"`); a non-JSON upstream error body synthesizes `502` (`type: "api_error"`, `code: "upstream_error"`); the upstream's configured outbound proxy refusing or failing the connection synthesizes `502` (`code: "upstream_proxy_error"`, [ADR-014](../../decisions/014-per-upstream-outbound-proxy.md)) — an unreachable `http://` proxy or a dead target behind a live tunnel stays `504`, while a `socks5://` proxy the bridge could not dial is the marked `502` and stays in this `upstream_proxy_error` class. The `opencode-free` relay further splits its `504` transport classes: its own first-byte budget answers `upstream_timeout`, a socket death before the first byte (`ECONNRESET`, refused, TLS) answers `upstream_connection_error` — the 2026-12-24 live bisect (the provider cuts heavy grounded turns at ~15s with `ECONNRESET`) showed one label hiding the real mechanism; the `openai-compatible` module keeps `upstream_timeout` for every unreachability. It never fabricates a success response.
- `listModels()` has one serve-time caller — the ADR-009 operator listing `GET /api/upstreams/:id/models`: a failure answers the `502` `api_error` / `upstream_error` envelope naming the upstream id with a log-safe reason (a warning line; on the `discover=1` variant the previous metadata slice keeps serving). The client-facing `GET /llm/v1/models` is the alias catalog and never calls `listModels()`, so it has no degradation path ([ADR-008](../../decisions/008-alias-table-routing.md)).

## Invariants

- Every upstream reports the `id` and `type` of its own config entry.
- `connect()` runs exactly once per upstream and completes before any `forward()` or `listModels()` call reaches it.
- `forward()` serves one request in the upstream's own dialect, entirely inside the upstream — whether the dialect is produced by translation or by pass-through is the module's own affair (the shipped openai-compatible module passes through); the client body arrives at the module boundary as received, and the module never fabricates a success response.
- The gateway's OpenAI method set is exactly the canonical method table (`upstreams/methods.ts`, [ADR-018](../../decisions/018-full-openai-method-surface.md)) — every routed method crosses the full pipeline (client gate, alias/ACL, balancing, model rewrite, `forward()`), and nothing outside the table is routed.
- An upstream's answer crosses the boundary as the domain's own `ProxyResponse` — status, headers, body stream ([ADR-022](../../decisions/022-upstream-response-contract.md)); the platform `Response` is built only at the dispatch's HTTP edge, and every relayed byte visibly crosses gateway code. The gateway never injects `stream: false` and never parses SSE; whether a client's stream request is answered with an event stream or a non-streaming body is the upstream's dialect affair, and any stream↔non-stream conversion happens inside that upstream's `forward()` (ADR-018) — SSE that has started is never followed by a JSON error.
- `listModels()` exposes only models of its own upstream, with provider-native unprefixed ids.
- `discover()` (when implemented) resolves with freshly fetched entries and never writes the startup snapshot; its rejections carry a log-safe reason.
- The registry retains every startup-probe outcome in config order (`status()` → `UpstreamStatus`: `id`, `type`, `probe`, `reason?`, plus `models` — the upstream's frozen startup catalog — when the probe succeeded and the upstream retained its probe result) and never changes it after startup; every retained outcome and catalog is frozen at assembly, and the retained data carries no credential or config material.
- `dispose()` is optional, idempotent, and never throws; the registry calls it on every instance in config order at shutdown and on the instance a runtime `replace`/`remove` retires — an owned resource such as a `socks5://` proxy's bridge listener never outlives its instance or the gateway (replacing or removing a SOCKS-proxied upstream ends its in-flight proxied streams; the replacement already receives new requests).
- A failed upstream call never resolves to a `2xx` response.

## Related Specs

- [Upstreams](./README.md) — domain overview: registry, factory
- [OpenAI-compatible upstream](./openai-compatible.md) — header policy, SSE pass-through, timeouts
- [ADR-018](../../decisions/018-full-openai-method-surface.md) — the canonical method table, the verb, the SSE-conversion decision
- [Routing](../routing.md) — how requests select an upstream and reach `forward()`
- [Configuration](../configuration.md) — the config entries upstreams are built from
