# ADR-024: SPA-side cascade delete — the boundary stays cascade-free, the operator's single confirmed delete walks a chain of ordinary CRUD calls

## Status

Accepted

## Context

[ADR-013](./013-runtime-management-crud.md) D6 keeps the management boundary cascade-free: a `DELETE` whose target live configuration still references answers `409 resource_in_use` and nothing else is removed, referential integrity being the operator's to resolve. The consequence in the SPA was a dead end: an operator who confirmed the delete dialog with the gateway's `409` still got the target back, and the only way out was a manual multi-step dance the operator had to discover from the error's prose — remove the alias from a client's ACL, drop the route from a model, delete a model left without routes, and only then retry the delete. Three collections multiply the steps, and the order is forced by the store's own invariants (a client keeps at least one alias, a model keeps at least one route, a present block keeps at least one entry, a present `models` block keeps at least one entry). And the preview itself can go stale: the dialog's window is unbounded — the operator reads the list before confirming — and a plan computed over an outdated snapshot would send update bodies built from it; the store validates each write against the current configuration, so such a write lands and silently reverts the concurrent edit.

## Decision

- **D1 — The boundary keeps D6 unchanged; the SPA computes and runs a cascade.** The cascade lives entirely in the presentation layer (`web/src/cascade.ts`, `web/src/cascade-runner.ts`) and is built from ordinary management calls — `PUT /api/clients/:name`, `PUT /api/models/:alias`, `DELETE /api/models/:alias`, `DELETE /api/upstreams/:id` — so every step passes the store's own write grammar and the boundary gains no new endpoint, no new error class and no new mutation kind. Referential integrity remains the gateway's refusal; the SPA is the one choosing the order.
- **D2 — Every cascade is previewed before it runs.** The delete dialog renders the ordered consequence list (`web/src/ui/CascadeSummary.tsx`) over a fresh snapshot of all three collections, read right before the dialog opens: which aliases will be trimmed from which client ACLs, which routes dropped, which models deleted whole, and the target itself last. The operator confirms that list, not a bare delete; the confirm button carries `confirmDisabled` when the plan is `blocked`. The confirm re-checks before the first call: it re-reads the three collections and refuses to run when the fresh snapshot differs from the previewed one — the confirmed list is exactly what runs, and a stale preview surfaces as its own visible refusal instead of reaching the boundary.
- **D3 — A model left with no route is deleted whole; a client is never deleted.** The "empty model" rule — a model whose every `routes[]` entry named the target upstream has no route left to keep — deletes that alias, which in turn trims it from the client ACLs that named it. Clients stay untouched as entities: a client whose `models` array would be emptied by the cascade blocks the plan instead of being deleted, because a client's alias ACL is a credential-scoped grant, not a derived reference.
- **D4 — Store invariants and a stale snapshot block the plan with a visible reason.** A plan is `blocked` — the reasons render in the dialog, no step runs — when the target is not in the snapshot, when the cascade would empty the `upstreams` or `models` block, when a client would lose its last alias, or when a step would otherwise violate the store's grammar. A blocked plan still renders its step list, so the operator sees what would have been touched.
- **D5 — A run that stops early reports why and what applied.** The runner is sequential and never retries: a step that throws (`409`/`400` from a concurrent change, a transport failure) ends the run with the applied steps and the envelope's `message`, which the section surfaces as its alert; the sections re-read after the run either way. A blocked plan that reaches the runner sends nothing and reports its blockers — all of them, `"; "`-joined — as the run's failure: `confirmDisabled` is the dialog's guard, not the runner's, and a step kind with no mapped management call throws rather than silently counting as applied.

## Consequences

Positive:

- The operator's single confirmed delete lands in one gesture, with the full consequence list named before anything moves; the multi-step manual dance disappears.
- The confirmed list is verified against the live configuration before the first step — a concurrent edit between the preview and the confirm can no longer be silently reverted by a plan the operator never saw.
- The API contract, its `409` semantics, the OpenAPI document and every non-SPA client (`curl`, scripts) are unaffected — the cascade adds no surface.
- The planner is a pure function over a snapshot, so the rules are unit-tested without HTTP or React (`web/src/cascade.test.ts`).

Negative:

- The SPA now owns ordering knowledge the boundary does not state — a new collection reference added to the config grammar needs its cascade rule in `web/src/cascade.ts` alongside the store's validator, or the plan will block where it could have proceeded.
- The cascade is a sequence of independent requests, not one transaction: a failure mid-walk leaves the earlier steps applied (reported, and the sections re-read), the operator resuming from the visible state.
- The confirm's snapshot re-check costs every confirmed delete one extra round-trip of three GETs before the first write; a concurrent edit inside the remaining read→run window still surfaces as a step refusal — the message names the refusal and the operator re-opens the dialog.

## Alternatives Considered

- **Server-side cascade behind `DELETE`:** rejected — it would reverse ADR-013 D6, whose point is that the gateway never silently rewrites unrelated configuration; the boundary's one destructive verb would grow an implicit fan-out across three collections, invisible to any non-SPA client.
- **A dedicated `POST /api/cascade-delete` endpoint:** rejected — a new mutation kind on `/api/*` (ADR-013's checklist demands an ADR and security-model updates for it) for what is exactly a sequence of already-sanctioned calls; the boundary would encode UI flow.
- **Unblocking the operator by deleting a client whose ACL would empty:** rejected — a client carries a credential and an access grant; its deletion is the operator's explicit act, not a side effect of deleting an alias.
- **Leaving the `409` as the only answer (status quo before this ADR):** rejected — the operator learns the dependency graph only from refusal messages, one step at a time, while the SPA already holds all three collections and can compute the whole chain up front.
