/**
 * The route balancer (specs/domains/load-balancing.md): per-alias strategy
 * schedules, selection, in-memory per-route health, and the session-affinity
 * map (ADR-009). Dependencies point downward only
 * (specs/architecture/layers.md): config vocabulary type-only, upstreams
 * exclusively through the interface and the registry.
 */
import type pino from "pino";
import type { ModelConfig, ModelRouteConfig } from "../config/schema.ts";
import type { ProxyResponse, Upstream } from "../upstreams/upstream.ts";
import type { UpstreamRegistry } from "../upstreams/registry.ts";
import { keyId } from "./conversation-key.ts";

/** Consecutive pre-first-byte failures that open a route for the cooldown —
 *  a module constant, not config (specs/domains/load-balancing.md, Configuration). */
export const ROUTE_FAILURE_THRESHOLD = 3;

/** How long a route stays skipped after opening (ms); a module constant, same rationale. */
export const ROUTE_COOLDOWN_MS = 30_000;

/** Session→route bindings the affinity map holds at most, LRU-evicted, across
 *  all aliases (ADR-009) — client-supplied keys cannot grow it without bound. */
export const AFFINITY_MAX_ENTRIES = 10_000;

/** Injectable knobs — tests pin `now`, the threshold, the cooldown, and the affinity bound. */
export interface RouteBalancerOptions {
  /** Transition lines (route opened / recovered) are logged here when given. */
  logger?: pino.Logger;
  /** Wall clock; defaults to Date.now. */
  now?: () => number;
  /** Consecutive failures that open a route; defaults to ROUTE_FAILURE_THRESHOLD. */
  failureThreshold?: number;
  /** Open-route cooldown in ms; defaults to ROUTE_COOLDOWN_MS. */
  cooldownMs?: number;
  /** LRU bound on session→route bindings; defaults to AFFINITY_MAX_ENTRIES. */
  affinityMaxEntries?: number;
}

/** One balance- and health-aware pick the dispatch handler forwards to. */
export interface RouteSelection {
  /** Stable route identity `alias|upstream|model` — the health key and the
   *  per-request tried-set key; a route is scoped to its alias entry. */
  readonly routeId: string;
  /** Registry hit for the route's upstream. */
  readonly upstream: Upstream;
  /** The route's provider-native model id — what upstream receives in `body.model`. */
  readonly upstreamModel: string;
  /** How the slot was picked — the traces carry it (specs/domains/load-balancing.md). */
  readonly how:
    | "affinity" // the session's bound route served
    | "prefix" // a derived-prefix hit pre-bound the canonical key here
    | "probe" // the half-open cooldown trial
    | "rotation" // the rotating strategies' schedule scan
    | "priority"; // the priority tier scan — no rotation pointer
}

/** The selection + health surface the routing table exposes to dispatch. */
export interface RouteBalancer {
  /** The alias's usable routes in config order — null → unconfigured, the
   *  dispatch answers 404; pure, reads no state (specs/domains/load-balancing.md). */
  routesOf(alias: string): readonly ModelRouteConfig[] | null;
  /** Pick the next eligible route — an eligible affinity binding (canonical
   *  key, then prefixes, ADR-009) wins first, else the strategy scan skips
   *  tried and unhealthy slots; null → nothing eligible, the dispatch answers
   *  `503` and the rotation pointer stays untouched (load-balancing.md, Flow). */
  select(
    alias: string,
    tried?: ReadonlySet<string>,
    affinityKey?: string,
    affinityPrefixes?: readonly string[],
  ): RouteSelection | null;
  /** Record one attempt's outcome — the only state-mutating call: health
   *  bookkeeping plus the affinity lifecycle (bind/re-bind on success, release
   *  a binding naming the failed route, drop the consumed prefixes — ADR-009,
   *  specs/domains/load-balancing.md). */
  report(
    selection: RouteSelection,
    ok: boolean,
    affinityKey?: string,
    affinityPrefixes?: readonly string[],
    reason?: FailureReason,
  ): void;

