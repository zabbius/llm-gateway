# Load Balancing

## Purpose

Selects, for every completion request, which of the alias entry's routes serves it (round-robin, weighted round-robin, or priority tiers) and tracks per-route health in memory: a pre-first-byte failure advances the attempt, hard failures (5xx-class) count against the route, enough consecutive hard failures open it for a cooldown, and a relayed 429 — a quota refusal — fails over without poisoning the health, cooldown expiry yields a single half-open probe, and an alias whose every route is open answers `503 upstream_unavailable` before any upstream contact. Dispatch order is one upstream per attempt: a failing route is marked and the next eligible route takes the request. A request carries a session id in fixed priority — the `X-Session-Id` header, else the `user` field, else the session-directory id a keyless JSON chat turn's `messages` resolve to ([ADR-024](../decisions/024-persistent-derived-session-ids.md)) — and a live binding sticks the request to one route while it stays eligible. A route may additionally carry a configured error cooldown ([ADR-020](../decisions/020-priority-balance-error-cooldown.md)): every failed attempt — quota refusals included — then closes that route for the configured interval.

## Key Files

- `src/gateway/balancer.ts` — the balancer: strategy schedules, selection, per-route health, the session-affinity map, and the failure classifier (`isPreFirstByteFailure`)
- `src/gateway/conversation-key.ts` — the derived conversation keys ([ADR-024](../decisions/024-persistent-derived-session-ids.md)): the rolling-chain over `messages` — the canonical `conv:` key plus the minus-2..minus-window continuation candidates the session directory indexes
- `src/gateway/session-directory.ts` — the session directory ([ADR-024](../decisions/024-persistent-derived-session-ids.md)): resolves a derived turn to a stable minted `sid:` session id — digest index (canonical first, then candidates), per-session digest cap `SESSION_DIRECTORY_MAX_DIGESTS`, idle sweep at `idleTtlMs` (head-first, full pass on the `SESSION_DIRECTORY_FULL_SWEEP_EVERY` cadence), LRU bound `SESSION_DIRECTORY_MAX_ENTRIES`; created beside the rebuildable table so a rebuild keeps the ids
- `src/gateway/router.ts` — the routing-table facade (`routes`/`select`/`report`) the HTTP layer consumes
- `src/httpapi/handlers/completions.ts` — the dispatch failover loop: attempt → classify → mark → advance; the ADR-024 key resolution at the edge (explicit key wins; else a keyless chat turn resolves through the session directory before the table is consulted); the ADR-021 routing-pass retry (the outer repeat pass over this loop: policy read per request, `intervalMs` pause via the injected `sleep`)
- `src/httpapi/errors.ts` — `serviceUnavailableResponse`, the `503 upstream_unavailable` envelope

## Core Types

```ts
/** One balance- and health-aware pick the dispatch handler forwards to. */
interface RouteSelection {
  routeId: string;       // "alias|upstream|model" — the health key and the per-request tried-set key
  upstream: Upstream;    // registry hit for the route's upstream
  upstreamModel: string; // what upstream receives in body.model
  how: "affinity" | "probe" | "rotation" | "priority"; // the traces carry the verdict
}

/** The selection + health surface (wrapped by the routing table). */
interface RouteBalancer {
  routesOf(alias): ModelRouteConfig[] | null;               // usable routes, config order; null → 404
  select(alias, tried?, affinityKey?): RouteSelection | null; // the session id's binding wins first; null → nothing eligible → 503
  report(selection, ok, affinityKey?, reason?: FailureReason): void; // the only state-mutating call (health + affinity); reason.poisoning splits quota refusals from hard failures
  healthSnapshot(alias, affinityKey?): readonly RouteHealthSnapshot[]; // trace-only per-route health rows — the 503 forensics payload
}
// `affinityKey` is the exact session id (ADR-024) — one id per session, minted
// `sid:` by the session directory for a derived turn; continuation matching
// lives in the directory, never in the balancer.
```

