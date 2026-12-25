# ADR-010: Operator-triggered live model listing on the management surface

## Status

Accepted

## Context

The management boundary's contract states that its reads are constructed from in-memory state with no upstream contact at request time ([gateway-management.md](../contracts/gateway-management.md), Data Flow and Error Propagation). The upstream facts an operator sees passively are the startup probe outcomes and the frozen startup snapshot — both fixed at assembly ([upstream-contract.md](../domains/upstreams/upstream-contract.md)).

That staleness is an operator-facing gap: providers change their model lists (a provider ships a new model, a vLLM instance reloads with different weights), and a snapshot captured at startup — or at a CRUD mutation's blocking probe ([ADR-013](./013-runtime-management-crud.md) D8) — can silently drift away from what the provider answers today. Meanwhile the upstream interface already exposes the exact primitive the operator needs — `listModels()` ([upstream-contract.md](../domains/upstreams/upstream-contract.md)); no read-only management endpoint invokes it.

The surface first carried two operator-triggered facilities over the same upstream call: a pure live listing and a separate discover mount (`POST /api/upstreams/:id/discover`, the same one `listModels()` within the same probe budget, swapping the alias-metadata slice wholesale on success — retain-last-good on failure — and answering the always-200 report `{ upstream, ok, reason? }`). The UI surfaced them as two buttons per upstream card (Load models / Discover). The facilities share one fetch, one budget, and one goal — seeing the provider's current catalog — and the split only forced operators to click twice: first to see the listing, then to refresh the metadata the Models section's `meta` aggregate folds. The discover mount folds into the listing as its `discover=1` query parameter; this ADR states the folded endpoint as one decision.

The ADR bar is met on the contradiction clause: this endpoint deliberately breaks the documented "reads never contact an upstream" invariant, so it is an ADR plus a contract rewrite, never a quiet edit. The invariant is not discarded — it is narrowed to explicit, enumerated exceptions.

## Decision

- **`GET /api/upstreams/:id/models`** — the operator-triggered live `listModels()` through the registry's exact-id lookup and the upstream interface only (no concrete upstream named outside the entry point, [layers.md](../architecture/layers.md)). It answers `200` with `{ upstream, models, fetchedAt }`: the provider-native entries verbatim — no rewriting, no prefixing (the answer's only touch is their order: ascending by entry `id`, a plain codepoint comparison); the LLM surface's alias catalog is a different, client-scoped view ([ADR-008](./008-alias-table-routing.md)) — plus an ISO-8601 instant. No credential material can reach the body — the upstream attaches its own `apiKey` server-side, and model entries carry none.
- **The `discover=1` variant swaps the metadata slice before the answer.** The fetched catalog replaces the upstream's alias-metadata slice wholesale (an empty listing included), retain-last-good on failure — a failed listing leaves the last good snapshot serving and surfaces as the endpoint's own `502` `upstream_error` envelope. Without the parameter the listing stays a pure read. The response shape is unchanged in both variants. The `discover=1` swap is the listing's one mutation; it replaces the old discover-mount decision ([ADR-013](./013-runtime-management-crud.md) D4, restated in place).
- **The invariant wording (deliberate, in the same change as the endpoint):** "the management reads never contact an upstream" becomes "**the sanctioned request-time upstream contacts on this boundary are the enumerated operator-triggered live facilities**" — this listing (pure, and in its `discover=1` variant swapping the metadata slice) and the CRUD create/update blocking probes ([ADR-013](./013-runtime-management-crud.md)). Every other read (`GET /api/status`, the CRUD lists) and both auth actions stay strictly in-memory, and the trust posture is unchanged: every contact is explicit, authenticated, exact-id scoped, budgeted, single-attempt, and credential-free in both directions, and the frozen startup snapshot the passive reads report stays untouched by operator action.
- **Failure contract:** an unknown id is the `404` envelope, answered before any upstream contact; a failing listing — a `listModels()` rejection or the budget expiring — is the `502` `api_error` / `upstream_error` envelope from the single shared mapper, logged at warn as an expected outcome (a degraded upstream is exactly what an operator probes for). One attempt, no retries — a single-attempt boundary crossing ([gateway-upstream.md](../contracts/gateway-upstream.md); the ADR-021 repeat passes live only in the completions dispatch, [ADR-021](./021-model-retry-policy.md)).
- **Timeout = the startup probe budget** (10s): an operator refresh must not hang for the forward budget a completions relay may legitimately take. The budget is enforced at the HTTP layer as a race around the interface call — the HTTP layer restates the constant rather than importing it from a concrete upstream module.
- **The removed discover mount stays removed.** `POST /api/upstreams/:id/discover` answers the `404` envelope for every method; the OpenAPI document loses the operation and documents the `discover` query parameter instead ([ADR-012](./012-openapi-docs-surface.md) mirror). The SPA's Load models button is the one affordance, calling the listing with `discover=1`.
- **Behind the ADR-007 gate automatically:** a plain `GET` under `/api/*` with no exemption of its own — when `auth.enabled`, only a valid session reaches the handler ([ADR-007](./007-gateway-auth.md)).
- **API spec leads, UI follows** ([gateway-management.md](../contracts/gateway-management.md) Breaking Change Checklist item 5): the contract row and the SPA affordance for the listing ship together — the boundary never presents an endpoint its own operator UI cannot drive ([ADR-013](./013-runtime-management-crud.md) D5 applies the same rule boundary-wide).

