# Contract: Client <-> Gateway

## Boundary Rule

External clients depend only on the gateway's OpenAI-compatible HTTP surface, mounted at `/llm/v1/*` — clients set their baseURL to `<host>/llm/v1` (surface namespace: [ADR-005](../decisions/gateway-surface-namespace.md)); the gateway depends on upstreams — never the reverse. Everything crossing this boundary is OpenAI protocol: no provider endpoints, no provider-native error formats, no provider SDK types are exposed to clients. The gateway is a pass-through: it rewrites only the `model` field of request bodies (alias → the selected route's provider-native model) and maps gateway-generated failures into the OpenAI error envelope — one shared mapper (`src/httpapi/errors.ts`) serves gateway-generated failures on `/llm/*` and `/api/*` alike (management surface: [gateway-management.md](gateway-management.md)). Clients MUST NOT rely on anything outside the OpenAI schema; the gateway MUST NOT add endpoints, response fields, or body transformations outside this contract without updating this document. This contract is mirrored, never replaced, by a machine-readable projection: the OpenAPI document at `GET /docs/openapi.json` ([ADR-012](../decisions/openapi-docs-surface.md), [api-docs.md](../domains/api-docs.md)) is generated at build time (`bun run apidocs`) from the wire-description tables — where the prose and the document disagree, this document wins and the projection is corrected in the same change.

## Interfaces

