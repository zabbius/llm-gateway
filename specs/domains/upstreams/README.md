# Upstreams

## Purpose

Owns the connections to upstream LLM providers. The gateway instantiates one upstream per `upstreams` entry in the config file, identified by its `(type, id)` pair; all provider traffic flows through these upstreams behind a single `Upstream` interface.

Vocabulary: an *upstream* is one configured provider connection — a config entry plus its `Upstream` instance; the *provider (API)* is the remote LLM service an upstream connects to.

## Key Files

The domain's canonical layout: the domain home is the repo-root `upstreams/` — shared modules at its root, their tests alongside, the mock doubles in `upstreams/testing/`, the TLS fixtures in `upstreams/fixtures/` — and typed upstream modules live in per-type subfolders of the same home, each shipping its complete bundle: `index.ts` (the implementation + the `openaiCompatibleModule` constant — `{ type, descriptor, factory }`), `config.ts` (the type's config grammar as an `UpstreamTypeDescriptor`, ADR-018) and `ui.ts` (the type's management-UI descriptor — form fields, labels, hints, client-side validators, submit semantics, table columns; React-free, browser-safe). The rest of `src` imports a module's bundle folder directly (`../../upstreams/openai-compatible/index.ts`); the 1:1 re-export shims in `src/upstreams/` (`export * from "../../upstreams/<module>.ts"`) keep a stable src-side address for an external submodule to mount against (ADR-018 D6) — nothing in-tree imports them.

- `upstreams/upstream.ts` — the `Upstream` interface, `UpstreamConfig`, `UpstreamType`, `ProxyRequest`, `ModelEntry`
- `upstreams/registry.ts` — `UpstreamRegistry`: builds instances from config (the `type` → factory dispatch lives here; the factory map is injected by the entry point), id-keyed lookup, retained startup-probe outcomes (`status()` — the frozen snapshot the metadata seed and the route inventory consume at startup; no HTTP read serves it — the management list is the redacted view only, ADR-013 D3), `dispose()` over every instance in config order at shutdown (and the retired instance of a runtime `replace`/`remove`); `listModels()` feeds the startup probe and the ADR-010 operator listing, never the client surface
- `upstreams/openai-compatible/` — the MVP `openai-compatible` upstream module (ADR-018): `index.ts` — `OpenAICompatibleUpstream` (pure HTTP proxy; resolves a configured `proxy` lazily and maps proxy failures to `upstream_proxy_error`, ADR-015) plus the `openaiCompatibleModule` bundle constant; `config.ts` — the type's config grammar (`openaiCompatibleDescriptor`: keys, field classes, validators/normalizers on the `src/config/` helpers, problem formulations, masking classes); `ui.ts` — `openaiCompatibleUi`, the management-UI descriptor the SPA section renders from
- `upstreams/opencode-free/` — the `opencode-free` upstream module, mounted as the git submodule `ssh://ssh.sourcecraft.dev/zabbius/llm-gateway-opencode-free.git` (the ADR-018 D6 mount → shim → register path): `index.ts` — `OpenCodeFreeUpstream`, whose model listing and chat relay are both real — `connect()`/`listModels()`/`discover()` fetch the opencode.ai free-models catalog (`GET models.opencode.ai/experimental/v2.0/api.json`, the free-tier `Bearer public`, the CLI User-Agent — the optional outbound `proxy` (ADR-015) is the type's one configurable fact — every outbound call goes through it exactly the way every `openai-compatible` call does) and answer the filtered list (output price exactly 0, not `deprecated`, a `chat-completions` api) of unprefixed provider-native ids; the probe retains the frozen startup snapshot `status()` serves, a failed probe is a warning and startup continues, the operator listing answers its `502` envelope on failure; `forward()` (`chat/completions` only — every other path keeps the `501` `not_implemented` envelope) relays the free-tier chat wire contract (`relay.ts`): the CLI's 11-header profile over an in-memory session pool — the minted `ses_…` id (the exact opencode v2.2.0 algorithm with the upstream id keyed into the tail entropy — HMAC-SHA256, domain-separated — so the same conversation minted on different upstreams never collides), the record's project (one per provider per UTC day, `sha1("opencode-project:{id}:{day}")`, pinned at mint) and traceid (fresh, rotating after the 300s idle gap), fresh span ids per request; the canonical body shape — slim tools merged into every body (client names win), `stream: true` + `include_usage`, `max_completion_tokens: 32000`, and the env-ensure rule (2026-12-23): the provider validates every proper `<env>…</env>` span (live-proven — a span without a `Working directory:` line answers 429), so every span of the first system message carries the line — a span lacking it is normalized in place (the canonical line with a neutral `.` inserted as the span's first inner line, the rest of the client's span verbatim), a span already carrying it stays untouched; a message with no proper span gets the canonical block appended at its end — a synthetic system message at position 0 when the body has none; a bare `<env>` mention inside prose is not a span and never blocks the append; no gateway working directory ever leaves the host; conversation attribution over the rolling chain (a new/truncated dialog mints, a retry/continuation reuses); the pool is bounded — past `SESSION_POOL_MAX_RECORDS` (1000) the oldest active record is evicted (LRU by `last_used_at`), an exhausted record is never evicted so its short-429 short-circuit survives; an upstream `429` marks the session exhausted until the `retry-after` anchor (else the next UTC midnight) and further requests answer the short `429 free_usage_limit` envelope without upstream contact; streaming clients get the SSE chunk-by-chunk, non-streaming clients the aggregated completion; upstream 4xx/5xx relay untouched, transport failures synthesize `504 upstream_timeout` / `502 upstream_proxy_error` / `502 upstream_error`; plus the `opencodeFreeModule` bundle constant; `relay.ts` — the wire contract (mint, headers, pool, body adaptation, SSE aggregation) with `slim-tools.json` beside it; `config.ts` — the type's config grammar (one field: the optional ADR-015 outbound `proxy`); `ui.ts` — the UI descriptor (the proxy form field, no per-type table columns); `index.test.ts` + `relay.test.ts` — the module's own contract tests against mock catalog/chat servers and the mock proxy doubles
- `upstreams/tls-pinning.ts` — TLS SPKI pinning shared by the pinned upstream path: the per-request pinned connection (`pinnedUpstreamRequest`, its socket direct or through a proxy's CONNECT tunnel), pin decisions (`assertPinnedCertificate`, `computeSpkiPin`), the bare-handshake probe for the fingerprint CLI, `UpstreamTlsPinError`
- `upstreams/proxy.ts` — the outbound-proxy transport primitives (ADR-015): `parseProxyUrl`, `resolveProxyTransport` (an `http://` proxy as-is, a `socks5://` proxy through its bridge), `openConnectTunnel`, `UpstreamProxyError`, `PROXY_DIAL_TIMEOUT_MS`
- `upstreams/socks-bridge.ts` — the per-upstream loopback HTTP→SOCKS5 bridge behind a `socks5://` proxy (`SocksBridge`): started on the upstream's first outbound call, stopped by `dispose()`; no idle cutoff of its own (Bun 1.4.5 auto-closes nothing), symmetric teardown — a gone client ends the origin leg and vice versa, the `socks bridge tunnel closed` line names the reason and both directions' byte counters — and drain-aware relay writes (`TunnelWriter`, since Bun's `socket.write()` drops what the socket does not accept)
- `tools/tls-fingerprint.ts` — CLI that prints (or fail-closed verifies with `--expect`) the pin for an upstream's `tlsFingerprint`

## Core Types

```ts
type UpstreamType = string; // open set — the type keys registered in the entry point's module bundle (ADR-018)

interface UpstreamConfig {
  type: UpstreamType;   // selects the module through the injected bundle
  id: string;          // unique; registry key the models[].routes[].upstream references name
  baseUrl: string;     // absolute http(s) upstream URL
  apiKey: string;      // secret, sent upstream only
  tlsFingerprint?: string;  // optional TLS SPKI pin — base64(SHA-256(SPKI DER));
                            // set → only the pinned key is accepted, fail closed
                            // (ADR-004); absent/empty or plain-http baseUrl → inert
  proxy?: string;           // optional outbound proxy — http://host:port or socks5://host:port,
                            // explicit port, never credentials (ADR-015); carries every outbound
                            // call of the upstream; absent/null → a direct connection
  [field: string]: unknown; // a future type's extra fields ride the index signature; their
                            // grammar lives in the type's own descriptor (ADR-018), and its
                            // implementation reads them narrowed
}

/** One upstream model entry, as an upstream reports it — ids are unprefixed. */
interface ModelEntry {
  id: string;          // provider-native model id; surfaced verbatim to operators (ADR-010),
                       // never rewritten into the client-facing alias namespace
  object: "model";
  created: number;     // passed through from upstream
  owned_by: string;    // verbatim from the provider (the alias catalog never rewrites it)
  [field: string]: unknown;  // provider-native extras ride along unchanged
}

interface Upstream {
  readonly id: string;
  readonly type: UpstreamType;
  connect(): Promise<void>;                            // startup probe; failure → registry records outcome, not fatal
  status?(): UpstreamStatus | undefined;               // the frozen startup snapshot connect() retained, if any
  discover?(): Promise<readonly ModelEntry[]>;        // optional serve-phase re-probe — a fresh snapshot, never the startup one;
                                                      // no production caller today (ADR-010 folded its run into the live listing)
  listModels(): Promise<ModelEntry[]>;                 // provider-native ids, unprefixed; probe + ADR-010 listing only
  forward(request: ProxyRequest): Promise<Response>;   // pure pass-through
  dispose?(): void;                                   // releases what outlives a request (a socks5:// proxy's
                                                      // bridge listener, ADR-015); idempotent, never throws —
                                                      // called on a runtime replace/remove (ADR-013) and, in
                                                      // config order, on every instance at shutdown
}

/** The retained startup-probe outcome for one upstream — a startup fact: the
    probe warning line, the metadata seed and the route inventory consume it;
    no HTTP read serves it (the management list is the redacted view only,
    ADR-013 D3). reason exists only on "failed", models (the frozen startup
    catalog) only on "ok" with a retaining upstream. */
interface UpstreamStatus {
  id: string;
  type: UpstreamType;
  probe: "ok" | "failed";
  reason?: string;
  models?: ModelEntry[];
}

/**
 * Constructor of one upstream implementation, selected by the config entry's
 * `type`. The `type` → factory map is injected by the entry point (the only
 * place concrete upstream classes are named — layers.md invariant 2); the
 * registry performs the dispatch on `type`.
 */
type UpstreamFactory = (entry: UpstreamConfig, logger: pino.Logger) => Upstream;
```

The registry is the domain's aggregate root:

```ts
class UpstreamRegistry {
  static create(entries: readonly UpstreamConfig[], factories: UpstreamFactories,
                logger: pino.Logger): Promise<UpstreamRegistry>;
  find(id: string): Upstream | undefined; // exact-id lookup
  all(): readonly Upstream[];             // config order (registry audit/inspection)
  status(): readonly UpstreamStatus[];    // retained probe outcomes in config order — the startup seed for the metadata store and the route inventory; no HTTP read
  dispose(): void;                        // every instance's optional dispose(), config order — shutdown
}
```

Each config entry is identified by its `(type, id)` pair: `type` selects the constructor through the factory, `id` is the registry key. Ids are unique across the whole config, so alias routing can resolve a configured route by id alone.

## Flow

Startup — build and connect the pool:

```
config.json ──► UpstreamRegistry.create()
                    │  one iteration per config entry (type, id)
                    ├─► factory dispatch on type ──► new Upstream
                    ├─► upstream.connect()   (probe; outcome retained — ok, or
                    │    failed + log-safe reason; failure logged, startup continues)
                    └─► upstreams.set(id, upstream)
```

Serving — pass-through dispatch ([ADR-008](../../decisions/alias-table-routing.md)):

```
POST /llm/v1/chat/completions   (body.model = "gpt-4o-fast", an alias)
  routing table: exact alias lookup ─► balance-selected route
    └ route.upstream ─► registry.find(...) ─► upstream.forward(...)
                                  │ pass-through, incl. SSE; body.model
                                  │ carries the route's provider-native model
                                  ▼
                               upstream

GET /llm/v1/models — the gateway's alias catalog (ADR-008):
  routing-table aliases (client-scoped), owned_by "llm-gateway",
  process-start `created` — no upstream contact at all; upstream
  catalogs surface only through the startup probe and the ADR-010
  operator listing on /api/*
  client ◄───── response relayed unchanged ─────┘
```

Shutdown — dispose the pool (the entry point's `stop()`):

```
stop() (SIGINT/SIGTERM, a test, an embedding host)
  │
  ├─► registry.dispose()  — every instance's optional dispose(), in config
  │     order: a socks5:// proxy's bridge listener closes here (ADR-015),
  │     ending its in-flight proxied streams; upstreams without the hook
  │     are untouched
  └─► server.stop(true)   — the listener closes, in-flight connections abort
```

## Invariants

- Every upstream instance corresponds to exactly one config entry and reports that entry's `type` and `id`.
- Upstream ids are unique across the entire config, independent of `type`; duplicates fail startup.
- The registry resolves upstreams by id; the `(type, id)` pair is the config identity validated at load time.
- Every upstream's `connect()` probe runs during startup, before the gateway starts listening; a failed probe is logged and never blocks startup. The registry retains every outcome (ok, or failed with its log-safe reason) in config order — a startup log fact that seeds the metadata store and the route inventory ([routing.md](../routing.md)) — carrying no credential or config material. After startup the registry accepts exactly three runtime writes, the management CRUD's hot-apply ([ADR-013](../../decisions/runtime-management-crud.md)): `add` (a created entry, probed within the startup budget — the outcome is data in the CRUD answer), `replace` (an updated one, same probe-and-land semantics — the retired instance is `dispose()`d) and `remove` (a deleted one, disposed the same way, so an owned resource such as a proxy's bridge listener ends with its instance).
- `dispose()` is optional, idempotent, and never throws. The registry calls it on the instance a runtime `replace`/`remove` retires and, in config order, on every instance when the entry point stops the gateway — before the listener closes. Replacing or removing a SOCKS-proxied upstream therefore ends its in-flight proxied streams, the replacement already receiving new requests.
- Upstreams relay requests and responses without interpreting or transforming payload bytes (the `model` rewrite lives in routing).
- `listModels()` exposes only models of its own upstream, with provider-native unprefixed ids; the client-facing model namespace (aliases, ADR-008) never touches upstream entries.
- When the `dumps` channel is enabled ([ADR-023](../../decisions/023-debug-session-dumps.md)), a forwarded request's `ProxyRequest.diag` scope lets the upstream append what it knows beyond the dispatch's seeded view — its own outbound endpoint, its own credential-bearing headers (masked through `redactHead`), the body exactly as sent, the provider's raw response before any local transformation — and report the session sid it minted; the appends never block or throw into the relay, and the probe/listing legs (`connect()` / `listModels()` / `discover()`) carry no diag and are never dumped.

## Configuration

Provided entirely by the `upstreams` array of the gateway config — one entry per upstream with `type`, `id`, `baseUrl`, `apiKey`, the optional `tlsFingerprint` TLS SPKI pin (enforced fail closed by the upstream module; see [ADR-004](../../decisions/per-upstream-tls-pinning.md)), and the optional `proxy` outbound proxy (`http://` or `socks5://`, explicit port, never credentials; carried by every outbound call of the upstream — see [ADR-015](../../decisions/per-upstream-outbound-proxy.md) and the outbound-proxy section of [openai-compatible.md](./openai-compatible.md)). See [Configuration](../configuration.md) for the schema, validation rules, and file location.

## Extension Points

- New provider: add a type folder under `upstreams/<type>/` shipping the complete module — `index.ts` (the `Upstream` implementation + the module constant `{ type, descriptor, factory }`), `config.ts` (the type's config grammar as an `UpstreamTypeDescriptor`) and `ui.ts` (the management-UI descriptor) — and register exactly one bundle entry in `src/index.ts` (`UPSTREAM_MODULES`). The registry, routing, alias catalog, config grammar and management surface need no changes: the descriptor teaches the config engine, the redaction view and the write-back; the UI descriptor teaches the SPA.
- An upstream type developed in an external repository integrates mount → shim → register (ADR-018 D6): mount — the type's folder lands as a git submodule under `upstreams/<type>/` (or an npm dependency); shim — a `src/upstreams/<name>.ts` re-export gives it the stable src-side address; register — one `UPSTREAM_MODULES` entry. Requirements: the submodule ships TypeScript sources (the gateway imports `.ts` directly and typechecks the mounted code — no build artifacts), and CI initializes submodules (`git submodule update --init`) before typecheck and tests.
- Per-upstream behavior (timeouts, header policy) stays local to each upstream module.
- A new upstream that honors `proxy` reuses the transport primitives in `upstreams/proxy.ts` (fetch path: `fetch(url, { proxy: transport.fetchUrl })`; a path that opens its own sockets: `openConnectTunnel`) and stops a `socks5://` bridge from its `dispose()` — nothing in the registry or the config store is proxy-aware.
- A new upstream that knows more of its true wire than the dispatch tees through `ProxyRequest.diag` with the engine's capture helpers (`appendUpstreamWire` / `appendUpstreamWireResponse` / `tapUpstreamWireResponse` in `src/diagnostics/dumps.ts`): request/response chunks onto the attempt's legs, heads masked through `scope.redactHead`, the sid through `noteClientSid` — the engine needs nothing new per upstream (ADR-023; [diagnostics.md](../diagnostics.md)).

## Related Specs

- [Upstream contract](./upstream-contract.md) — the interface and connect→serve lifecycle every upstream implements
- [OpenAI-compatible upstream](./openai-compatible.md) — the MVP provider implementation
- [Diagnostics](../diagnostics.md) — the debug dump channel the upstream taps serve (ADR-023)
- [Routing](../routing.md) — consumes the registry to resolve the routes aliases select ([ADR-008](../../decisions/alias-table-routing.md))
- [Configuration](../configuration.md) — where `(type, id, baseUrl, apiKey, tlsFingerprint?, proxy?)` entries come from
- [ADR-004: per-upstream TLS SPKI pinning](../../decisions/per-upstream-tls-pinning.md) — the `tlsFingerprint` semantics shared by this domain
- [ADR-015: per-upstream outbound proxy](../../decisions/per-upstream-outbound-proxy.md) — the `proxy` field and the transport every outbound call honors it with