```ts
/** Failure classification: a route failed before its first byte… */
declare function isPreFirstByteFailure(response: ProxyResponse): boolean;   // status >= 500 || status === 429 — fails the attempt over
declare function isRoutePoisoningFailure(response: ProxyResponse): boolean; // status >= 500 — the only class that counts toward the streak/cooldown

/** The session directory's surface (src/gateway/session-directory.ts, ADR-024). */
interface SessionDirectory {
  resolve(affinity: ConversationAffinity): string; // the session id the turn belongs to, minting `sid:<hex>` when nothing matches
}
```

```ts
/** Thresholds and bounds — module constants, not config (MVP). */
const ROUTE_FAILURE_THRESHOLD = 3;        // consecutive pre-first-byte failures that open a route
const ROUTE_COOLDOWN_MS = 30_000;         // how long an open route stays skipped
const AFFINITY_MAX_ENTRIES = 10_000;      // session→route bindings held at most (LRU across all aliases)
const SESSION_DIRECTORY_MAX_ENTRIES = 10_000; // live sessions the directory holds at most (LRU across all dialogs)
const SESSION_DIRECTORY_MAX_DIGESTS = 64;     // digests one session records at most (the oldest unindexed past the cap)
const SESSION_DIRECTORY_FULL_SWEEP_EVERY = 64; // resolves between the idle sweep's mandatory full recency passes
```

## Flow

The dispatch loop (alias already resolved, ACL passed; the session id resolved at the edge before any routing — the `X-Session-Id` header, else `user`, else the session directory's `resolve` of a keyless JSON chat turn's `messages`, else none — [ADR-024](../decisions/024-persistent-derived-session-ids.md)):

```
request
   |
   v
loop: select(alias, tried, affinityKey)
   |    the binding (alias, key) → routeId — ADR-024, one exact composite
   |      (continuation matching lives in the session directory, not here):
   |      the bound route eligible (untried, healthy)? -> pick it (pointer
   |        advances past it; cooldown expired -> the pick is the half-open probe);
   |        ineligible -> keep the binding, fall through
   |    no eligible hit: scan the strategy schedule (round-robin/weighted: from
   |      the rotation pointer; priority: the tier-sorted schedule, from the top):
   |      skip slots already tried in this request
   |      skip routes open for cooldown or holding a half-open probe
   |    first eligible slot -> selection; rotation pointer := picked slot + 1
   |      (rotation strategies only — the priority schedule has no pointer)
   |    none eligible:
   |      attempts > 0 -> relay the last upstream failure response unchanged
   |      attempts = 0 -> 503 upstream_unavailable (no upstream contact)
   |
   v
forward (fresh request body per attempt — a consumed stream never crosses twice)
   |
   v
isPreFirstByteFailure(response)?
   |-- yes: report(route, false, affinityKey) — a binding naming this route is
   |        released (any key source); tried += routeId; loop (next route)
   `-- no:  report(route, true, affinityKey) — re-binds affinityKey → routeId;
            relay the response unchanged — final
```

Routing-pass retry ([ADR-021](../decisions/021-model-retry-policy.md)) sits on
top of this loop and leaves it unchanged: when the alias's config carries a
`retry` block (`retries`, optional `intervalMs` — [configuration.md](./configuration.md)),
a pass that ends on an error — failover exhausted (the relayed last upstream
failure) or the all-open `503 upstream_unavailable` — is followed, after the
fixed `intervalMs` pause, by a full repeat pass that re-runs the loop above
exactly like a new request: a fresh tried-set, the same affinity key, the
health state a new request would see. A servable answer — a success or a
relayed 4xx — ends the request final: no repeat pass follows it, and a
streamed answer stays final even when the stream later truncates. After
`retries` repeat passes (at most `retries` + 1 passes per request) the
accumulated error is relayed byte-for-byte, exactly the answer the
single-pass loop would have given. A client disconnect between or during
passes ends the schedule early: the pause is raced against the client's
request signal, and an aborted request neither sleeps out the remaining
intervals nor runs another pass — the accumulated error is what the dead
connection would have received. The policy is read per request from the
current table build, so a hot-applied change ([ADR-013](../decisions/013-runtime-management-crud.md))
governs the very next request. The loop itself — every attempt,
classification and report above — behaves identically with and without the
block.

Per-route health state machine (`routeId = alias|upstream|model`):

```
             N consecutive pre-first-byte failures
   healthy ----------------------------------------> open (cooldown)
      ^                                                 |
      | probe succeeds                                  | cooldown expired
      |                                                v
      +------------------------------------------ half-open (single probe in flight;
              no other attempt may use the route)        other requests skip the route)
                                                        |
                                                        | probe fails
                                                        v
                                                     open (fresh cooldown)
