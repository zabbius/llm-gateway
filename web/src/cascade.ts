/**
 * The SPA's client-side cascade planner for destructive deletes.
 *
 * The management API stays exactly as it is: a `DELETE` whose target live
 * configuration still references answers `409 resource_in_use` (ADR-013 D6,
 * `specs/contracts/gateway-management.md`) — no server-side cascades. This
 * module is the presentation-side half of that decision: given a snapshot
 * of the three management collections and a delete target (an upstream or a
 * model alias), it builds the ordered list of ordinary CRUD calls the SPA
 * can run so the operator's single confirmed delete actually lands.
 *
 * The plan is built over the *ordinary* routes — `DELETE /api/upstreams/:id`,
 * `DELETE /api/models/:alias`, `PUT /api/models/:alias`,
 * `PUT /api/clients/:name` — so every step is validated by the store's own
 * write grammar (the same grammar the startup loader applies), and the only
 * thing the SPA adds is the order:
 *
 *   clients (trim the alias ACL)  →  models (drop the routes; delete a
 *   model that runs out of routes)  →  the target itself
 *
 * Three store invariants bound the cascade, and the planner reports each as
 * a blocking reason instead of trying to work around it:
 *
 *   - a client's `models` array must keep at least one alias — a client
 *     losing its last alias is blocked (the operator can re-point or delete
 *     the client themselves);
 *   - a model's `routes` array must keep at least one route — a model that
 *     loses its last route is DELETED whole (the "empty model" rule);
 *   - a present `upstreams` / `models` / `clients` block keeps at least one
 *     entry — a cascade that would empty a block is blocked.
 *
 * The module is pure: it never fetches, never touches React. The caller
 * supplies a fresh snapshot (the sections re-read the three collections
 * right before the confirm dialog), and the runner in
 * `web/src/cascade-runner.ts` executes the steps.
 */
import type {
  ClientWriteRequest,
  ManagedClient,
  ManagedModelAlias,
  ManagedUpstream,
  ModelAliasWriteRequest,
  ModelRoute,
  ModelRouteInput,
} from "./api.ts";

/** A snapshot of the three management collections the plan is computed over. */
export interface CascadeSnapshot {
  readonly upstreams: readonly ManagedUpstream[];
  readonly models: readonly ManagedModelAlias[];
  readonly clients: readonly ManagedClient[];
}

/** The delete the operator asked for — an upstream by id or an alias by name. */
export type CascadeTarget =
  | { readonly kind: "upstream"; readonly id: string }
  | { readonly kind: "model"; readonly alias: string };

/** One ordinary CRUD call the runner performs, with the reason it is needed. */
export type CascadeStep =
  | {
      /** `PUT /api/clients/:name` — trim an alias out of the client's ACL. */
      readonly kind: "update-client";
      readonly name: string;
      readonly body: ClientWriteRequest;
      readonly reason: string;
    }
  | {
      /** `PUT /api/models/:alias` — drop routes that named the deleted upstream. */
      readonly kind: "update-model";
      readonly alias: string;
      readonly body: ModelAliasWriteRequest;
      readonly reason: string;
    }
  | {
      /** `DELETE /api/models/:alias` — the model is left with no routes. */
      readonly kind: "delete-model";
      readonly alias: string;
      readonly reason: string;
    }
  | {
      /** `DELETE /api/upstreams/:id` — the target itself, last. */
      readonly kind: "delete-upstream";
      readonly id: string;
      readonly reason: string;
    };

/**
 * One plan: the ordered steps, the blocking reasons that forbid running it,
 * and the human-readable consequence lines the confirm dialog renders.
 * `blocked` non-empty means the dialog must not offer a confirm action —
 * `steps` is still populated so the operator sees what would have been
 * touched.
 */
export interface CascadePlan {
  readonly target: CascadeTarget;
  readonly steps: readonly CascadeStep[];
  readonly blocked: readonly string[];
  readonly summary: readonly string[];
}

/** Build the plan for one delete target over one snapshot. Pure. */
export function planCascade(target: CascadeTarget, snapshot: CascadeSnapshot): CascadePlan {
  return target.kind === "upstream"
    ? planUpstreamCascade(target.id, snapshot)
    : planModelCascade(target.alias, snapshot);
}

// ---------------------------------------------------------------------------
// target: upstream
// ---------------------------------------------------------------------------

