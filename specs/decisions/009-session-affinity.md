# ADR-009: Session affinity on the completion surface

## Status

Superseded by [ADR-025](./025-persistent-derived-session-ids.md)

## Context

With alias-table routing ([ADR-008](./008-alias-table-routing.md)) and the route balancer ([load-balancing.md](../domains/load-balancing.md)), consecutive requests for one alias rotate across its routes. Some upstream workloads are session-shaped: conversation context cached at a provider, per-route warm state, or paid session establishment. Clients cannot get continuity from a rotation that changes routes per request, but sticky routing must coexist with the health machinery (a session is never pinned to a failing route) and the OpenAI surface gains no new response fields, endpoints, or body transformations.

The two explicit key carriers — the `X-Session-Id` request header and the OpenAI `user` body field — leave the dominant workload unserved: a stock OpenAI client sends plain `messages` with neither, and every turn of one dialog rotates. The chat surface itself already carries the session identity: `messages` grows turn-over-turn and stays prefix-stable, because clients append turns and earlier entries remain byte-identical. A content-derived key recovers the session from the history the protocol already sends, with no client cooperation at all.

## Decision

Completion requests may carry a **session-affinity key**, resolved in fixed priority:

1. the `X-Session-Id` request header, when present and non-empty;
2. else the OpenAI `user` body field (the JSON member, or the multipart form part of the same name), when a non-empty string;
3. else — on the JSON methods — the **derived conversation key** of the request's `messages` (rolling-chain attribution, below), carried with its continuation prefixes;
4. else no key — the request is served by the pure balancer choice.

An explicit key always wins: with a header or `user` present the derivation is skipped entirely and no prefixes are carried. The derivation is read-only over the already-parsed body: a non-array or empty `messages` yields no key, and the request stays keyless without a 4xx. The multipart methods keep the explicit-only key.

The `X-Session-Id` header is recognized at the gateway edge; it is not in the drop list and crosses into the upstream layer best-effort like any other client header — the openai-compatible upstream's outbound whitelist relays only `Content-Type`/`Accept` to the provider, so the header never reaches a provider ([gateway-upstream.md](../contracts/gateway-upstream.md)).

### The derived conversation key (rolling-chain attribution)

`src/gateway/conversation-key.ts` derives from `messages` a chain `h_1..h_n` where `h_i` is the sha256 over the previous digest and the canonical JSON of the `i`-th message, seeded with the domain tag `llm-gateway/affinity/conv/v1` (`CONVERSATION_KEY_TAG`). Canonical JSON sorts object keys recursively and preserves array order, so key order and whitespace differences between requests change nothing; array order — the turn order — is the session's substance. The chain is prefix-stable: growing a conversation keeps every earlier digest byte-identical.

The request's canonical key is the last chain digest namespaced as `conv:<hex64>`. With it travel **continuation candidates**: the canonical keys of the input minus its last 2, 3, and 4 messages, in that order and only where they exist (a 2-message conversation has none, a 3-message one only minus-2). They are the keys a predecessor turn stored its binding under — so a plain (+2), an agent-style (+3), or a longer (+4) growth step each finds it. A single request appending more than four messages lands outside the candidate window and conservatively starts a fresh session.

### Binding lifecycle

Bindings are composite `alias + "\n" + key` → routeId (the alias grammar excludes whitespace, so the composite is injective), live only in memory, in an LRU map bounded at `AFFINITY_MAX_ENTRIES = 10_000` entries across all aliases (module constant in `src/gateway/balancer.ts`) — client-supplied keys cannot grow it without bound — and die on restart; a routing-table rebuild (a runtime models mutation, [ADR-013](./013-runtime-management-crud.md) D9) drops them with the old build's health state. Affinity is a best-effort optimization, never a guarantee, and the gateway advertises no session semantics beyond sticky-while-possible.