  /** Trace-only per-route health dump — the `503` forensics line's payload
   *  (specs/domains/observability.md, trace row). */
  healthSnapshot(alias: string, affinityKey?: string): readonly RouteHealthSnapshot[];
}

/** The route failed before its first byte: `status >= 500 || status === 429` —
 *  everything else is servable and relayed (specs/domains/load-balancing.md). */
export function isPreFirstByteFailure(response: ProxyResponse): boolean {
  return response.status >= 500 || response.status === 429;
}

/** The health-poisoning class: a 5xx names the route broken; a 429 quota
 *  refusal fails over without touching health (specs/domains/load-balancing.md). */
export function isRoutePoisoningFailure(response: ProxyResponse): boolean {
  return response.status >= 500;
}

/** Why one attempt failed — the report() reason (trace + health semantics). */
export interface FailureReason {
  /** The failing response's HTTP status. */
  status?: number;
  /** Counts toward the streak and the cooldown (default true — 5xx poisons,
   *  quota 429s do not). */
  poisoning?: boolean;
}

interface ScheduleSlot {
  readonly route: ModelRouteConfig;
  readonly routeId: string;
}

/** Per-alias rotation state: the strategy-expanded schedule plus the pointer. */
interface Schedule {
  readonly slots: readonly ScheduleSlot[];
  /** Index of the next slot the scan starts at (rotation strategies only). */
  next: number;
  /** True when a pick advances `next`; false for `priority`, whose scan
   *  restarts at the top tier on every selection (no pointer). */
  readonly rotating: boolean;
  /** The usable routes in config order — `routesOf`'s existence answer. */
  readonly configOrder: readonly ModelRouteConfig[];
}

/** Per-route health state (in-memory, process lifetime). */
interface RouteHealth {
  /** Consecutive pre-first-byte failures; any success resets to 0. */
  failures: number;
  /** Epoch ms until which the route stays open (0 = closed). */
  openUntil: number;
  /** True while the single half-open probe is in flight. */
  probeInFlight: boolean;
}

/** Log fields for a route's transition lines. */
interface RouteFacts {
  alias: string;
  upstreamId: string;
  model: string;
  /** The route's configured error cooldown in ms (0 = built-in threshold health). */
  markMs: number;
}

/** One route's trace-time health row (see RouteBalancer.healthSnapshot). */
export interface RouteHealthSnapshot {
  routeId: string;
  upstreamId: string;
  model: string;
  /** Consecutive pre-first-byte failures (0 = healthy streak). */
  failures: number;
  /** Milliseconds left in the open cooldown (0 = closed). */
  cooldownMsLeft: number;
  /** True while the single half-open probe is in flight. */
  probeInFlight: boolean;
  /** True when the given affinity key currently binds to this route. */
  bound: boolean;
}

/**
 * Build the balancer over the validated `models` block and the upstream
 * registry. Routes whose upstream is missing drop at build time (the config
 * loader rejects broken cross-references; fail-closed for hand-built
 * balancers); a route-less alias dispatches as unconfigured (404).
 */
