# ADR-019: Priority balancing and the per-route error cooldown

## Status

Accepted

## Context

The balancer shipped two rotation strategies — `round-robin` and `weighted-round-robin` ([ADR-008](./008-alias-table-routing.md)) — both treat every route as an equal participant: traffic cycles through all of them regardless of cost, reliability, or preference. Operators pair a cheap local inference endpoint with a paid cloud API behind one alias and want the local route to serve until it fails, not to receive a rotation share. Separately, route health closes a route only after `ROUTE_FAILURE_THRESHOLD = 3` consecutive poisoning failures ([load-balancing.md](../domains/load-balancing.md)) — a threshold sized for accidental flakiness, not for an operator who knows a route should be skipped immediately after a single failure, quota refusals included. The health grammar was deliberately config-free ("the config grammar carries no health keys"); that invariant is what this decision amends.

## Decision

1. **A third strategy, `priority`.** A `models` entry's `balance.strategy` may be `"priority"`. The balancer sorts the entry's schedule by each route's `priority` (a new optional non-negative integer route key, absent = 0) descending, stable — equal tiers keep config order, which is the deterministic meaning of "any of them". Every selection rescans the tier-sorted schedule from the top: the highest eligible tier serves, a pre-first-byte failure descends to the next tier through the existing tried-set failover, and a recovered higher tier takes the traffic back (no rotation pointer exists). Session affinity ([ADR-024](./024-persistent-derived-session-ids.md)) applies unchanged — a live binding still wins over the tiers.
2. **A per-route error cooldown, `errorCooldownSeconds`.** Every strategy accepts the optional non-negative integer route key. `0` (the default) keeps today's behavior exactly. `> 0` closes the route on the FIRST failed attempt — a thrown forward, a synthesized 502/504 envelope, a relayed 5xx AND a relayed 429 — for exactly that many seconds; recovery rides the existing half-open probe. The mark is route-scoped (`alias|upstream|model`), lives in the existing in-memory health state, and resets on a routing-table rebuild ([ADR-012](./012-runtime-management-crud.md) D9).
3. **Strategy-coupled grammar.** Mirroring the `weight` grammar: `priority` is rejected under the rotation strategies; `errorCooldownSeconds` is valid under every strategy.

## Consequences

- Positive: primary/backup topologies (paid cloud first, local fallback) are one config block; a known-bad route stops costing a failed request per probe cycle the moment its operator says so; both features ride the documented extension points — the dispatch loop and the HTTP layer are untouched.
- Positive: the mark reuses the cooldown state machine wholesale — one health model, one recovery path (the half-open probe), no new state kind.
- Negative: a `429`-marked route can drive its alias to the blanket `503 upstream_unavailable` where the default health would have kept relaying the honest 429 — the operator opted into that by configuring seconds.
- Negative: the config grammar now carries a health key; the "no health keys" invariant holds only in its amended form (one opt-in per-route key, thresholds stay module constants).

## Alternatives Considered

- **Upstream-scoped marking** (a mark on the upstream id excludes it from every alias's routing): rejected — it breaks the documented per-route health isolation ("health … is never shared across aliases", [load-balancing.md](../domains/load-balancing.md)); one alias's operator choice would silence the upstream for every other alias, and the ADR-018/ADR-012 granularity is deliberately per-route.
- **Poisoning-only trigger** (only 5xx-class failures mark, quota refusals never): rejected by the operator requirement — a quota-exhausted route is exactly the case an operator wants skipped for the interval, not retried every request.
- **Promoting `ROUTE_COOLDOWN_MS` / `ROUTE_FAILURE_THRESHOLD` into config**: rejected for this change — the need is per-route granularity and an immediate mark, not global threshold tuning; the constants stay module-level ([load-balancing.md](../domains/load-balancing.md), Extension Points keeps that promotion open).
- **Smooth/weighted variants of the priority schedule**: rejected — deterministic tier order with config-order ties is testable and sufficient, the same reasoning that rejected smooth WRR in [ADR-008](./008-alias-table-routing.md).

## Related Specs

- [load-balancing.md](../domains/load-balancing.md) — the strategy set, the selection and health invariants, the mark's interaction with the quota-refusal rule
- [configuration.md](../domains/configuration.md) — the `models` grammar: `BalanceStrategy`, `ModelRouteConfig.priority`, `ModelRouteConfig.errorCooldownSeconds`
- [gateway-management.md](../contracts/gateway-management.md) — the models write grammar and the redacted view shape
- [ADR-008](./008-alias-table-routing.md) — the alias table and the strategy extension point this ADR extends
- [ADR-024](./024-persistent-derived-session-ids.md) — the affinity semantics that apply unchanged over the tiers