```

## Invariants

- Selection is deterministic per alias: `round-robin` rotates routes in config order; `weighted-round-robin` expands each route `weight` times (the schema requires the key; the balancer's fallback of 1 is never reached through a valid config), so a full cycle is proportional to the weights and repeats exactly; `priority` sorts the schedule by each route's `priority` (default 0, descending, stable — equal tiers keep config order) and rescans it from the top on every selection: the highest eligible tier serves, a recovered higher tier takes the traffic back, and the schedule carries no rotation pointer. For the rotation strategies the pointer advances only on an actual selection and stays untouched when nothing is eligible.
- Health is keyed per route (`alias|upstream|model`), lives in memory for the process lifetime, is never persisted, never shared across aliases, and resets on restart. A routing-table rebuild — a runtime models mutation hot-applied without a restart ([ADR-013](../decisions/013-runtime-management-crud.md) D9) — starts every route from the neutral state: the old bookkeeping described routes of a prior configuration, so stale verdicts are never carried across a rebuild. Weighted copies of one route share a single health state. The session ids are not part of this state ([ADR-024](../decisions/024-persistent-derived-session-ids.md)): a rebuild resets the bindings, never the identities — the directory keeps every `sid:` id and its dialog's next turn re-binds into the fresh build.
- Every pre-first-byte failure (`status >= 500 || status === 429` — synthesized 502/504/502-TLS/502-proxy envelopes, relayed 5xx, relayed 429) fails the attempt over to the next eligible route; every other answer is servable and is reported as a success — a client-caused 4xx (400/401/404, …) is relayed unchanged, triggers no failover, and resets the route's consecutive-failure count like any success (the loop's single `report(route, true, …)` call).
- Only the hard failure class poisons health: a relayed 5xx (or a synthesized 502/504 envelope, `isRoutePoisoningFailure`) counts toward the consecutive-failure streak and the cooldown. A relayed 429 is a quota/rate refusal — the route demonstrably answers, and the refusal names the caller's session or budget, not the route's health — so it fails the attempt over without touching the failure streak, the cooldown, or the half-open probe's re-open path (a quota answer during a probe releases the probe slot without opening a fresh cooldown). The split rides `report(…, { status, poisoning })`; a quota-dead alias keeps serving every conversation the honest relayed 429 with its `Retry-After` — never the blanket `503 upstream_unavailable` (that answer stays reserved for aliases whose routes are genuinely hard-down). The carve-out is per route and opt-in: a route configured with `errorCooldownSeconds > 0` ([ADR-020](../decisions/020-priority-balance-error-cooldown.md)) closes on the FIRST failed attempt of any pre-first-byte class — a thrown forward, a synthesized envelope, a relayed 5xx, a quota 429 — for exactly that interval, so an alias whose every route is marked does answer the blanket `503`.
- Once a servable response is handed back (including a `200` SSE stream), the answer is final — no failover after the first streamed byte, and no repeat pass either ([ADR-021](../decisions/021-model-retry-policy.md) finality).
- The routing-pass retry ([ADR-021](../decisions/021-model-retry-policy.md)) is dispatch-level, above this loop: only a pass that ends on an error — failover exhaustion or the all-open `503` — is repeated, up to the alias's `retries` times with the fixed `intervalMs` pause before each repeat pass; the loop's own attempt/failover semantics are identical with and without a `retry` block, and the pass machinery re-runs exactly like the first pass (fresh tried-set, same affinity key, current health).
- An alias whose every route is open answers `503 upstream_unavailable` without any upstream contact; failover exhausted within one request relays the last upstream failure response byte-for-byte — upstream bodies pass through untouched.
- The thresholds and bounds are module constants (`ROUTE_FAILURE_THRESHOLD`, `ROUTE_COOLDOWN_MS`, `AFFINITY_MAX_ENTRIES`, `SESSION_DIRECTORY_MAX_ENTRIES`); the config grammar carries the one opt-in per-route health key — `errorCooldownSeconds` ([ADR-020](../decisions/020-priority-balance-error-cooldown.md): every failed attempt of that route closes it for the interval, quota refusals included) — and no per-route affinity keys; the derived-session tuning lives in the root `affinity` block ([configuration.md](./configuration.md), [ADR-024](../decisions/024-persistent-derived-session-ids.md)), not the route grammar, and the constants keep governing every route left at the default 0.
- Session affinity ([ADR-024](../decisions/024-persistent-derived-session-ids.md)): the session id resolves in fixed priority — the `X-Session-Id` header when present and non-empty, else the `user` body field when a non-empty string, else the session directory's `resolve` of a keyless JSON chat turn's `messages` (`src/gateway/conversation-key.ts` derives the rolling-chain canonical key plus its continuation candidates; the derivation is skipped whenever an explicit key is present, and a non-array or empty `messages` leaves the request keyless without a 4xx), else none. A derived turn carries the directory's minted `sid:` id — stable across the dialog's turns — so the balancer binds one exact key per session. Bindings are keyed per (alias, id), live in a memory-only LRU map of at most `AFFINITY_MAX_ENTRIES` entries across all aliases, and die on restart; a routing-table rebuild ([ADR-013](../decisions/013-runtime-management-crud.md) D9) drops them together with the old build's health state, and keys re-bind wherever the next requests land — while the directory itself sits beside, not inside, the rebuilt holder: its ids survive every rebuild ([ADR-024](../decisions/024-persistent-derived-session-ids.md)), so a hot-applied models change never re-sessions a live dialog.
- Continuation matching is the session directory's job, never the balancer's: `resolve` sweeps idle sessions first (`now − lastSeen > idleTtlMs` — `affinity.sessionIdleSeconds`, default 3600 s, capped at 7 days; the scan runs head-first in recency order while the head is fresh and the clock is monotone, and a full recency pass runs at least every `SESSION_DIRECTORY_FULL_SWEEP_EVERY` resolves, so a clock step cannot strand an idle session behind a live head), matches the turn's canonical digest against the digest index first and each continuation candidate in order (minus-2..minus-`affinity.continuationWindowMessages`, default 4) second, touches the hit session's recency and records its canonical digest — a session records at most `SESSION_DIRECTORY_MAX_DIGESTS` digests, its oldest unindexed past the cap (matching needs only recent digests; an exact replay of a long-past turn conservatively re-mints) — and mints a fresh `sid:` id on a miss — so `select` only ever sees one exact session id with nothing to probe.
- The binding lifecycle treats every key source alike: every success re-binds the id to the route that served it (one composite per session — the directory collapses the dialog's turns onto the id); a pre-first-byte failure releases a binding only when it names the failed route, so a keyed request migrates with failover and re-binds wherever it lands — the session continues on the new upstream; a schedule-scanned attempt keeps a stale-but-unfailed binding.
- An affinity pick is an actual selection that advances the rotation pointer like any other pick (a cooldown-expired bound route occupies the half-open probe); a request with no usable key or no eligible binding follows the pure strategy scan, so affinity and keyless traffic share one schedule.
- The balancer holds no credentials and no config beyond the validated `models` slice and registry-resolved upstream instances.

## Configuration

Route weights and the strategy come from the `models` block's `balance` strategy (grammar in [Configuration](./configuration.md)): `weight` is required to be a positive integer on every route under `weighted-round-robin` (the schema rejects its absence); the balancer falls back to 1 for an absent weight defensively — a case a valid config never reaches. Under `priority`, each route carries an optional non-negative integer `priority` (absent = 0, the lowest tier; the key is rejected under the rotation strategies). Every route may carry `errorCooldownSeconds` ([ADR-020](../decisions/020-priority-balance-error-cooldown.md)) — a non-negative integer, 0 = the built-in threshold health, > 0 = close the route on the first failed attempt (quota refusals included) for that many seconds; recovery rides the same half-open probe. The health thresholds live as constants in `src/gateway/balancer.ts` (`ROUTE_FAILURE_THRESHOLD = 3`, `ROUTE_COOLDOWN_MS = 30_000`) and are deliberately not config keys in the MVP, as are the affinity bounds (`AFFINITY_MAX_ENTRIES = 10_000` in the balancer; in the session directory the LRU bound `SESSION_DIRECTORY_MAX_ENTRIES = 10_000`, the per-session digest cap `SESSION_DIRECTORY_MAX_DIGESTS = 64`, and the sweep cadence `SESSION_DIRECTORY_FULL_SWEEP_EVERY = 64` — [ADR-024](../decisions/024-persistent-derived-session-ids.md)). The directory's two knobs are config: the root `affinity` block ([configuration.md](./configuration.md)) carries `sessionIdleSeconds` (default 3600 s — the directory's idle TTL) and `continuationWindowMessages` (default 4 — the derivation's continuation candidates).

## Extension Points

- A new balance strategy extends `BALANCE_STRATEGIES` (`src/config/schema.ts`) plus the schedule expansion in `createRouteBalancer`; the dispatch loop and the HTTP layer stay untouched.
- Configurable thresholds: promote the constants into the `balance` block — a config-schema change that also updates `config.example.json` and [configuration.md](./configuration.md) in the same change.
- Exposing health (breaker states, failure counts) on the management surface reads the balancer's state map — a [gateway-management.md](../contracts/gateway-management.md) change; today no HTTP surface serves balancer state (the status probe is the fixed `{ status, authenticated }` pair, and the ADR-013 CRUD answers carry one-shot probe reports, not breaker state).
- Strategies with other inputs (least-connections, P2C) replace the schedule scan in `select`; `report` stays the single outcome channel.
- Configurable affinity: other key sources (cookie, additional headers) or a config-promoted key priority are client-surface changes ([client-gateway.md](../contracts/client-gateway.md)) plus an `affinity` extraction change in the dispatch handler — an ADR first ([ADR-024](../decisions/024-persistent-derived-session-ids.md) fixed the MVP key priority; the root `affinity` block already carries the directory's TTL and window tuning).
- A changed derivation (canonicalization, candidate window) is a same-change swap in `src/gateway/conversation-key.ts` under a new `CONVERSATION_KEY_TAG`: the digests re-namespace, the directory's live sessions conservatively re-mint on their next turns, and the balancer and the dispatch stay untouched.

## Related Specs

- [Routing](./routing.md) — the alias table this balancer backs (existence, ACL, catalog)
- [Data flow](../architecture/data-flow.md) — where selection and failover sit in the request lifecycle
- [Upstream contract](./upstreams/upstream-contract.md) — what `forward()` answers (the classification's input)
- [Client <-> Gateway contract](../contracts/client-gateway.md) — the `503 upstream_unavailable` envelope, the relay rules, and the session-affinity keys
- [ADR-024](../decisions/024-persistent-derived-session-ids.md) — the persistent derived session ids: the session directory (minted `sid:` ids, digest index, idle TTL, per-session digest cap, LRU bound), the exact-key binding lifecycle, the two bounded maps
- [ADR-013](../decisions/013-runtime-management-crud.md) — the runtime CRUD whose models mutations rebuild the table: the health/binding reset is D9's consequence; the directory survives it ([ADR-024](../decisions/024-persistent-derived-session-ids.md))
- [Configuration](./configuration.md) — the `balance` block and route weight grammar, and the root `affinity` block (the directory's TTL and window)
- [ADR-020](../decisions/020-priority-balance-error-cooldown.md) — the priority strategy and the per-route error cooldown: tier order and the tie-break, the first-failure mark including quota refusals, the route-scoped interval
