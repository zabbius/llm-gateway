/**
 * Alias-table routing (specs/domains/routing.md, ADR-008): a client model id
 * is a configured **alias**. The
 * gateway resolves the alias against the config's `models` array, and the
 * entry's route — balance- and health-selected by the route balancer
 * (specs/domains/load-balancing.md) — names the upstream (through the
 * registry) and the provider-native model id passed upstream in `body.model`.
 *
 * Resolution is exact (no fuzzy alias matching — "gpt" never matches
 * "gpt-4o"; specs/architecture/data-flow.md anti-patterns) and synchronous:
 * the table is built once at startup from the validated config, upstream
 * instances are captured at build time, and a request only advances the
 * balancer's per-alias rotation pointer, health state, and session-affinity
 * bindings (ADR-009). An unregistered
 * alias resolves to no routes — the HTTP layer answers `404
 * model_not_found`; ACL enforcement (who may address which alias) is
 * `clientMayUse`, consumed by the dispatch handlers.
 *
 * Upstreams are referenced exclusively through the interface
 * (specs/architecture/layers.md invariant 4); the registry type is imported
 * type-only.
 */
import type {
  ModelConfig,
  ModelRetryConfig,
  ModelRouteConfig,
} from "../config/schema.ts";
import type { UpstreamRegistry } from "../upstreams/registry.ts";
import {
  createRouteBalancer,
  type FailureReason,
  type RouteBalancerOptions,
  type RouteHealthSnapshot,
  type RouteSelection,
} from "./balancer.ts";

export type { RouteSelection, RouteBalancerOptions, RouteHealthSnapshot, FailureReason };

/**
 * The Hono Env binding of the HTTP layer (ADR-002: Hono edge-only handlers).
 * Dispatch handlers publish the resolved upstream id here so the app's
 * request-log middleware can include it in the per-request log line without
 * parsing request bodies itself; the client auth gate (ADR-007) publishes the
 * authenticated client here so the handlers can enforce the per-client alias
 * ACL. Lives in the gateway core — not in `src/httpapi/app.ts` — so the
 * import graph stays acyclic: the HTTP layer imports the gateway core, never
 * the reverse.
 */
export interface GatewayEnv {
  Variables: {
    /** Upstream id resolved for this request; unset when routing failed before dispatch. */
    upstreamId?: string;
    /**
     * Per-request correlation id (specs/domains/observability.md): minted by
     * the app's first middleware so every line of one request — the request
     * log and the dispatch's per-attempt lines — carries the same value.
     */
    requestId?: string;
    /**
     * The authenticated client (ADR-007): set by the client Bearer gate on a
     * match; unset whenever no `clients` block is configured — then no ACL
     * applies and every configured alias is addressable.
     */
    client?: GatewayClient;
  };
}

/** The authenticated client identity the dispatch handlers see. */
export interface GatewayClient {
  /** Client entry name (verbatim from the config). */
  name: string;
  /** The aliases this client may address (`clients[].models` from the config). */
  allowedModels: readonly string[];
}

/** The startup-built alias table the HTTP layer resolves against. */
export interface RoutingTable {
  /** Every configured alias, in config order (`GET /llm/v1/models` order). */
  aliases(): readonly string[];
  /**
   * The alias's usable routes in config order — null when the alias is not
   * configured or none of its routes' upstreams exist in the registry (the
   * config loader rejects broken cross-references at startup, so the second
   * case is defensive only). Pure existence lookup: reads no state — the
   * 404 decision at the HTTP layer.
   */
  routes(alias: string): readonly ModelRouteConfig[] | null;
  /**
   * The alias's routing-retry policy (ADR-021): the entry's `retry` block —
   * `retries` repeat passes after the first, each preceded by `intervalMs` —
   * when the alias is configured and the block is set; null for an
   * unconfigured alias and for a configured entry without the block. A pure
   * config lookup like `routes` — no balancer state, no upstream contact.
   * Through the rebuildable holder it reads the current build at call time,
   * so a runtime models mutation (ADR-013) changes the answer for the next
   * request without a restart.
   */
  retryPolicy(alias: string): ModelRetryConfig | null;
  /**
   * Balance- and health-aware route selection (specs/domains/load-balancing.md):
   * with `affinityKey` (session affinity, ADR-009) the bound route wins when
   * eligible; with `affinityPrefixes` each derived-key composite is probed
   * the same way when no canonical binding serves — the first eligible hit
   * pre-binds `affinityKey` and wins; otherwise the next route the alias may
   * be served by, skipping `tried` route ids (this request already failed
   * there) and health-excluded routes. Null → nothing eligible — the
   * dispatch answers `503`.
   */
  select(
    alias: string,
    tried?: ReadonlySet<string>,
    affinityKey?: string,
    affinityPrefixes?: readonly string[],
  ): RouteSelection | null;
  /**
   * Record one attempt's outcome against the selected route's health (and,
   * with a key, the affinity map): a success binds the key and drops the
   * consumed `affinityPrefixes` composites of the alias; a failure keeps
   * the existing release-if-matches semantics and never clears prefixes.
   * `reason.status` — the failing response's HTTP status, carried into the
   * trace lines so the log tells what kind of failure moved the health.
   */
  report(
    selection: RouteSelection,
    ok: boolean,
    affinityKey?: string,
    affinityPrefixes?: readonly string[],
    reason?: FailureReason,
  ): void;

