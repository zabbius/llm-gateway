# ADR-022: The upstream response boundary — the gateway's own ProxyResponse

## Status

Accepted

## Context

`Upstream.forward()` returned the platform's `Response`: an upstream handed the dispatch a Bun/undici response object it had built — sometimes a verbatim relay of its provider fetch, sometimes a synthesized envelope (the 502/504 gateway-generated failures). The dispatch classified, marked, relayed and finally returned that object to the client more or less as received. Two costs follow from the platform type at the boundary. The response bytes do not cross any gateway-owned code on their way out — the relay is the object — so a future on-the-fly analysis or transformation of answers (the gateway's stated direction) has no seam to live in. And the boundary's contract is phrased in the platform's vocabulary (a full HTTP response semantics, including a status-text and body-nullability dance) instead of the domain's: exactly three facts cross it — status, headers, bytes.

## Decision

- **D1 — `forward()` returns `ProxyResponse`** (`upstreams/upstream.ts`): the gateway domain's own type carrying `status`, `headers` (the relayed header bag, hop-by-hop already stripped by the upstream) and `body` — the bytes as a `ReadableStream`. SSE flows through the type unbuffered, byte-for-byte; the gateway never parses SSE (ADR-018 D5 is unchanged).
- **D2 — The HTTP edge is the only platform-`Response` construction.** The dispatch wraps a relayed `ProxyResponse` into the client-facing `Response` at its relay points (`edgeResponse`) and nowhere else; the gateway-fabricated answers (the dispatch's own `503 upstream_unavailable`, the error mapper's envelopes) are built as `Response` objects by the HTTP layer, as before. An upstream never constructs a client-facing `Response`.
- **D3 — Synthesized upstream failures carry their bytes through the boundary too.** The 502/504 envelopes an upstream synthesizes (`upstream_error`, `upstream_timeout`, `upstream_tls_error`, `upstream_proxy_error`, the opencode-free `not_implemented` and the short local 429) are `ProxyResponse` objects whose bodies ride `byteStream` — the failure envelope is data like any other answer, and the failure classifier reads only `status`, unchanged (ADR-020 semantics untouched).
- **D4 — Byte helpers live in the contract module.** `byteStream` (fixed bytes as a one-chunk stream) and `toProxyResponse` (a fetch-`Response` adapter for the relay seams) are the boundary's vocabulary; the pass-through upstreams adapt their provider legs through them explicitly, so every relayed byte visibly crosses gateway code.

## Consequences

Positive:

- The bytes answer the gateway's question on their way out: the seam for future on-the-fly answer analysis/transformation exists, and every relay site names its three facts explicitly.
- The upstream contract's type is the domain's own — no platform response semantics leak into `upstreams/`, and test mocks describe answers in three fields instead of constructing HTTP objects.
- The relay submodule (`opencode-free`) adopts the same boundary through the shared `upstreams/` mount address (ADR-017 D6), so parent and submodule cannot disagree about the answer type.

Negative:

- One explicit construction per relay site — a thin wrapping step the platform type used to skip.
- Test child scripts and mock helpers that read answers as `Response` objects needed the edge construction repeated at their own seams (the tests play the HTTP edge, which is exactly where that construction belongs).

## Alternatives Considered

- **(a) Keep the platform `Response` as the boundary type:** rejected — the relay was invisible (the object crossed the boundary as itself), the domain contract was phrased in platform vocabulary, and the planned on-the-fly answer processing had no seam.
- **(b) A fully custom body type (own reader loop instead of `ReadableStream`):** rejected — the stream is the zero-copy path for SSE passthrough (ADR-018 D5); a custom reader would buffer or copy bytes the gateway never needs to touch.
- **(c) Move the response framing into the dispatch (upstreams return raw bytes + status, no headers):** rejected — the upstream owns its dialect's header policy (the framing-header strips of the decoded-body transports, the hop-by-hop set); the boundary carries the upstream's header verdict verbatim.

## Related

- [upstream-contract.md](../domains/upstreams/upstream-contract.md) — the interface this ADR reshapes
- [gateway-upstream.md](../contracts/gateway-upstream.md) — the mirrored boundary contract
- [ADR-018](./018-full-openai-method-surface.md) — the SSE semantics that stay byte-for-byte through the new type
- [ADR-017](./017-per-type-upstream-configs.md) — the submodule mount the boundary change had to reach