| Interface | Package | Consumed By | Purpose |
| --------- | ------- | ----------- | ------- |
| `GET /llm/v1/models` (HTTP) | `src/httpapi/handlers/models.ts` | OpenAI-protocol clients | The gateway's alias catalog ([ADR-008](../decisions/alias-table-routing.md)): one entry per configured alias the caller may address, entries ascending by alias `id`, `owned_by` "llm-gateway" — no upstream is contacted; entries may carry the alias's aggregated metadata (`limit` / `capabilities` / `modalities`, [routing.md](../domains/routing.md)) |
| `GET /llm/v1/models/:alias` (HTTP) | `src/httpapi/handlers/models.ts` | OpenAI-protocol clients | Single-entry retrieval from that catalog: the exact list item for the alias — byte-for-byte, projection rules identical — with an unknown alias answered `404` `model_not_found` and an ACL-denied alias `403` (existence ≠ permission), both before any upstream contact |
| `POST /llm/v1/chat/completions` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Chat completions; JSON body, or SSE stream when `"stream": true` |
| `POST /llm/v1/completions` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Legacy completions; same body/stream rules as chat completions |
| `POST /llm/v1/embeddings` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Embeddings (ADR-019); the same shared dispatch as the completions with the table's `embeddings` upstream path; JSON body relayed |
| `POST /llm/v1/moderations` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Moderations (ADR-019); `model` required on the gateway even where the upstream API defaults it — the alias must be resolvable |
| `POST /llm/v1/images/generations` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Image generation (ADR-019, JSON method); the multipart `images/edits` / `images/variations` below share the same dispatch with a rewritten form |
| `POST /llm/v1/images/edits` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Image edits (ADR-019 D6): `multipart/form-data` buffered whole under the cap, the `model` part resolved and rewritten per attempt, every other part relayed byte-for-byte at a fresh gateway boundary |
| `POST /llm/v1/images/variations` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Image variations (ADR-019 D6): same multipart rules as `images/edits` |
| `POST /llm/v1/audio/speech` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Speech (ADR-019, JSON method): the upstream's audio bytes relayed unchanged |
| `POST /llm/v1/audio/transcriptions` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Transcriptions (ADR-019 D6): `multipart/form-data` buffered whole under the cap, the `model` part resolved and rewritten per attempt, the audio bytes and every other part relayed byte-for-byte at a fresh gateway boundary |
| `POST /llm/v1/audio/translations` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Translations (ADR-019 D6): same multipart rules as `audio/transcriptions` |
| `POST /llm/v1/responses` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Responses (ADR-019); JSON body, or SSE stream when `"stream": true` — relayed exactly as the upstream emits it |
| `POST /llm/v1/reasoning` (HTTP) | `src/httpapi/handlers/completions.ts` | OpenAI-protocol clients | Reasoning (ADR-019, JSON method); same body/stream rules as responses — JSON body, or SSE stream when `"stream": true`, relayed exactly as the upstream emits it; provider-dependent, so an upstream lacking the method answers its own verdict (a translating upstream's `501` `not_implemented` envelope, relayed) |
| OpenAI error envelope (JSON schema) | `src/httpapi/errors.ts` | OpenAI-protocol clients | Single error shape for every gateway-generated failure (unknown or forbidden model, upstream unreachable, missing/invalid client API key) |
| `handleModels` / `handleModelEntry` / `handleChatCompletions` / `handleCompletions` / `handleModelScopedJsonMethod` / `handleModelScopedMultipartMethod` (route handlers) | `src/httpapi/handlers/` | HTTP router (internal) | Parse and validate the OpenAI request, resolve `model` against the routing table, enforce the per-client alias ACL, map errors per Error Propagation; every model-scoped method of the canonical table (ADR-019) dispatches through one shared path — the forwarded upstream `path` and the body kind come from the canonical table (`upstreams/methods.ts`), JSON bodies re-serialize per attempt, multipart forms rewrite the `model` part and rebuild per attempt (`src/httpapi/body.ts`) |

### Authentication (Bearer API key)

When the config carries a `clients` block, every `/llm/v1/*` request must present `Authorization: Bearer <apiKey>` with a key matching one configured client ([ADR-007](../decisions/gateway-auth.md)); the Bearer scheme is matched case-insensitively and the comparison is timing-safe (SHA-256 digests through `timingSafeEqual`, `src/httpapi/client-auth.ts`). A missing, foreign-scheme, or empty credential answers the 401 `authentication_required` envelope; an unknown key answers the 401 `invalid_api_key` envelope (Error Propagation below). Both answers are produced before any body read or upstream contact, never echo key material, and carry no `WWW-Authenticate` — OpenAI SDK clients configure the header statically. Without a `clients` block no gate mounts: the surface answers unauthenticated, exactly as before ADR-007. The gate authenticates the client only — it never forwards the header upstream (see Data Flow rules), and a client key is not a management session: it authenticates nothing on `/api/*` ([gateway-management.md](gateway-management.md)). The authenticated identity also scopes what the client may address: the per-client alias ACL (`clients[].models`) is enforced on every model id the client sends ([ADR-008](../decisions/alias-table-routing.md)).

### Model id scheme (alias)

The model id on this boundary is a configured **alias** — a `models[].alias` value from the gateway config ([ADR-008](../decisions/alias-table-routing.md)):

- An alias matches the grammar `^[^\s/]+$` (no whitespace, no `/` — a model id is a single URL path segment) and is unique across the config.
- Resolution is exact: the alias names one `models` entry, whose balance-selected route names the upstream and the provider-native model id that replaces `body.model` upstream. Whether the upstream actually knows that model name is the upstream's verdict — the request is forwarded regardless.
- A request `model` that is not a configured alias, or a configured alias the authenticated client is not allowed to address, never reaches an upstream — both are answered by the gateway itself (see Error Propagation).
- `GET /llm/v1/models` returns the OpenAI list shape over the gateway's own catalog — one entry per configured alias the caller may address, `created` fixed to the process start epoch, `owned_by` always "llm-gateway". The entries are ascending by alias `id` — a plain codepoint comparison, not locale-aware (config order is not the answer's order). An entry may additionally carry the alias-metadata projection ([routing.md](../domains/routing.md) "Alias metadata"), present only where the gateway's aggregate knows the dimension:

```json
{
  "object": "list",
  "data": [
    {
      "id": "gpt-4o-fast",
      "object": "model",
      "created": 1712267047,
      "owned_by": "llm-gateway",
      "limit": { "context": 128000, "output": 16384 },
      "capabilities": { "tools": { "supported": true }, "reasoning": { "supported": false }, "temperature": true },
      "modalities": { "input": ["text"] }
    }
  ]
}
```

