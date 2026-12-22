# ADR-019: The full OpenAI method surface — one canonical method table through the whole pipeline

## Status

Accepted

## Context

The gateway's OpenAI surface today is two completion methods: `POST /llm/v1/chat/completions` and `POST /llm/v1/completions`, mounted as literal routes in the HTTP layer and dispatched through the shared pipeline (alias resolution, per-client ACL, balancing/failover, session affinity, the `model` rewrite, `forward()`). The OpenAI client surface is much wider: embeddings, moderations, the Responses API, the reasoning method, image generation/edit/variation and audio speech/transcription/translation are the calls an SDK client makes with a model name — exactly the calls aliases and load balancing exist for. Spreading the next ten methods as ten more literal routes would copy the pipeline wiring per route and leave the upstream boundary's path list maintained by comment.

Two structural facts make this more than route duplication. First, several methods carry multipart bodies (audio transcriptions/translations, image edits/variations) — the dispatch's read-parse-re-serialize JSON path cannot rewrite their `model` field, and a relayed stream cannot serve a per-failover-attempt rewrite at all. Second, the surface decomposes into groups that differ in conversion needs and management semantics, so the adopted scope must be decided deliberately instead of growing by accretion — in particular whether file management, fine-tuning and batches belong on an alias-routing gateway at all.

The question: which OpenAI methods does the gateway expose, how does the dispatch stay one pipeline across JSON and multipart bodies, and where does the surface's definition live so client routes, dispatch and upstream contract cannot drift apart?

## Decision

- **D1 — Full-pipeline extension.** Every method on the surface crosses the whole pipeline: the client route mounts under `/llm/v1` behind the client Bearer gate ([ADR-007](./gateway-auth.md)), the dispatch resolves the alias and enforces the per-client ACL ([ADR-008](./alias-table-routing.md)), selects a route with failover and session affinity ([ADR-009](./session-affinity.md)), rewrites `model` to the selected route's provider-native model, and forwards through the unchanged `Upstream.forward()` contract. No method gets a special-purpose path around the pipeline; a method's only per-method knowledge is its table entry.
- **D2 — The canonical method table** (`upstreams/methods.ts`) **is the single registry of the surface.** Per method: `path` (the `/llm/v1` suffix and the upstream path relative to `baseUrl` are the same string — the LLM namespace mirrors the upstream `/v1`), `httpMethod`, `bodyKind` (`"json" | "multipart"`), and `modelScoped` (whether the dispatch resolves and rewrites a `model` field). The table is frozen shared vocabulary with no imports; client routes, the dispatch and the upstream contract consume it. Nothing outside the table is routed — an unknown path answers the envelope 404 as today.
- **D3 — Method set = groups A+B+D; group C is deferred.** Adopted now, twelve methods: **group A** — the JSON text/classification methods `chat/completions`, `completions`, `embeddings`, `moderations`, `responses`, `reasoning`; **group B** — the image methods `images/generations` (JSON), `images/edits` and `images/variations` (multipart); **group D** — the audio methods `audio/speech` (JSON), `audio/transcriptions` and `audio/translations` (multipart). **Group C** — file management, fine-tuning, batches (`files/*`, `fine_tuning/*`, `batches`) — is explicitly deferred: not in the table, not routed, answered by the envelope 404.
- **D4 — Every adopted method is model-scoped.** All twelve request schemas carry a `model` field — required, or optional with a provider default (`moderations`, the DALL·E image methods) — so alias resolution and the model rewrite apply uniformly. `modelScoped: false` exists in the type for the deferred non-model methods (catalog reads, group C management objects) and stays unused by the adopted set.
- **D5 — SSE semantics copy the server's behavior; conversion is the upstream's dialect affair.** The gateway streams when and only when the client asked to stream (`stream: true` in, event stream out), and it never injects `stream: false`, never parses SSE, never converts between stream and non-stream at the gateway. What a non-streaming client receives when its upstream dialect only streams — and vice versa — is decided inside the upstream's `forward()`, the same place dialect translation already lives (a converting upstream buffers or synthesizes its own dialect internally; the pass-through openai-compatible module keeps relaying verbatim). SSE that has started is never followed by a JSON error — the existing idle-timeout behavior is unchanged.
- **D6 — Multipart rewrite: buffer under the cap, rewrite the model part, rebuild per attempt.** A `multipart/form-data` body is buffered whole under the configured request-body cap (`server.maxRequestBodyBytes` — the same cap that answers 413 for JSON, enforced before any upstream contact), inspected enough to locate and rewrite its `model` form part, and rebuilt for each failover attempt — each attempt may select a different route with a different provider-native model, and a buffered body is single-use per attempt. The binary part payloads (audio/image bytes) are never parsed, transformed, retained beyond the buffered request, or logged; the response side stays a verbatim relay.
- **D7 — `GET /llm/v1/models/{alias}` is served from the catalog only.** A retrieve-model-style lookup of a single alias answers from the gateway's alias catalog, scoped to the authenticated client's ACL (an alias outside the ACL answers `model_not_found`, like the list route), and never contacts an upstream — exactly the data discipline of `GET /llm/v1/models` ([ADR-008](./alias-table-routing.md)). It is not a passthrough of the provider's retrieve-model API.