export function createRouteBalancer(
  models: readonly ModelConfig[],
  registry: UpstreamRegistry,
  options: RouteBalancerOptions = {},
): RouteBalancer {
  const now = options.now ?? Date.now;
  const threshold = options.failureThreshold ?? ROUTE_FAILURE_THRESHOLD;
  const cooldownMs = options.cooldownMs ?? ROUTE_COOLDOWN_MS;
  const affinityLimit = options.affinityMaxEntries ?? AFFINITY_MAX_ENTRIES;
  const log = options.logger;

  const schedules = new Map<string, Schedule>();
  const health = new Map<string, RouteHealth>();
  const facts = new Map<string, RouteFacts>();

  /** Composite key `alias + "\n" + key` → routeId, LRU-ordered (delete+set
   *  refreshes recency); the alias grammar excludes whitespace, so the
   *  separator keeps the composite injective. Memory-only, dies with the
   *  process. */
  const affinity = new Map<string, string>();

  /** Bind (or re-bind) key → routeId, evicting the least-recently-used entries past the bound. */
  function bindAffinity(alias: string, key: string, routeId: string): void {
    const composite = `${alias}\n${key}`;
    affinity.delete(composite); // re-binding an existing key refreshes its recency
    while (affinity.size >= affinityLimit) {
      const oldest = affinity.keys().next();
      if (oldest.done) break; // defensive: the map cannot be empty past a positive bound
      affinity.delete(oldest.value);
    }
    affinity.set(composite, routeId);
  }

  /** A usable affinity key: present and non-empty (an empty key is no key). */
  function keyIsUsable(key: string | undefined): key is string {
    return key !== undefined && key.length > 0;
  }

  for (const entry of models) {
    const usable = entry.routes.filter((route) => registry.find(route.upstream) !== undefined);
    let expanded: readonly ModelRouteConfig[];
    if (entry.balance.strategy === "weighted-round-robin") {
      expanded = usable.flatMap((route) => Array.from({ length: route.weight ?? 1 }, () => route));
    } else if (entry.balance.strategy === "priority") {
      // Highest priority serves first (default 0); the stable sort keeps
      // equal tiers in config order (specs/domains/load-balancing.md).
      expanded = [...usable].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    } else {
      expanded = usable;
    }
    if (expanded.length === 0) continue;
    schedules.set(
      entry.alias,
      {
        slots: expanded.map((route) => {
          const routeId = `${entry.alias}|${route.upstream}|${route.model}`;
          facts.set(routeId, {
            alias: entry.alias,
            upstreamId: route.upstream,
            model: route.model,
            markMs: (route.errorCooldownSeconds ?? 0) * 1_000,
          });
          return { route, routeId };
        }),
        next: 0,
        rotating: entry.balance.strategy !== "priority",
        configOrder: usable,
      },
    );
  }

  function healthOf(routeId: string): RouteHealth {
    let state = health.get(routeId);
    if (state === undefined) {
      state = { failures: 0, openUntil: 0, probeInFlight: false };
      health.set(routeId, state);
    }
    return state;
  }

  /** True when the route may take an attempt at time `at`. */
  function eligible(state: RouteHealth | undefined, at: number): boolean {
    if (state === undefined) return true;
    if (state.openUntil > at) return false; // open — cooling down
    if (state.probeInFlight) return false; // half-open occupied by the single probe
    return true;
  }

  /** Serve the composite's bound route when eligible (untried, healthy, live
   *  in the registry); a served hit refreshes the LRU recency, advances the
   *  rotation pointer and may occupy the half-open probe. Null → unbound or
   *  ineligible — only report() releases a binding, never this probe. */
  function affinityPick(
    schedule: Schedule,
    at: number,
    tried: ReadonlySet<string>,
    composite: string,
  ): Omit<RouteSelection, "how"> | null {
    const boundRouteId = affinity.get(composite);
    if (boundRouteId === undefined) return null;
    const index = schedule.slots.findIndex((slot) => slot.routeId === boundRouteId);
    if (index < 0) return null;
    const slot = schedule.slots[index] as ScheduleSlot;
    const state = health.get(slot.routeId);
    const upstream = registry.find(slot.route.upstream);
    if (tried.has(slot.routeId) || !eligible(state, at) || upstream === undefined) return null;
    affinity.delete(composite);
    affinity.set(composite, boundRouteId); // a served hit refreshes LRU recency
    if (schedule.rotating) schedule.next = (index + 1) % schedule.slots.length;
    if (state !== undefined && state.openUntil > 0 && state.openUntil <= at) {
      // Cooldown expired: this affinity pick is the half-open single probe.
      state.probeInFlight = true;
    }
    return { routeId: slot.routeId, upstream, upstreamModel: slot.route.model };
  }

  return {
    routesOf(alias: string): readonly ModelRouteConfig[] | null {
      const schedule = schedules.get(alias);
      if (schedule === undefined) return null;
      // The usable routes in config order — the schedule's weight expansion
      // and the priority sort are selection facts, not existence facts.
      return schedule.configOrder;
    },

    select(
      alias: string,
      tried: ReadonlySet<string> = new Set<string>(),
      affinityKey?: string,
      affinityPrefixes?: readonly string[],
    ): RouteSelection | null {
      const schedule = schedules.get(alias);
      if (schedule === undefined) return null;
      const at = now();
      const count = schedule.slots.length;

      // Session affinity (ADR-009): a live binding naming an eligible slot
      // wins before the strategy scan — canonical composite, then prefixes.
      // An ineligible bound route falls through without dropping the binding.
      if (keyIsUsable(affinityKey) && affinityLimit > 0) {
        const canonical = affinityPick(schedule, at, tried, `${alias}\n${affinityKey}`);
        if (canonical !== null) {
          log?.trace(
            { alias, routeId: canonical.routeId, how: "affinity", key: keyId(affinityKey), tried: tried.size },
            "selection — serving the session's bound route",
          );
          return { ...canonical, how: "affinity" };
        }
        // The first eligible prefix hit is an affinity win: it pre-binds the
        // canonical key to the hit route (specs/domains/load-balancing.md).
        for (const prefix of affinityPrefixes ?? []) {
          if (!keyIsUsable(prefix)) continue;
          const viaPrefix = affinityPick(schedule, at, tried, `${alias}\n${prefix}`);
          if (viaPrefix !== null) {
            bindAffinity(alias, affinityKey, viaPrefix.routeId);
            log?.trace(
              {
                alias,
                routeId: viaPrefix.routeId,
                how: "prefix",
                key: keyId(affinityKey),
                tried: tried.size,
              },
              "selection — continuation prefix matched a predecessor turn's binding",
            );
            return { ...viaPrefix, how: "prefix" };
          }
        }
      }

      // The priority schedule has no rotation: every scan restarts at the
      // top tier, so a recovered higher tier takes the traffic back.
      const start = schedule.rotating ? schedule.next : 0;
      for (let step = 0; step < count; step++) {
        const index = (start + step) % count;
        const slot = schedule.slots[index] as ScheduleSlot;
        if (tried.has(slot.routeId)) continue;
        const state = health.get(slot.routeId);
        if (!eligible(state, at)) continue;
        const upstream = registry.find(slot.route.upstream);
        if (upstream === undefined) continue; // defensive: the schedule only holds registry-filtered routes
        if (schedule.rotating) schedule.next = (index + 1) % count;
        const probe = state !== undefined && state.openUntil > 0 && state.openUntil <= at;
        if (probe) {
          // Cooldown expired: this attempt is the half-open single probe.
          state.probeInFlight = true;
        }
        const how = probe ? "probe" : schedule.rotating ? "rotation" : "priority";
        log?.trace(
          { alias, routeId: slot.routeId, how, tried: tried.size },
          "selection — strategy scan",
        );
        return {
          routeId: slot.routeId,
          upstream,
          upstreamModel: slot.route.model,
          how,
        };
      }
      log?.trace(
        { alias, key: keyIsUsable(affinityKey) ? keyId(affinityKey) : undefined, tried: tried.size },
        "selection — no eligible route",
      );
      return null;
    },

    report(
      selection: RouteSelection,
      ok: boolean,
      affinityKey?: string,
      affinityPrefixes?: readonly string[],
      reason?: FailureReason,
    ): void {
      // The alias comes from the route facts — never parsed out of the
      // routeId (aliases may contain any non-whitespace character). Bind on
      // success; on failure release only a binding naming the failed route.
      const boundAlias = facts.get(selection.routeId)?.alias;
      if (keyIsUsable(affinityKey) && affinityLimit > 0 && boundAlias !== undefined) {
        const composite = `${boundAlias}\n${affinityKey}`;
        if (ok) {
          bindAffinity(boundAlias, affinityKey, selection.routeId);
          log?.trace(
            { alias: boundAlias, key: keyId(affinityKey), routeId: selection.routeId },
            "affinity — key bound to the serving route",
          );
          // Consumed prefixes: the canonical binding carries the session —
          // drop the prefix composites consulted for this request.
          for (const prefix of affinityPrefixes ?? []) {
            if (keyIsUsable(prefix)) affinity.delete(`${boundAlias}\n${prefix}`);
          }
        } else if (affinity.get(composite) === selection.routeId) {
          affinity.delete(composite);
          log?.trace(
            { alias: boundAlias, key: keyId(affinityKey), routeId: selection.routeId },
            "affinity — binding released (the bound route failed)",
          );
        }
      }

      const state = healthOf(selection.routeId);
      if (ok) {
        const wasOpen = state.openUntil > 0;
        state.failures = 0;
        state.openUntil = 0;
        state.probeInFlight = false;
        log?.trace(
          { ...facts.get(selection.routeId), routeId: selection.routeId, failures: 0 },
          "route success recorded — failure streak reset",
        );
        if (wasOpen) {
          log?.info({ ...facts.get(selection.routeId) }, "route recovered — half-open probe succeeded, route closed");
        }
        return;
      }
      const at = now();
      // Per-route error cooldown (ADR-020, config `errorCooldownSeconds`):
      // EVERY failed attempt closes the route on the FIRST failure for the
      // interval, before any threshold logic; 0 falls through to the built-in
      // threshold health, where quota refusals poison nothing.
      const markMs = facts.get(selection.routeId)?.markMs ?? 0;
      if (markMs > 0) {
        const fresh = state.openUntil <= at;
        state.failures += 1;
        state.probeInFlight = false;
        state.openUntil = at + markMs;
        log?.trace(
          { ...facts.get(selection.routeId), routeId: selection.routeId, failures: state.failures, cause: reason?.status },
          "route failure recorded — error cooldown applies",
        );
        if (fresh) {
          log?.warn(
            { ...facts.get(selection.routeId), routeId: selection.routeId, cooldownMs: markMs, cause: reason?.status },
            "route marked unavailable — error cooldown started, selection skips it",
          );
        }
        return;
      }
      const wasOpen = state.openUntil > at;
      // Quota-class refusals (429) poison nothing (specs/domains/load-balancing.md):
      // the route demonstrably answers — the streak counts only the hard
      // classes; a quota answer still releases the half-open probe slot.
      const poisoning = reason?.poisoning ?? true;
      if (!poisoning) {
        state.probeInFlight = false;
        log?.trace(
          {
            ...facts.get(selection.routeId),
            routeId: selection.routeId,
            cause: reason?.status,
            quotaRefusal: true,
          },
          "quota-class refusal — failover without health poisoning",
        );
        return;
      }
      state.failures += 1;
      state.probeInFlight = false;
      log?.trace(
        { ...facts.get(selection.routeId), routeId: selection.routeId, failures: state.failures, cause: reason?.status },
        "route failure recorded",
      );
      if (state.failures >= threshold) {
        state.openUntil = at + cooldownMs;
        if (!wasOpen) {
          log?.warn(
            {
              ...facts.get(selection.routeId),
              failures: state.failures,
              cooldownMs,
              cause: reason?.status,
            },
            "route marked unhealthy — cooldown started, selection skips it",
          );
        }
      }
    },

    healthSnapshot(alias: string, affinityKey?: string): readonly RouteHealthSnapshot[] {
      const schedule = schedules.get(alias);
      if (schedule === undefined) return [];
      const at = now();
      const seen = new Set<string>();
      const rows: RouteHealthSnapshot[] = [];
      for (const slot of schedule.slots) {
        if (seen.has(slot.routeId)) continue; // weighted expansion collapses back to config order
        seen.add(slot.routeId);
        const state = health.get(slot.routeId);
        rows.push({
          routeId: slot.routeId,
          upstreamId: slot.route.upstream,
          model: slot.route.model,
          failures: state?.failures ?? 0,
          cooldownMsLeft: state === undefined ? 0 : Math.max(0, state.openUntil - at),
          probeInFlight: state?.probeInFlight ?? false,
          bound:
            keyIsUsable(affinityKey) && affinity.get(`${alias}\n${affinityKey}`) === slot.routeId,
        });
      }
      return rows;
    },
  };
}