- The alias-metadata projection rules: `limit` (`{ context, output }`) appears only when the alias's aggregated context window is known — `context` is positive, `output` is `0` when the output limit is not declared (the wire contract's "0 == undeclared"); `capabilities` (`tools.supported`, `reasoning.supported`, `temperature`) appears together with `modalities` (`input`: `["text"]`, plus `"image/png"` when image input is declared) and only when every route of the alias made the full four-flag capability declaration — the strict AND, so an all-false block is authoritative when every route declared false. An alias with no known metadata serializes exactly the four base keys — unknown never serializes as a fabricated `0` or `false`. The projection is folded from in-memory state (the entry-point-seeded metadata store's current slice) on every request: no upstream is contacted, a successful discovery is visible on the next request, and a failed one changes nothing (retain-last-good).
- `GET /llm/v1/models/:alias` retrieves one entry of that catalog: the alias resolves against the routing table (exact match) and the answer is the same entry the list serves for it — byte-for-byte, projection rules identical. Two gateway answers precede it, in the dispatch's order: an alias the table does not know is `404` `model_not_found`; a configured alias outside the authenticated client's `clients[].models` is `403` (`param: "model"`, no code) — existence and permission are different answers ([ADR-008](../decisions/alias-table-routing.md)), so an unknown alias never masquerades as a forbidden one. Like the list, the entry is served entirely from the routing table's current build plus the metadata fold — no upstream contact for any outcome, including the failures.

### Session affinity (X-Session-Id, `user`, derived conversation key)

A dispatching request — any model-scoped method of the canonical table ([ADR-019](../decisions/full-openai-method-surface.md)) — may carry a session-affinity key ([ADR-009](../decisions/session-affinity.md)), resolved in fixed priority: the `X-Session-Id` request header when present and non-empty, else the OpenAI `user` body field (the JSON member, or the multipart form part of the same name) when a non-empty string, else — on the JSON methods — a key derived from the request's `messages` (the rolling-chain conversation key carried with its continuation prefixes, `src/gateway/conversation-key.ts`), else no key — keyless requests are served by the pure balancer choice. An explicit key always wins: with a header or `user` present the derivation is skipped entirely, and the derivation is read-only over the parsed body — a non-array or empty `messages` yields no key without a 4xx; the multipart methods keep the explicit-only key. A keyed request is served, best-effort, by the route that served its earlier requests, and the migration rule holds for every key source alike: a pre-first-byte failure of the bound route releases the binding, the request migrates with failover, and its success re-binds the key wherever it lands — the session continues on the new upstream. Bindings live in memory only, bounded (`AFFINITY_MAX_ENTRIES`, `src/gateway/balancer.ts`), and die on restart; a routing-table rebuild — a runtime models mutation hot-applied without a restart ([ADR-013](../decisions/runtime-management-crud.md) D9) — drops them together with the old build's route health, and keys re-bind wherever the next requests land — affinity is a routing optimization, never a guarantee. This contract adds no endpoints, no response fields, and no body transformations: the recognized request header plus the gateway-side derivation are the whole surface change.

The derivation defines the client's side of the bargain. A client that wants sticky routing without explicit keys sends the **full verbatim history of turns** on every request: the `messages` array grows append-only, and the gateway derives the session from that history — a history that extends its predecessor turn finds the stored binding through the derivation's continuation candidates. Editing, reordering, or trimming the history changes the derived key, and the conversation is conservatively served as a new session; same-route continuity resumes only as the new history shape re-stabilizes. Byte-identical histories from different clients derive one key and share one binding (false merging, accepted in [ADR-009](../decisions/session-affinity.md)) — a suboptimal route choice, never an incorrect answer. The `X-Session-Id` header still crosses into the upstream layer best-effort (it is not in the drop list); the openai-compatible upstream's outbound whitelist relays only `Content-Type`/`Accept` to the provider, so it never reaches the provider.

## Initialization

At startup the gateway process reads the JSON config, constructs the upstreams and the upstream registry (see [gateway-upstream.md](gateway-upstream.md#initialization)), then binds the HTTP listener and routes `GET /llm/v1/models`, `GET /llm/v1/models/:alias`, and the canonical method table's JSON surface ([ADR-019](../decisions/full-openai-method-surface.md)): `POST /llm/v1/chat/completions`, `POST /llm/v1/completions`, `POST /llm/v1/embeddings`, `POST /llm/v1/moderations`, `POST /llm/v1/images/generations`, `POST /llm/v1/audio/speech`, `POST /llm/v1/responses`, and `POST /llm/v1/reasoning` to the handlers above — the `/api/*` management routes mount on the same app before static serving ([gateway-management.md](gateway-management.md)). Until the listener is bound, the endpoints do not exist (connection refused). Config errors (unknown upstream `type`, duplicate `id`) abort startup — a degraded gateway never listens (see [security-model.md](../architecture/security-model.md)).

## Data Flow Across Boundary

Direction: client → gateway (request), gateway → client (response or stream). Three flows; the first two are one shared dispatch behind every model-scoped method of the canonical method table ([ADR-019](../decisions/full-openai-method-surface.md)) — the JSON methods completions, embeddings, moderations, images/generations, audio/speech, responses, reasoning and the multipart methods images/edits, images/variations, audio/transcriptions, audio/translations — the flows differ per method only in the client path, the forwarded upstream path and the body kind (`upstreams/methods.ts`), never in the resolution, ACL, failover or relay rules:

Non-streaming completion (any of the table's JSON methods):

```
client ── POST /llm/v1/<method> {"model": "gpt-4o-fast", ...} ──▶ gateway
gateway   resolve alias → balance-selected route (upstream, upstreamModel);
          enforce the per-client alias ACL
gateway   body.model := route's provider-native model
gateway ── forward ──▶ upstream ──▶ provider      (see gateway-upstream.md)
gateway ◀─ upstream response ── upstream ◀─ provider
client ◀─ 200, upstream body byte-for-byte ── gateway
```

Streaming completion (`"stream": true` — chat/completions, completions, responses, reasoning):

```
client ── POST ... {"stream": true} ──▶ gateway
gateway ── forward ──▶ upstream ──▶ provider
client ◀─ 200, Content-Type: text/event-stream ── gateway
client ◀─ SSE bytes forwarded verbatim, incl. `data: [DONE]` ── gateway
```

Multipart form (ADR-019 D6 — images/edits, images/variations, audio/transcriptions, audio/translations):

```
client ── POST /llm/v1/<method> multipart/form-data {"model" part, file parts, ...} ──▶ gateway
gateway   buffer whole under the cap (413 before any upstream contact), parse
          the form at its declared boundary, resolve the `model` part's alias;
          enforce the per-client alias ACL
gateway   per attempt: the `model` part := the route's provider-native model,
          the form rebuilt at a fresh gateway boundary (the relayed
          `Content-Type` rewritten to match) — every other part's bytes
          preserved exactly as received; binary payloads never parsed,
          transformed, retained beyond the buffered request, or logged
gateway ── forward ──▶ upstream ──▶ provider      (see gateway-upstream.md)
gateway ◀─ upstream response ── upstream ◀─ provider
client ◀─ 200, upstream body byte-for-byte ── gateway
```

Timing (ADR-021): when the addressed alias carries a `retry` block, the
gateway may hold the request through additional routing passes before the
first byte of the answer is written — a client's own request timeout must
budget for `retries` + 1 passes plus `retries` fixed `intervalMs` pauses
([configuration.md](../domains/configuration.md)). A disconnected client
(the request's signal aborted) shortens the hold: the schedule ends at the
first disconnect between or during passes — no further pass runs — and the
accumulated error is written to the already-dead connection. The visible
contract does
not change: the eventual answer is exactly what a single-pass gateway would
have relayed — a success or a relayed upstream failure byte-for-byte, or the
`503 upstream_unavailable` envelope — and a servable answer (any success or
relayed 4xx, including a `200` stream once it starts) is final: no pass
follows it, so a client that has begun reading a response never sees it
restart. Every gateway-generated failure keeps the one error envelope
([Error Propagation](#error-propagation)).

Model listing:

```
client ── GET /llm/v1/models ──▶ gateway
gateway   the gateway's alias catalog, filtered to the caller's aliases
          when a clients block is configured; each entry may carry the
          alias-metadata projection (limit / capabilities / modalities)
          folded from the metadata store's current slice
client ◀─ 200, { object: "list", data: [...entries...] } ── gateway
```

Single-entry retrieval:

```
client ── GET /llm/v1/models/:alias ──▶ gateway
gateway   exact alias resolution against the routing table (404
          model_not_found when unknown) → ACL check (403 when the
          authenticated client may not address it) → the catalog entry
          for the alias — the exact list item, projection included;
          every outcome served from memory, no upstream contact
client ◀─ 200, { id, object: "model", created, owned_by, ... } ── gateway
```

Rules that hold for every flow:

- Response bodies are forwarded unchanged. The MVP does not rewrite the response `model` field back into the alias — re-aliasing response payloads is a deliberate non-goal and a contract change if introduced.
- Streaming is a pure pass-through: the gateway does not parse or re-serialize SSE events, never injects `stream: false` into a non-streaming body, and never converts between stream and non-stream — which of the surface's methods stream is the OpenAI protocol's own fact (ADR-019 D5); every upstream chunk is flushed immediately (no whole-stream buffering), and the upstream request is aborted when the client disconnects. See [openai-compatible.md](../domains/upstreams/openai-compatible.md).
- Only `Content-Type` and `Accept` carry a contract across this boundary and are the only client headers the openai-compatible upstream relays to the provider; the other client headers (minus the drop list — the client `Authorization` and the hop-by-hop headers `Connection`, `Transfer-Encoding`, …) are handed to the upstream layer best-effort and dropped by its whitelist. The `X-Session-Id` header is additionally read at the edge for session affinity ([ADR-009](../decisions/session-affinity.md), Session affinity below) and handed on the same best-effort terms. The client's `Authorization` header is not part of this boundary — it is dropped at the edge (next bullet).
- Authorization policy: when the `clients` block is configured, the client authenticates with `Authorization: Bearer <apiKey>` at the gateway edge ([ADR-007](../decisions/gateway-auth.md), Authentication above); the gate consumes that header, and it is never forwarded upstream. Without a `clients` block the header is simply dropped at the edge as before. In both modes the upstream authenticates with `Authorization: Bearer <apiKey>` taken from its own upstream config (see [gateway-upstream.md](gateway-upstream.md)) — client-supplied credentials never travel upstream.
- `GET /llm/v1/models` — and its single-entry retrieval `GET /llm/v1/models/:alias` — is answered entirely from the routing table's current build plus the in-memory alias-metadata fold (`buildAliasMetadata` over the metadata store's current slice, against the store's current `models` block): no upstream is contacted, so the endpoints cannot degrade — they list config or the config was empty, and an unknown or ACL-denied alias costs no upstream contact either. With a clients block the list is scoped to the authenticated client's aliases ([ADR-008](../decisions/alias-table-routing.md)), and a runtime models mutation ([ADR-013](../decisions/runtime-management-crud.md)) is visible here on the next request without a restart.
- Request bodies are read under a hard size cap: the dispatch buffers the body to read `model` — the raw bytes via `readRawBody` (the JSON plan parses them itself), the multipart form via `readMultipartForm` with the raw bytes kept (both `src/httpapi/body.ts`) — so a body beyond the cap (`server.maxRequestBodyBytes` — default 4 MiB, `src/config/schema.ts`) is answered 413 before any upstream contact and never reaches an upstream. A multipart form that the boundary grammar cannot explain, or one without a usable `model` part, is answered 400 before any upstream contact; its file payloads are never decoded or logged, and the affinity fallback reads a `user` form part exactly like the JSON field (ADR-009).

## Error Propagation

Every gateway-generated error is returned as an OpenAI-compatible error envelope with an HTTP status:

```json
{
  "error": {
    "message": "The model 'nope' does not exist",
    "type": "invalid_request_error",
    "param": "model",
    "code": "model_not_found"
  }
}
```

| Failure | Status | `error.type` | `error.code` | Source |
| ------- | ------ | ------------ | ------------ | ------ |
| `/llm/v1/*` with a configured `clients` block: no Bearer credential (missing header, foreign scheme, empty credential) | 401 | `authentication_error` | `authentication_required` | gateway ([ADR-007](../decisions/gateway-auth.md)) |
| `/llm/v1/*` with a configured `clients` block: Bearer key matches no configured client | 401 | `authentication_error` | `invalid_api_key` | gateway ([ADR-007](../decisions/gateway-auth.md)) |
| `model` is a configured alias the authenticated client is not allowed to address | 403 | `invalid_request_error` | none (`param: "model"`) | gateway ([ADR-008](../decisions/alias-table-routing.md)) |
| `model` is not a configured alias | 404 | `invalid_request_error` | `model_not_found` | gateway ([ADR-008](../decisions/alias-table-routing.md)) |
| Malformed JSON body / malformed multipart form / body without `model` | 400 | `invalid_request_error` | provider-style message, no `code` | gateway |
| Request body over the gateway's configured size cap (`server.maxRequestBodyBytes` — default 4 MiB, validated in `src/config/schema.ts`, enforced in `src/httpapi/body.ts`) | 413 | `invalid_request_error` | `request_too_large` | gateway |
| Management-surface CRUD delete whose target live configuration still references — an upstream named by a `models[].routes[]` entry, a model named by a client's alias ACL ([ADR-013](../decisions/runtime-management-crud.md) D6, no cascades) | 409 | `invalid_request_error` | `resource_in_use` | gateway ([gateway-management.md](gateway-management.md)) |
| Known upstream, upstream returned 4xx/5xx | upstream status | upstream value (proxied) | upstream value (proxied) | provider |
| Upstream returned non-JSON / empty error body | 502 | `api_error` | `upstream_error` | gateway-synthesized |
| Upstream unreachable, connect/response timeout (non-streaming) | 504 | `api_error` | `upstream_timeout` | gateway-synthesized |
| Socket death before the first byte on an `opencode-free` route (the provider cut the connection — non-streaming) | 504 | `api_error` | `upstream_connection_error` | gateway-synthesized |
| TLS verification failure on a pinned upstream (`tlsFingerprint` configured) | 502 | `api_error` | `upstream_tls_error` | gateway-synthesized |
| The upstream's configured outbound proxy refused or failed the connection (`proxy` configured — [ADR-015](../decisions/per-upstream-outbound-proxy.md)) | 502 | `api_error` | `upstream_proxy_error` | gateway-synthesized |
| Every route of the addressed alias currently unhealthy (open cooldown, or its half-open probe in flight) | 503 | `api_error` | `upstream_unavailable` | gateway ([load-balancing.md](../domains/load-balancing.md)) |

Rules:

- The gateway never wraps an already-OpenAI-shaped upstream error in another envelope — upstream error status + body pass through byte-for-byte. A relayed 5xx or 429 additionally fails the route over to the alias's next eligible route first ([load-balancing.md](../domains/load-balancing.md)); the client sees that upstream failure only when no eligible route remains — relayed byte-for-byte then. Client-caused 4xx never trigger failover.
- The two refusal answers never mix: a quota/rate `429` (with its `Retry-After`) means the upstream refused this session or budget — the route is reachable and stays eligible for other conversations; the gateway-wide `503 upstream_unavailable` means every route of the alias is hard-down (5xx-class cooldowns or an in-flight probe) — answered before any upstream contact. A quota-dead alias keeps answering the honest relayed 429 to every conversation; it never degrades into the 503 blanket.
- `upstream_tls_error` exists only on pinned upstreams (a configured `tlsFingerprint` — [ADR-004](../decisions/per-upstream-tls-pinning.md)): the message states the fact of the pin mismatch and never certificate material; without a pin, a TLS failure maps to `upstream_timeout`.
- `upstream_connection_error` exists only on `opencode-free` routes: the relay splits its `504` transport classes — its own first-byte budget stays `upstream_timeout`, a socket death before the first byte is `upstream_connection_error`; the `openai-compatible` module answers every unreachability with `upstream_timeout`. The dispatch treats it as any other pre-first-byte failure — the failover applies immediately ([load-balancing.md](../domains/load-balancing.md)).
- `upstream_proxy_error` exists only on upstreams with a configured `proxy` ([ADR-015](../decisions/per-upstream-outbound-proxy.md)) and only when the *proxy* refused or failed the connection (a refused `CONNECT`, a SOCKS dial that could not reach the upstream): the message states the fact and names neither proxy credentials nor the target's bytes. An `http://` proxy that is merely down or times out, and a target that dies behind a live tunnel, are plain unreachability — `upstream_timeout`; a `socks5://` proxy the bridge could not dial is the marked `502` above — `upstream_proxy_error`; a pin decision through a proxy stays `upstream_tls_error`.
- A mid-stream failure never becomes a JSON error: once the SSE response has started, only SSE bytes flow; the gateway ends the stream (aborts upstream, closes the response) and logs. JSON errors are possible only before the first byte of the response.
- The envelope mapper is shared across gateway surfaces: gateway-generated failures on the management prefix `/api/*` — the status probe, the runtime CRUD (its `400` validation answers and `409 resource_in_use` refusals included) — use the same shape via the same `src/httpapi/errors.ts` — see [gateway-management.md](gateway-management.md).
- No error responses on this boundary use any format other than the envelope above.

## Breaking Change Checklist

Derived from the actual coupling of this boundary:

1. **Model id scheme (aliases, [ADR-008](../decisions/alias-table-routing.md))** is coupled to the `models` config block, the per-client ACL (`clients[].models`), `GET /llm/v1/models`' catalog, model lookup in the router, and every doc/config example. Changing the alias grammar, the resolution semantics, or the ACL rule requires updating this contract, [gateway-upstream.md](gateway-upstream.md) (the model-rewrite rule), [routing.md](../domains/routing.md), and README/config examples. The scheme is effectively irreversible once clients persist aliases — changing it passes the ADR bar (see META.md Update Protocol) and rewrites [ADR-008](../decisions/alias-table-routing.md) in place first.
2. **Endpoint set and paths (`/llm/v1/models`, `/llm/v1/models/:alias`, and the canonical method table's adopted surface — the JSON methods `chat/completions`, `completions`, `embeddings`, `moderations`, `images/generations`, `audio/speech`, `responses`, `reasoning` and the multipart methods `images/edits`, `images/variations`, `audio/transcriptions`, `audio/translations` — [ADR-019](../decisions/full-openai-method-surface.md))** — OpenAI clients hardcode protocol paths relative to a fixed baseURL, here `<host>/llm/v1`. The namespace split (LLM `/llm/v1/*`, management `/api/*`, SPA `/ui/*`) is fixed by [ADR-005](../decisions/gateway-surface-namespace.md), decided pre-release and cut in place: path edits are direct edits to the affected contracts (no aliases, no supersede chains), with the namespace decision itself recorded in the ADR. Adding, removing, or renaming endpoints — or moving the mount point post-release — passes the ADR bar and updates [data-flow.md](../architecture/data-flow.md) and this contract.
3. **Error envelope fields (`error.message` / `error.type` / `error.param` / `error.code`) and the status mapping table** — clients parse them; any change breaks every client and must update `src/httpapi/errors.ts` and this contract together.
4. **Authorization contract** (clients configured → Bearer required at the edge; the client `Authorization` never forwarded; upstream auth is the upstream's config `apiKey` — [ADR-007](../decisions/gateway-auth.md)) — changing the gate (scheme rules, 401 codes, the gating condition) or changing which credentials reach upstreams changes the security posture: update [security-model.md](../architecture/security-model.md) and [gateway-upstream.md](gateway-upstream.md) in the same change. The per-client alias ACL is enforced ([ADR-008](../decisions/alias-table-routing.md): 403 semantics, catalog scoping); relaxing or re-scoping it (e.g. requiring keys unconditionally, changing the 403 rule) is client-visible and passes the ADR bar first.
5. **Streaming pass-through rule** (no parsing, no buffering, verbatim bytes, disconnect aborts upstream) — replacing it with parsed/re-serialized streaming changes latency and backpressure behavior; update [openai-compatible.md](../domains/upstreams/openai-compatible.md) and this contract together.
6. **Response-body pass-through rule** (no `model` rewrite in responses) — introducing response transformations is a contract change: update this contract before implementing.
7. **Catalog entry shape** — the base four keys (`id`, `object`, `created`, `owned_by`) and the optional alias-metadata projection (`limit`, `capabilities`, `modalities`) are the routing domain's aggregate surfaced to clients: their presence rules, key names, or wire meanings (`0 == undeclared`, the full-four-flag gate) are pinned by this contract and [routing.md](../domains/routing.md) "Alias metadata" together — adding fields is additive, renaming or removing one, or changing when it appears, is client-visible and updates both documents in the same change.
8. **The machine-readable mirror** (`GET /docs/openapi.json` — [ADR-012](../decisions/openapi-docs-surface.md), [api-docs.md](../domains/api-docs.md)) — an OpenAPI projection of this contract generated at build time: any endpoint, shape, or status-mapping change above updates its `describeRoute` config, the `OPENAPI_ROUTES` row, and the zod schema in `src/httpapi/openapi.ts` in the same change, then `bun run apidocs` regenerates `dist/openapi.json` — the sync guard (document ≡ `OPENAPI_ROUTES` ≡ the mounted surface, `src/httpapi/openapi.test.ts`) fails until all three agree, and the prose contract stays authoritative wherever the projection disagrees.
