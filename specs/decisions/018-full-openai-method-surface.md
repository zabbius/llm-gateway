# ADR-018: The canonical method surface — the completion pair through one shared pipeline

## Status

Accepted

## Context

The gateway's OpenAI surface is the completion pair: `POST /llm/v1/chat/completions` and `POST /llm/v1/completions`, dispatched through the shared pipeline (alias resolution, per-client ACL, balancing/failover, session affinity, the `model` rewrite, `forward()`). The OpenAI client protocol defines many more model-named calls — embeddings, moderations, the Responses API, image and audio methods — and an earlier revision of this decision adopted the whole set through one canonical method table. The adopted scope is now deliberately narrower: every method the surface serves must be one the gateway's actual deployments route — and the shipped upstream types (a pass-through OpenAI-compatible provider and the opencode-free free-tier chat relay) carry a chat-shaped contract. Methods beyond the completion pair crossed the pipeline as table entries but answered, in practice, whatever the upstream made of an unrelated path — surface area without a served use case, plus a multipart body path (`buffer → rewrite the model part → rebuild per attempt`) whose only callers were the image and audio methods that deployments do not route.

The question stays the one this decision originally answered: how does the served surface stay one pipeline across its methods, and where does the surface's definition live so client routes, dispatch and upstream contract cannot drift apart?

## Decision

- **D1 — Full-pipeline extension.** Every method on the surface crosses the whole pipeline: the client route mounts under `/llm/v1` behind the client Bearer gate ([ADR-007](./007-gateway-auth.md)), the dispatch resolves the alias and enforces the per-client ACL ([ADR-008](./008-alias-table-routing.md)), selects a route with failover and session affinity ([ADR-024](./024-persistent-derived-session-ids.md)), rewrites `model` to the selected route's provider-native model, and forwards through the unchanged `Upstream.forward()` contract. No method gets a special-purpose path around the pipeline; a method's only per-method knowledge is its table entry.
- **D2 — The canonical method table** (`upstreams/methods.ts`) **is the single registry of the surface.** Per method: `path` (the `/llm/v1` suffix and the upstream path relative to `baseUrl` are the same string — the LLM namespace mirrors the upstream `/v1`) and `httpMethod`. The table is frozen shared vocabulary with no imports; client routes, the dispatch and the upstream contract consume it. Nothing outside the table is routed — an unknown path answers the envelope 404.
- **D3 — Method set = the completion pair.** `chat/completions` and `completions`, both POST, both JSON bodies carrying a required `model` field. The previously adopted embeddings, moderations, responses, reasoning, image and audio methods are not on the surface: they are not in the table, not routed, and answer the envelope 404 like any unknown path — as do the always-deferred group-C management objects (files, fine-tuning, batches).
- **D4 — Every adopted method is model-scoped.** Both request schemas carry `model` (required), so alias resolution and the model rewrite apply uniformly.
- **D5 — SSE semantics copy the server's behavior; conversion is the upstream's dialect affair.** The gateway streams when and only when the client asked to stream (`stream: true` in, event stream out), and it never injects `stream: false`, never parses SSE, never converts between stream and non-stream at the gateway. What a non-streaming client receives when its upstream dialect only streams — and vice versa — is decided inside the upstream's `forward()`, the same place dialect translation already lives (a converting upstream buffers or synthesizes its own dialect internally; the pass-through openai-compatible module keeps relaying verbatim). SSE that has started is never followed by a JSON error — the existing idle-timeout behavior is unchanged.
- **D6 — `GET /llm/v1/models/{alias}` is served from the catalog only.** A retrieve-model-style lookup of a single alias answers from the gateway's alias catalog, scoped to the authenticated client's ACL (an alias outside the ACL answers `model_not_found`, like the list route), and never contacts an upstream — exactly the data discipline of `GET /llm/v1/models` ([ADR-008](./008-alias-table-routing.md)). It is not a passthrough of the provider's retrieve-model API, and it is a catalog read, not a table entry.

## Consequences

Positive:

- The surface grows by data: a new method is one frozen table entry plus its route mount, and the dispatch, the upstream contract and the tests read the same table — the route list cannot drift from what upstreams expect.
- The served set equals the routed set: every path the gateway mounts is a call its deployments make, and the request-body grammar stays pure JSON (no multipart parser, no buffered forms, no per-attempt form rebuilds at the gateway).
- `GET /llm/v1/models/{alias}` closes the SDK gap where a client resolves one model before calling, without adding a single upstream call.
- The completion dispatch, the balancer, session affinity and the error envelope carry no per-method branching — two table rows over one loop.

Negative:

- An OpenAI SDK client calling an unadopted method (embeddings, transcription, …) receives the envelope 404 instead of a relayed provider answer. The error is explicit and immediate; restoring a method is one table entry, one mount, one schema — the pipeline is already there.
- The deferred non-POST verbs exist in no type today: a future `GET`/`DELETE` surface method re-introduces the verb union into the table and the `ProxyRequest` contract.

## Non-Goals

- **Group C methods (files, fine-tuning, batches)** — deferred: object-management flows (upload, polling, pagination) without a rewrite-worthy `model` field; their CRUD semantics deserve their own decision. They answer the envelope 404.
- **The image and audio methods, embeddings, moderations, the Responses API and the reasoning method** — unadopted: not routed, no request schemas, no upstream paths. A deployment that needs one adds it back through the table (D2) — deliberately, with its own request grammar, not by growing the surface silently.
- **Per-upstream capability declaration** — no config field or descriptor says which methods an upstream supports; every alias routes every adopted method to all of its routes, and a provider lacking a method answers its own 4xx, relayed unchanged. Introducing capability metadata passes the ADR bar.
- **Gateway-side stream↔non-stream conversion** — the gateway never injects `stream: false` and never parses or synthesizes SSE ([client-gateway.md](../contracts/client-gateway.md) pass-through rules); conversion belongs to a translating upstream's internals if its provider dialect needs it.
- **Arbitrary-path catch-all proxying** — client URLs are never proxied as-is; only table methods exist on the surface.
- **Upstream retrieve-model passthrough for `GET /llm/v1/models/{alias}`** — catalog only (D6); the gateway never resolves an alias to a provider-side model-listing call.

## Alternatives Considered

- **(a) The full twelve-method surface (the earlier revision of this decision):** rejected — ten of the twelve methods had no serving deployment, and the four multipart entries dragged a buffered-form rewrite path (D6 of the earlier revision) whose maintenance cost was not carried by any caller. The method table keeps the door open: re-adopting a method is data, not a redesign.
- **(b) A wildcard `/llm/v1/*` catch-all proxy:** rejected — it bypasses alias resolution for non-model methods, adds ungated-surface surprise (SECURITY.md hard constraint 10), and cannot enforce the ACL or the model rewrite it does not understand; the method table keeps the surface explicit and enumerable.
- **(c) Gateway-side stream conversion (inject `stream: false`, buffer SSE, synthesize JSON):** rejected — it breaks verbatim streaming, buffers unbounded response bytes at the gateway, contradicts "the upstream never fabricates a success response", and makes every upstream's dialect the gateway's problem; D5 keeps the gateway answer-agnostic.
- **(d) Literal routes per method:** rejected — each addition copies the alias/ACL/balancing/rewrite wiring, and the upstream boundary's path list stays comment-maintained; the first spec drift is a matter of time.

## Related

- [upstream-contract.md](../domains/upstreams/upstream-contract.md) — the contract this ADR shapes: the table reference, the dialect/SSE language
- [gateway-upstream.md](../contracts/gateway-upstream.md) — the mirrored boundary contract
- [client-gateway.md](../contracts/client-gateway.md) — the client surface the table mounts onto (Bearer gate, error envelope, streaming rules)
- [ADR-007](./007-gateway-auth.md), [ADR-008](./008-alias-table-routing.md), [ADR-024](./024-persistent-derived-session-ids.md) — the pipeline every table method crosses
- [ADR-005](./005-gateway-surface-namespace.md) — the `/llm/v1` namespace the table's paths mount under