## Consequences

Positive:

- The surface grows by data: a new method is one frozen table entry plus its route mount, and the dispatch, the upstream contract and the tests read the same table — the route list cannot drift from what upstreams expect.
- Every adopted method inherits the pipeline for free: the client Bearer gate, per-client alias ACL, balancing, health/failover, session affinity and the error envelope apply uniformly, including to multipart methods.
- Multipart support is bounded by construction: the buffering reuses the existing request-body cap and its 413 semantics, so memory per request stays capped and no unbounded stream enters the gateway.
- `GET /llm/v1/models/{alias}` closes the SDK gap where a client resolves one model before calling, without adding a single upstream call.
- The deferred non-POST verbs are covered by the `ProxyRequest` union once — a future `GET`/`DELETE` method extends the table, not the upstream contract.

Negative:

- The gateway becomes a multipart parser for the model part: a body-shape the MVP never inspected now crosses the dispatch buffered whole, and a malformed or oversized multipart form is a new 4xx/413 surface to answer before any upstream contact.
- Buffering adds latency proportional to upload size on the four multipart methods (the JSON methods keep the re-serialization latency they already had).
- Methods the routing table routes but an upstream's provider does not implement surface as the upstream's own verdict, relayed unchanged — without a per-upstream capability model (see Non-Goals), the gateway cannot reject them earlier than the upstream does. The trade-off is accepted as is (D1 — the pipeline and its classification are not special-cased per method): a translating upstream answers such a path with its `501` `not_implemented` envelope — a relayed 5xx, which the existing load-balancing classification reads as a pre-first-byte failure, so the dispatch fails over to the next eligible route and the route's health records the miss; a pass-through upstream relays the provider's own 4xx/404, which stays a client-caused 4xx without failover.
- The alias table's health/affinity semantics now serve ten more methods per alias; a cooldown triggered by, say, a failing transcription call also suspends chat routes on the same route entry (shared per-route health — the deliberate ADR-009 granularity).

## Non-Goals

- **Group C methods (files, fine-tuning, batches)** — deferred, not designed here: they are object-management flows (upload, polling, pagination) without a rewrite-worthy `model` field; their CRUD semantics deserve their own decision. Until then they answer the envelope 404.
- **Per-upstream capability declaration** — no config field or descriptor says which methods an upstream supports; every alias routes every adopted method to all of its routes, and a provider lacking a method answers its own 4xx, relayed unchanged. Introducing capability metadata passes the ADR bar.
- **Gateway-side stream↔non-stream conversion** — the gateway never injects `stream: false` and never parses or synthesizes SSE ([client-gateway.md](../contracts/client-gateway.md) pass-through rules); conversion belongs to a translating upstream's internals if its provider dialect needs it.
- **Streaming multipart pass-through** — the `model` rewrite requires the whole form before route selection, so multipart bodies are buffered by design; a streaming relay that skips the rewrite is not provided.
- **Arbitrary-path catch-all proxying** — client URLs are never proxied as-is; only table methods exist on the surface.
- **Upstream retrieve-model passthrough for `GET /llm/v1/models/{alias}`** — catalog only (D7); the gateway never resolves an alias to a provider-side model-listing call.

## Alternatives Considered

- **(a) Literal routes per method (status quo, scaled):** rejected — each of the ten additions would copy the alias/ACL/balancing/rewrite wiring, and the upstream boundary's path list would stay comment-maintained; the first spec drift is a matter of time.
- **(b) A wildcard `/llm/v1/*` catch-all proxy:** rejected — it bypasses alias resolution for non-model methods, adds ungated-surface surprise (SECURITY.md hard constraint 10), and cannot enforce the ACL or the model rewrite it does not understand; the method table keeps the surface explicit and enumerable.
- **(c) Gateway-side stream conversion (inject `stream: false`, buffer SSE, synthesize JSON):** rejected — it breaks verbatim streaming, buffers unbounded response bytes at the gateway, contradicts "the upstream never fabricates a success response", and makes every upstream's dialect the gateway's problem; D5 keeps the gateway answer-agnostic.
- **(d) Multipart without buffering (model injected as a query parameter or an appended form part):** rejected — providers read `model` from the form; a duplicated or out-of-band model is dialect-specific behavior at the gateway, exactly what the upstream contract forbids, and per-attempt rewrite would still be impossible for a streamed form.
- **(e) Adopt group C together with A+B+D:** rejected for now — file/fine-tuning/batch objects have no alias story (no `model` field to rewrite) and their write/poll semantics would stretch the completion dispatch; deferring keeps the adopted set uniform (D4).

## Related

- [upstream-contract.md](../domains/upstreams/upstream-contract.md) — the contract this ADR extends: the verb union, the table reference, the dialect/SSE language
- [gateway-upstream.md](../contracts/gateway-upstream.md) — the mirrored boundary contract
- [client-gateway.md](../contracts/client-gateway.md) — the client surface the table mounts onto (Bearer gate, error envelope, streaming rules)
- [ADR-007](./gateway-auth.md), [ADR-008](./alias-table-routing.md), [ADR-009](./session-affinity.md) — the pipeline every table method crosses
- [ADR-005](./gateway-surface-namespace.md) — the `/llm/v1` namespace the table's paths mount under
