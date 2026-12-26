# ADR-025: Persistent derived session ids (the session directory)

## Status

Accepted — supersedes [ADR-009](./009-session-affinity.md), whose key-priority rule, binding lifecycle, and bounded-map rationale carry forward unchanged.

## Context

[ADR-009](./009-session-affinity.md) gave the completion surface session affinity with the key priority `X-Session-Id` → `user` → derived conversation key, and let the balancer bind whichever key a request carried. Two structural weaknesses remained:

1. **The balancer carried session-identity logic.** The derived key was the conversation turn's canonical `conv:` digest, so a grown dialog no longer matched the key its predecessor turn bound: selection probed the continuation-prefix composites (minus-2/-3/-4) after the canonical one, a prefix hit had to pre-bind the canonical key to the hit route, and every success had to consume the prefixes consulted for that request to collapse the session back to one entry. Continuation matching — knowledge about what makes one dialog — lived inside route selection, where it shaped the `select`/`report` signatures, the probe order, and the failure paths.
2. **A routing-table rebuild re-sessioned every live dialog.** The derived bindings were keyed to the assembled table like the route health ([ADR-013](./013-runtime-management-crud.md) D9), so a runtime models mutation hot-applied without a restart dropped them together with the old build's health state — the next turn of an untouched keyless conversation could land on a different route than its predecessors, the exact discontinuity affinity exists to prevent.

## Decision

The derived conversation turn resolves — before any routing, in the dispatch handler — through an in-memory **session directory** (`src/gateway/session-directory.ts`) that turns it into a stable, minted **session id**, and the balancer binds by that exact id. Continuation matching lives in the directory, never in the balancer.

- **The derivation itself is unchanged** ([ADR-009](./009-session-affinity.md)'s rolling chain): `src/gateway/conversation-key.ts` derives the domain-tagged sha256 chain over `messages` (tag `llm-gateway/affinity/conv/v1`, `CONVERSATION_KEY_TAG`), yielding the canonical `conv:<hex64>` key plus the continuation candidates — the canonical keys of the input minus its last 2..N messages, where N is the configured `affinity.continuationWindowMessages` (default 4 → minus-2/-3/-4, ADR-009's window). A non-array or empty `messages` yields no affinity, and the request stays keyless without a 4xx.
- **One `resolve` walks the whole lifecycle**: idle sessions sweep first (`now − lastSeen > idleTtlMs` — the configured `affinity.sessionIdleSeconds` in ms, default 3600 s, bounded at 7 days); the turn resolves against the digest index — the canonical digest first, then each continuation candidate in order; a hit touches the session's recency and records the turn's canonical digest; a miss mints `sid:<32 hex chars>`; and the entry bound (`SESSION_DIRECTORY_MAX_ENTRIES = 10_000`) LRU-evicts the oldest sessions, each together with every digest it recorded. Client-derived digests cannot grow the directory without bound — ADR-009's LRU rationale, applied one level up.
- **The directory outlives every table rebuild.** It is created beside — not inside — the rebuildable routing-table holder (`src/httpapi/app.ts`): a runtime models mutation resets the balancer's route bindings and health (ADR-013 D9, unchanged) but keeps every session id, so a dialog never loses its identity; its next turn re-binds wherever the fresh rotation lands.
- **The key priority is unchanged**: the `X-Session-Id` header and the `user` body field win exactly as before, and an explicit key never touches the directory — only a keyless JSON chat turn with a derivable history resolves through it.
- **The balancer loses the prefixes**: `select(alias, tried?, affinityKey?)` and `report(selection, ok, affinityKey?, reason?)` carry one exact session id; the probe order, the prefix pre-bind, and the prefix consumption are gone, and `RouteSelection.how` reduces to `affinity|probe|rotation|priority`. The binding map keeps ADR-009's shape — composite `alias + "\n" + key` → routeId, LRU at `AFFINITY_MAX_ENTRIES = 10_000` across all aliases, a success re-binds the key to the serving route, a pre-first-byte failure releases only a binding naming the failed route, an ineligible bound route falls through with the binding kept, and an affinity pick advances the rotation pointer (a cooldown-expired pick occupies the half-open probe).
- **The minted id never reaches the client**: it appears in trace forensics only as a hashed identity (`affinityKey`, sha256-12 via `keyId`), and no response header or body field ever carries it — the OpenAI surface stays untransformed ([client-gateway.md](../contracts/client-gateway.md)).

## Consequences

Positive:

- Selection is exact: one id per session, one binding composite, no probe order to reason about — the continuation knowledge lives in exactly one place (the directory), and the balancer's affinity code shrinks to bind, pick, release.
- Session identity survives a routing-table rebuild: a hot-applied models mutation no longer re-sessions live keyless dialogs mid-conversation; their ids hold while the bindings re-form.
- The idle TTL bounds stale sessions: a dialog resumed after the idle window conservatively starts a fresh session instead of matching a long-dead predecessor, and the TTL plus the entry bound keep the directory finite regardless of key cardinality.

Negative:

- Two bounded in-memory maps (directory, binding map) instead of one, both dying with the process — a restart still re-sessions everything, and the TTL means a paused client's dialog conservatively re-sessions too.
- False merging now sticks at directory granularity: byte-identical histories share one session id and therefore one binding — ADR-009's accepted limitation, unchanged in kind.
- A derivation or window change re-namespaces the digest index, so live derived sessions conservatively re-mint (in-memory anyway — the same consequence ADR-009 carried).

## Alternatives Considered

- **Keep the prefix-probing balancer (ADR-009 as written)** — rejected: it spread session-identity knowledge across selection, report, and the probe order, needed the pre-bind/consume dance to hold one entry per dialog, and still re-sessioned dialogs on every table rebuild — the mechanism this decision removes.
- **Persist the directory** — rejected for now: session affinity is best-effort, in-memory like the binding map and the health state; a durable store is a deployment concern no current deployment asks for, and it would drag a write path into a layer that holds none.
- **Echo the minted id in a response header/field** — rejected: it is a response transformation on the OpenAI surface ([client-gateway.md](../contracts/client-gateway.md) forbids the shape), and it would pin the directory's format into the client contract; the trace's hashed identity is the only window into it.
- **Key the directory per alias** — rejected: the digest index is conversation-scoped, the alias is routing-scoped; a composite index would fork one dialog into per-alias sessions for no benefit, and the binding map already scopes alias from key at bind time.
- **Resolve the session id inside the balancer's `select`** — rejected: the balancer would import the derivation and the digest index — exactly the layering this decision removes; resolution happens once at the edge, before the table is consulted.

## Related Specs

- [Load balancing](../domains/load-balancing.md) — the balancer's exact-key affinity map, the selection order (binding → schedule), and the invariants
- [Configuration](../domains/configuration.md) — the `affinity` block (`sessionIdleSeconds`, `continuationWindowMessages`) feeding the directory
- [Client ↔ Gateway contract](../contracts/client-gateway.md) — the recognized keys on the completion surface and the client-side history expectation
- [ADR-009](./009-session-affinity.md) — the superseded decision: the derivation, key priority, and binding lifecycle this ADR carries forward
- [ADR-013](./013-runtime-management-crud.md) — the runtime CRUD whose models mutations rebuild the table; D9 now resets bindings while the directory holds