function planUpstreamCascade(id: string, snapshot: CascadeSnapshot): CascadePlan {
  const blocked: string[] = [];
  const steps: CascadeStep[] = [];

  if (!snapshot.upstreams.some((entry) => entry.id === id)) {
    return { target: { kind: "upstream", id }, steps, blocked: [`upstream "${id}" is not in the current configuration`], summary: [] };
  }
  if (snapshot.upstreams.length <= 1) {
    blocked.push("cannot remove the last upstream — upstreams must keep at least one entry");
  }

  // Models whose routes name the upstream: drop those routes; a model left
  // with none is deleted whole (the routes ≥ 1 rule).
  const modelsToDelete: ManagedModelAlias[] = [];
  const modelUpdates: Array<{ model: ManagedModelAlias; kept: ModelRoute[]; droppedIndexes: number[] }> = [];
  for (const model of snapshot.models) {
    const droppedIndexes: number[] = [];
    const kept: ModelRoute[] = [];
    model.routes.forEach((route, index) => {
      if (route.upstream === id) droppedIndexes.push(index);
      else kept.push(route);
    });
    if (droppedIndexes.length === 0) continue;
    if (kept.length === 0) modelsToDelete.push(model);
    else modelUpdates.push({ model, kept, droppedIndexes });
  }

  if (modelsToDelete.length > 0 && modelsToDelete.length >= snapshot.models.length) {
    blocked.push("cannot remove the last model entry — the models block would be empty");
  }

  const deletedAliases = new Set(modelsToDelete.map((model) => model.alias));

  // Clients whose ACL names a doomed alias: trim it; a client left with no
  // alias is blocked (a client's models array keeps at least one alias).
  const clientUpdates: Array<{ client: ManagedClient; remaining: string[]; removed: string[] }> = [];
  for (const client of snapshot.clients) {
    const removed = client.models.filter((alias) => deletedAliases.has(alias));
    if (removed.length === 0) continue;
    const remaining = client.models.filter((alias) => !deletedAliases.has(alias));
    if (remaining.length === 0) {
      blocked.push(
        `client "${client.name}" lists only ${removed.map((alias) => `"${alias}"`).join(", ")} — it must keep at least one alias`,
      );
      continue;
    }
    clientUpdates.push({ client, remaining, removed });
  }

  // Steps in cascade order: clients → models → the upstream itself.
  for (const { client, remaining, removed } of clientUpdates) {
    steps.push({
      kind: "update-client",
      name: client.name,
      body: { name: client.name, models: remaining },
      reason: `remove alias ${removed.map((alias) => `"${alias}"`).join(", ")} from client "${client.name}"'s model ACL`,
    });
  }
  for (const { model, kept, droppedIndexes } of modelUpdates) {
    steps.push({
      kind: "update-model",
      alias: model.alias,
      body: modelAliasWriteBody(model, kept),
      reason: `model "${model.alias}": drop route${droppedIndexes.length > 1 ? "s" : ""} ${droppedIndexes.join(", ")} naming upstream "${id}"`,
    });
  }
  for (const model of modelsToDelete) {
    steps.push({
      kind: "delete-model",
      alias: model.alias,
      reason: `model "${model.alias}" has no route left and will be deleted`,
    });
  }
  steps.push({ kind: "delete-upstream", id, reason: `delete upstream "${id}"` });

  return {
    target: { kind: "upstream", id },
    steps,
    blocked,
    summary: steps.map((step) => step.reason),
  };
}

// ---------------------------------------------------------------------------
// target: model alias
// ---------------------------------------------------------------------------

function planModelCascade(alias: string, snapshot: CascadeSnapshot): CascadePlan {
  const blocked: string[] = [];
  const steps: CascadeStep[] = [];

  if (!snapshot.models.some((entry) => entry.alias === alias)) {
    return { target: { kind: "model", alias }, steps, blocked: [`model alias "${alias}" is not in the current configuration`], summary: [] };
  }
  if (snapshot.models.length <= 1) {
    blocked.push("cannot remove the last model entry — a present models block keeps at least one entry");
  }

  // Clients whose ACL names the alias: trim it; a client left with no alias
  // is blocked (a client's models array keeps at least one alias).
  for (const client of snapshot.clients) {
    if (!client.models.includes(alias)) continue;
    const remaining = client.models.filter((entry) => entry !== alias);
    if (remaining.length === 0) {
      blocked.push(
        `client "${client.name}" lists only "${alias}" — it must keep at least one alias`,
      );
      continue;
    }
    steps.push({
      kind: "update-client",
      name: client.name,
      body: { name: client.name, models: remaining },
      reason: `remove alias "${alias}" from client "${client.name}"'s model ACL`,
    });
  }

  steps.push({ kind: "delete-model", alias, reason: `delete model alias "${alias}"` });

  return {
    target: { kind: "model", alias },
    steps,
    blocked,
    summary: steps.map((step) => step.reason),
  };
}

// ---------------------------------------------------------------------------
// write-body construction — mirrors the store's write grammar
// ---------------------------------------------------------------------------

/**
 * Rebuild a valid `PUT /api/models/:alias` body from a served entry, with
 * the route subset the cascade keeps. The grammar is the store's: every
 * route carries only the optional keys its balance strategy admits (`weight`
 * under `weighted-round-robin` alone, `priority` under `priority` alone,
 * `errorCooldownSeconds` under every strategy); a `limits` block is sent
 * only while it still carries a value; `retry` is sent as stored. The alias
 * itself is owned by the path parameter and stays omitted.
 */
function modelAliasWriteBody(model: ManagedModelAlias, routes: readonly ModelRoute[]): ModelAliasWriteRequest {
  const limits = model.limits;
  const context = limits?.context ?? null;
  const output = limits?.output ?? null;
  const retry = model.retry;
  return {
    routes: routes.map(routeInput),
    balance: { strategy: model.balance.strategy },
    ...(context !== null || output !== null
      ? { limits: { ...(context !== null ? { context } : {}), ...(output !== null ? { output } : {}) } }
      : {}),
    ...(retry !== null ? { retry: { retries: retry.retries, ...(retry.intervalMs !== null ? { intervalMs: retry.intervalMs } : {}) } } : {}),
  };
}

/** One served route as a write-body route: only the keys the entry carries. */
function routeInput(route: ModelRoute): ModelRouteInput {
  return {
    upstream: route.upstream,
    model: route.model,
    ...(route.weight !== null ? { weight: route.weight } : {}),
    ...(route.priority !== null ? { priority: route.priority } : {}),
    ...(route.errorCooldownSeconds !== null ? { errorCooldownSeconds: route.errorCooldownSeconds } : {}),
  };
}