- **Pre-bind**: selection probes the canonical composite first, then each continuation-prefix composite in order; the first eligible hit is an affinity win for the whole session. On a prefix hit the canonical key is bound to the hit route before the strategy scan is reached, so the request's outcome always lands on a live binding.
- **Migration** — the rule for every key source alike (header, `user`, derived): a pre-first-byte failure of the route a binding names releases the binding; the request continues down the failover list, and its success re-binds the key wherever it lands — the session continues on the new upstream. A schedule-scanned attempt (the bound route was ineligible) keeps the binding: only a failure of the bound route itself releases it.
- **Cleanup on success**: a success re-binds the canonical key to the route that served it and drops the alias's prefix composites consulted for that request — the canonical binding now carries the session, and the map holds roughly one entry per live dialog.
- A sticky pick is an actual selection: it requires the bound route to be eligible (untried in this request, healthy per the breaker) and advances the rotation pointer like any other pick; a cooldown-expired bound route is picked as the half-open probe. An ineligible bound route falls through to the strategy schedule with the binding retained.

**False merging** is the derivation's accepted limitation: content-derived keys carry no client identity, so distinct conversations whose `messages` are byte-identical — a shared system prompt plus an identical first turn is enough — derive one key and share one binding, receiving same-route continuity together. That failure mode is a suboptimal route choice, never an incorrect answer. The failure mode in the other direction is conservative: editing, trimming, or summarizing history changes the chain, and the conversation deliberately continues as a new session.

## Consequences

Positive:

- Session-shaped workloads get same-route continuity with zero protocol change — including the dominant bare-`messages` client, which sends nothing extra.
- Conversation growth re-finds its binding through the continuation prefixes, and every success collapses the session back to one map entry (consumed prefixes are dropped).
- The migration rule keeps every health, cooldown, and failover rule of the balancer in force: a session is never pinned to a failing route.
- The LRU bound caps memory regardless of key cardinality or length.

Negative:

- Affinity is best-effort: restart, eviction, cooldown-driven skips, and failover silently move sessions; clients that require hard pinning cannot rely on it.
- False merging: byte-identical histories from different clients share a binding; the candidate window is ±4 messages, so a larger single append conservatively re-sessions, and every history edit re-sessions too.
- Keyless requests and differently-keyed requests share the rotation, so affinity does not reserve route capacity.
- The derivation's format is pinned by the domain tag: a canonicalization or window change mints a new key namespace in the same change, and existing derived sessions conservatively re-bind (in-memory anyway).

## Alternatives Considered

- **Header-only affinity (no derivation)** — rejected: it leaves the dominant workload — stock clients that send neither `X-Session-Id` nor `user` — rotating turn-by-turn, which is exactly the session shape this decision exists to serve.
- **Config-driven key fields (list of headers/fields to try)** — rejected for the MVP: no demonstrated need beyond the OpenAI-native candidates plus the derived key; the fixed priority keeps the surface grammar stable. Promoting it to config later is a deliberate contract change (see Extension Points in [load-balancing.md](../domains/load-balancing.md)).
- **Content-blind hashes over the raw request** — rejected: hashing the raw bytes (or any fixed fingerprint of the body) is not prefix-stable — an appended turn, reformatted JSON, or a different key order all change the hash, so every turn of every dialog would look like a new session. The rolling chain over recursively canonicalized messages is the design point.
- **Gateway-minted session id echoed in a response header/field** — rejected: it is a response transformation on the OpenAI surface, which [client-gateway.md](../contracts/client-gateway.md) forbids outside its documented shape.
- **Cookie-based affinity (`Set-Cookie`)** — rejected: same response-transformation objection, and it would split affinity between the LLM and management surfaces ([ADR-007](./007-gateway-auth.md) covers management auth only).
- **Client-IP hashing** — rejected: NAT/proxy setups collapse many clients into one address (over-stickiness) and mobile clients change addresses (false misses); the IP is also not something the OpenAI protocol exposes as a session concept.
- **Consistent-hash ring over sessions** — rejected: it distributes keys across routes without honoring the balancer's health state, and the MVP has a single process; per-key LRU binding achieves stickiness with simpler failure semantics.

## Related Specs

- [Load balancing](../domains/load-balancing.md) — the balancer's affinity map, the selection order (canonical → prefixes → schedule), and the invariants
- [Client ↔ Gateway contract](../contracts/client-gateway.md) — the recognized keys on the completion surface and the client-side history expectation
- [ADR-008](./008-alias-table-routing.md) — the alias table whose routes the bindings point at