  /**
   * Trace-only health dump of the alias's routes (see
   * RouteBalancer.healthSnapshot) — consumed by the dispatcher's
   * `no healthy route` forensics line.
   */
  healthSnapshot(alias: string, affinityKey?: string): readonly RouteHealthSnapshot[];
}

/**
 * Build the alias table from the validated config's `models` array and the
 * upstream registry. Route selection and health live in the route balancer
 * (specs/domains/load-balancing.md) this table wraps: `round-robin` rotates
 * the routes in config order; `"weighted-round-robin"` rotates a schedule
 * where each route appears `weight` times (default 1) — proportional over
 * every full cycle, deterministic within it.
 */
export function createRoutingTable(
  models: readonly ModelConfig[],
  registry: UpstreamRegistry,
  options: RouteBalancerOptions = {},
): RoutingTable {
  const balancer = createRouteBalancer(models, registry, options);

  return {
    aliases: () => models.filter((entry) => balancer.routesOf(entry.alias) !== null).map((entry) => entry.alias),

    routes: (alias: string) => balancer.routesOf(alias),

    retryPolicy: (alias: string) => models.find((entry) => entry.alias === alias)?.retry ?? null,

    select: (alias: string, tried?: ReadonlySet<string>, affinityKey?: string, affinityPrefixes?: readonly string[]) =>
      balancer.select(alias, tried, affinityKey, affinityPrefixes),

    report: (
      selection: RouteSelection,
      ok: boolean,
      affinityKey?: string,
      affinityPrefixes?: readonly string[],
      reason?: FailureReason,
    ) => balancer.report(selection, ok, affinityKey, affinityPrefixes, reason),

    healthSnapshot: (alias: string, affinityKey?: string) => balancer.healthSnapshot(alias, affinityKey),
  };
}

/**
 * The rebuildable alias table: one stable `RoutingTable` object the HTTP
 * layer's handlers capture at mount time, delegating every call to the
 * *current* build — so the management CRUD's model mutations can swap the
 * build without re-mounting anything.
 *
 * `rebuild()` constructs a fresh table over the given models block and
 * replaces the internal reference in one assignment (Bun's single-threaded
 * event loop makes the swap atomic; no request observes a half-built table).
 * A request already in flight keeps the selection it made and completes
 * against the build that served it — only requests starting after the swap
 * resolve against the new table. Health state starts fresh per rebuild:
 * the ADR-013 hot-apply swapped the upstream instances underneath, so the
 * old health bookkeeping describes routes of a prior configuration.
 */
export interface RebuildableRoutingTable {
  /**
   * The stable table object: hand it to the `/llm/v1` handlers exactly like
   * a `createRoutingTable` build. Every method reads the current build at
   * call time, so a rebuild is visible to the next request without a
   * restart.
   */
  readonly table: RoutingTable;
  /** The models block the current build was made over (the store's snapshot at last rebuild). */
  readonly models: readonly ModelConfig[];
  /**
   * Build a fresh routing table over `models` (same registry, same balancer
   * options) and atomically make it the target of `table`. The models block
   * handed in is the store's freshly persisted, normalized snapshot.
   */
  rebuild(models: readonly ModelConfig[]): void;
}

/**
 * Create the rebuildable alias table over the validated `models` block and
 * the upstream registry. Runtime models CRUD (ADR-013) calls `rebuild()`
 * after each applied mutation; with the CRUD never mounted (no config
 * store wired) the delegating object simply serves its single startup build.
 */
export function createRebuildableRoutingTable(
  models: readonly ModelConfig[],
  registry: UpstreamRegistry,
  options: RouteBalancerOptions = {},
): RebuildableRoutingTable {
  let currentModels = models;
  let current = createRoutingTable(currentModels, registry, options);
  return {
    table: {
      aliases: () => current.aliases(),
      routes: (alias: string) => current.routes(alias),
      retryPolicy: (alias: string) => current.retryPolicy(alias),
      select: (alias: string, tried?: ReadonlySet<string>, affinityKey?: string, affinityPrefixes?: readonly string[]) =>
        current.select(alias, tried, affinityKey, affinityPrefixes),
      report: (
        selection: RouteSelection,
        ok: boolean,
        affinityKey?: string,
        affinityPrefixes?: readonly string[],
        reason?: FailureReason,
      ) => current.report(selection, ok, affinityKey, affinityPrefixes, reason),
      healthSnapshot: (alias: string, affinityKey?: string) => current.healthSnapshot(alias, affinityKey),
    },
    get models() {
      return currentModels;
    },
    rebuild(nextModels: readonly ModelConfig[]): void {
      currentModels = nextModels;
      current = createRoutingTable(nextModels, registry, options);
    },
  };
}

/**
 * The per-client alias ACL (ADR-008): an authenticated client may address an
 * alias only when it is listed in that client's `models`. An undefined client
 * means no `clients` block is configured — the surface is then unauthenticated
 * (no gate mounted, ADR-007) and every configured alias is addressable.
 */
export function clientMayUse(client: GatewayClient | undefined, alias: string): boolean {
  return client === undefined || client.allowedModels.includes(alias);
}

/**
 * Type-only re-export: the HTTP layer's wiring surface. `src/httpapi/app.ts`
 * may not import the upstream registry (specs/architecture/layers.md
 * invariant 3 — it imports the gateway core only), so the registry type
 * reaches `createApp` through this module. Type-only: no runtime coupling,
 * mirroring the upstream.ts → config/schema.ts pattern.
 */
export type { UpstreamRegistry };