## Consequences

Positive:

- Live, per-upstream model catalogs without a restart; the passive reads keep their zero-contact answers.
- One button, one click: Load models both shows the catalog and refreshes the metadata minima the Models section folds on its next read.
- One failure path: a failing discovery surfaces as the listing's existing `502` envelope (the card's error state) instead of a separate verdict.
- On-demand degradation check: the `502` envelope is the operator's probe fact, symmetric with the startup probe's warn-and-continue outcome.
- The boundary stays safe by construction: every upstream contact is explicit, authenticated, exact-id scoped, budgeted, single-attempt, and credential-free in both directions; the sanctioned request-time contacts shrink to the listing (pure and `discover=1`) and the CRUD blocking probes.

Negative:

- A request on `/api/*` can reach out to a provider — any consumer of the boundary (script, monitor, SPA) can trigger provider traffic, not just the LLM surface.
- Upstream failures surface on the management boundary as a `502` response — the "no upstream failures here" property holds for every endpoint except the live facilities.
- Each operator refresh costs the named upstream one `/models` call; automated polling against the endpoint is client behavior the gateway neither performs nor bounds.

## Alternatives Considered

- **Serve only the startup snapshot (no live listing):** rejected — stale by design; freshness would require a process restart, which is precisely the operational friction being removed.
- **Gateway-side automatic refresh (background polling into the metadata store):** rejected — a strictly larger invariant breach: untriggered, periodic upstream contact from the management boundary, with freshness still bounded by the poll interval. The explicit operator action keeps every upstream contact deliberate and attributable ([ADR-011](./011-alias-model-metadata.md) rejects background re-discovery for the same reason).
- **Always discover (no parameter)** — rejected: the Models section's route-row dropdown fetches the same endpoint on every editor visit; a metadata write per dropdown open would violate the boundary's no-untriggered-side-effect posture.
- **Keep both mounts** (listing + discover as separate endpoints) — rejected: two buttons and two endpoints over one fetch invited drift between them and made the metadata refresh an easy step to skip.
- **Discover verdict in the listing answer** (`{ ..., discover: { ok, reason? } }`) — rejected: the `502` envelope already names the failure, and a nested verdict would re-introduce the data-not-error duality the merge removes.
- **Write live listings into the registry's retained startup snapshot** (a mutating refresh of the frozen facts): rejected — the retained snapshot is the route-inventory crosscheck's frozen baseline ([routing.md](../domains/routing.md)); operator-triggered writes would erase the very facts the crosscheck compares against. Fresh listings belong to the alias-metadata store's retain-last-good slices — exactly where this listing's `discover=1` swap and the CRUD probes write ([ADR-013](./013-runtime-management-crud.md)).
- **Reuse the LLM surface (`GET /llm/v1/models`) and filter client-side:** rejected — the LLM catalog lists the gateway's aliases ([ADR-008](./008-alias-table-routing.md)), is client-ACL-scoped rather than upstream-scoped, and belongs to a different contract ([client-gateway.md](../contracts/client-gateway.md)); the operator needs the named upstream's native view.
- **Have the SPA call providers directly:** rejected — a browser cannot hold the upstream `apiKey`; forwarding provider credentials to the client would contradict the security model ([security-model.md](../architecture/security-model.md)).
