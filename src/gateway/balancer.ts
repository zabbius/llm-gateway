/**
 * The route balancer (specs/domains/load-balancing.md): per-alias route
 * selection with health tracking, consumed by the alias routing table
 * (specs/domains/routing.md, ADR-008) and the completions dispatch handlers.
 *
 * Selection: the entry's `balance.strategy` expands its routes into a
 * rotation schedule — `"round-robin"` keeps config order (one slot per
 * route); `"weighted-round-robin"` repeats each route `weight` times
 * (default 1) so a full cycle is proportional to the weights and
 * deterministic within it. Selection scans forward from the schedule's
 * rotation pointer and skips slots that are already tried in the current
 * request or excluded by the route's health state; the picked slot becomes
 * the new pointer. Nothing eligible → null — the dispatch answers `503`.
 *
 * The `"priority"` strategy sorts the schedule by each route's `priority`
 * (default 0, descending, stable — equal tiers keep config order) and always
 * scans from the top: the highest tier serves until it fails, then the
 * request descends to the next tier through the tried-set; there is no
 * rotation pointer.
 *
 * Per-route error cooldown (config `errorCooldownSeconds`, default 0 — every
 * strategy): a configured value closes the route on the FIRST failed attempt
 * of any pre-first-byte class (a thrown forward, a synthesized envelope, a
 * relayed 5xx or a relayed 429) for exactly that many seconds — stricter
 * than the threshold health below it, which stays the default (0) behavior
 * with the quota refusals poisoning nothing.
 *
 * Health (in-memory, per route = per `(alias, upstream, model)` triple): a
 * pre-first-byte failure — the upstream's synthesized 502/504 envelopes, a
 * relayed 5xx, or a relayed 429, i.e. `status >= 500 || status === 429` —
 * counts as a route failure; any other relayed response counts as success
 * (a client-caused 4xx is not the route's fault, and a 200/SSE response
 * means streaming started — there is no failover past the first byte). N
 * consecutive failures open the route for a cooldown; after the cooldown a
 * single half-open probe decides recovery (success closes it again, failure
 * re-opens it). While a half-open probe is in flight the route takes no
 * further attempts. The thresholds are module constants — not configuration
 * — in the MVP; `now` is injected for deterministic tests.
 *
 * Session affinity (ADR-009, specs/domains/load-balancing.md): requests that
 * carry an affinity key — the `X-Session-Id` header, else the OpenAI `user`
 * field, extracted by the dispatch handler — stick to one route. A
 * key→route binding lives in a memory-only LRU map bounded at
 * `AFFINITY_MAX_ENTRIES` entries and dies with the process. A keyed `select`
 * prefers the bound route when it is eligible (healthy, untried) and falls
 * back to the strategy schedule otherwise; every success re-binds the key,
 * and a pre-first-byte failure on the bound route releases the binding — so
 * a keyed request migrates with failover and re-binds wherever it lands.
 * Without a key, selection is the pure strategy choice.
 *
 * Derived-key prefixes extend the same map: a caller may pass fallback keys
 * (`affinityPrefixes` — e.g. conversation-derived ids minted before a stable
 * session key existed). A keyed `select` probes the canonical composite
 * first, then each prefix composite in order; a prefix hit is an affinity
 * win that pre-binds the canonical key to the hit route, so the session
 * converges on one map entry per dialog — a success re-binds the canonical
 * and drops the consumed prefix composites, while a pre-first-byte failure
 * keeps the existing release-if-matches semantics (the pre-bind is freed by
 * the same branch, the prefixes survive for the retry).
 *
 * Dependencies point downward only (specs/architecture/layers.md): config
 * vocabulary type-only, upstreams exclusively through the interface and the
 * registry; a concrete upstream class never appears here.
 */
import type pino from "pino";
import type { ModelConfig, ModelRouteConfig } from "../config/schema.ts";
import type { ProxyResponse, Upstream } from "../upstreams/upstream.ts";
import type { UpstreamRegistry } from "../upstreams/registry.ts";
import { keyId } from "./conversation-key.ts";

/**
 * Consecutive pre-first-byte failures that open a route for the cooldown.
 * A module constant, not a config key: health tuning is not surface grammar
 * (specs/domains/load-balancing.md, Configuration).
 */
export const ROUTE_FAILURE_THRESHOLD = 3;

/** How long a route stays skipped after opening (ms); a module constant, same rationale. */
export const ROUTE_COOLDOWN_MS = 30_000;

/**
 * Live session→route bindings the affinity map holds at most (ADR-009) —
 * across all aliases, least-recently-used evicted first, so client-supplied
 * keys (`X-Session-Id`, `user`) cannot grow it without bound. A module
 * constant, same rationale as the health thresholds.
 */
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
  /**
   * Stable route identity (`alias|upstream|model`): the key the dispatch
   * handler tracks its per-request attempts by and the balancer keys health
   * with — a route is scoped to its alias entry.
   */
  readonly routeId: string;
  /** Registry hit for the route's upstream. */
  readonly upstream: Upstream;
  /** The route's provider-native model id — what upstream receives in `body.model`. */
  readonly upstreamModel: string;
  /**
   * How the slot was picked: `affinity`/`prefix` are session-bound — the
   * session's relay binding lives on this route — `probe` is the half-open
   * cooldown trial, `rotation` the rotating strategies' schedule scan,
   * `priority` the priority strategy's tier scan (no rotation pointer —
   * every scan restarts at the top tier). The traces carry it.
   */
  readonly how: "affinity" | "prefix" | "probe" | "rotation" | "priority";
}

/** The selection + health surface the routing table exposes to dispatch. */
export interface RouteBalancer {
  /**
   * The alias's usable routes in config order — null when the alias is not
   * configured or none of its routes' upstreams exist in the registry (the
   * config loader rejects broken cross-references at startup, so the second
   * case is defensive only). Pure: reads no state.
   */
  routesOf(alias: string): readonly ModelRouteConfig[] | null;
  /**
   * Pick the next eligible route: a live affinity binding for `affinityKey`
   * (session affinity, ADR-009) wins when the bound route is eligible — not
   * tried in this request, healthy per the state machine; otherwise, and
   * whenever no key is given, the scan runs forward from the rotation
   * pointer, skipping slots whose routeId is in `tried` (this request
   * already failed there) or whose health excludes them (open cooldown,
   * half-open probe in flight). The pointer advances to the picked slot —
   * an affinity pick is an actual selection like any other. Null → nothing
   * eligible; the pointer stays untouched and the dispatch answers `503`.
   *
   * With `affinityPrefixes` (derived fallback keys, probed in order): when
   * no canonical binding serves, each prefix composite is probed the same
   * way — the first eligible prefix hit is an affinity win that pre-binds
   * `affinityKey` to the hit route before the strategy scan is reached.
   */
  select(
    alias: string,
    tried?: ReadonlySet<string>,
    affinityKey?: string,
    affinityPrefixes?: readonly string[],
  ): RouteSelection | null;
  /**
   * Record one attempt's outcome — the only state-mutating call. With
   * `affinityKey`: a success binds the key to the selection's route (re-bound
   * on every success, LRU-refreshed); a pre-first-byte failure releases the
   * binding when it names the failed route, so the key migrates with
   * failover and re-binds wherever the request lands. A success also drops
   * the consumed `affinityPrefixes` composites of the alias — the canonical
   * binding carries the session from here on (a failure never clears
   * prefixes: the retry must not lose the affinity).
   */
  report(
    selection: RouteSelection,
    ok: boolean,
    affinityKey?: string,
    affinityPrefixes?: readonly string[],
    reason?: FailureReason,
  ): void;

  /**
   * Trace-only state dump for one alias (specs/domains/observability.md):
   * every route's health facts plus whether the given affinity key currently
   * binds to it. Serves the `no healthy route` 503 forensics — the dispatcher
   * logs the snapshot when selection finds nothing eligible.
   */
  healthSnapshot(alias: string, affinityKey?: string): readonly RouteHealthSnapshot[];
}

/**
 * The failure classification (specs/domains/load-balancing.md): a response
 * that proves the route failed before its first byte — synthesized
 * 502/504/502-TLS envelopes, a relayed 5xx, or a relayed 429 — fails the
 * route; everything else (including 4xx like 400/404, and 200/SSE) counts
 * the attempt as healthy and is relayed to the client unchanged.
 */
export function isPreFirstByteFailure(response: ProxyResponse): boolean {
  return response.status >= 500 || response.status === 429;
}

/**
 * The health-poisoning classification: which pre-first-byte failures name
 * the ROUTE as broken. A relayed 5xx (or a synthesized 502/504) proves the
 * route cannot serve; a relayed 429 is a quota/rate refusal — the route is
 * reachable and the refusal names the caller's session or budget, so it
 * fails the attempt over without touching the health state.
 */
export function isRoutePoisoningFailure(response: ProxyResponse): boolean {
  return response.status >= 500;
}

/** Why one attempt failed — the report() reason (trace + health semantics). */
export interface FailureReason {
  /** The failing response's HTTP status. */
  status?: number;
  /**
   * Whether the failure counts toward the failure streak and the cooldown
   * (default true — contract rejections and 5xx poison; quota 429s do not).
   */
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
  /**
   * True when the scan rotates from `next` and advances it on a pick. False
   * for the `priority` strategy: its scan always restarts at the top, so the
   * tier order — not a rotation — drives every selection.
   */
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
 * registry. Routes whose upstream is missing from the registry are dropped
 * at build time — unreachable through normal startup (the config loader
 * fails on broken cross-references) but fail-closed if a balancer is ever
 * built by hand. An entry left without usable routes contributes nothing:
 * `routesOf` answers null and the dispatch handler treats the alias as
 * unconfigured (404).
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

  /**
   * Session affinity (ADR-009): composite key `alias + "\n" + sessionKey` →
   * routeId, LRU-ordered (Map insertion order; delete+set refreshes recency).
   * The alias grammar (`^[^\s/]+$`, `src/config/schema.ts`) excludes
   * whitespace, so the separator makes the composite injective on
   * (alias, key). Memory-only: dies with the process.
   */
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
      // Highest priority serves first (default 0); equal tiers keep config
      // order — the stable sort makes the "any of them" tie-break the
      // deterministic config order.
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

  /**
   * Serve the route bound under `composite` when it is eligible — not tried
   * in this request, healthy per the state machine, live in the registry. A
   * served hit refreshes the composite's LRU recency, advances the rotation
   * pointer, and may occupy the half-open probe slot. Null → unbound or the
   * bound route is ineligible; the binding itself is not dropped here —
   * only report() releases bindings.
   */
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
      // wins before the strategy scan — the canonical composite first, then
      // each derived-key prefix in order. An ineligible bound route (tried
      // here, open, half-open-occupied) falls through without dropping the
      // binding — only a failure of the bound route itself releases it.
      if (keyIsUsable(affinityKey) && affinityLimit > 0) {
        const canonical = affinityPick(schedule, at, tried, `${alias}\n${affinityKey}`);
        if (canonical !== null) {
          log?.trace(
            { alias, routeId: canonical.routeId, how: "affinity", key: keyId(affinityKey), tried: tried.size },
            "selection — serving the session's bound route",
          );
          return { ...canonical, how: "affinity" };
        }
        // Derived-key prefixes: the first eligible prefix composite hit is
        // an affinity win for the whole session — the canonical key is
        // pre-bound to the hit route so this request's report() sees a live
        // binding either way (a failure releases it through the same
        // release-if-matches branch; a success re-binds and consumes the
        // prefixes).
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
      // Session affinity bookkeeping (ADR-009): the alias comes from the
      // balancer's own route facts (never parsed out of the routeId — aliases
      // may contain any non-whitespace character). Bind on success; on
      // failure release only a binding that names the failed route, so a
      // schedule-scanned attempt does not evict a stale-but-unfailed binding.
      const boundAlias = facts.get(selection.routeId)?.alias;
      if (keyIsUsable(affinityKey) && affinityLimit > 0 && boundAlias !== undefined) {
        const composite = `${boundAlias}\n${affinityKey}`;
        if (ok) {
          bindAffinity(boundAlias, affinityKey, selection.routeId);
          log?.trace(
            { alias: boundAlias, key: keyId(affinityKey), routeId: selection.routeId },
            "affinity — key bound to the serving route",
          );
          // Consumed prefixes: the canonical binding now carries the
          // session — the alias's prefix composites consulted for this
          // request are dropped, keeping ~one map entry per live dialog.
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
      // The per-route error cooldown (config `errorCooldownSeconds`, default
      // 0): when configured, EVERY failed attempt — a thrown forward, a
      // synthesized 502/504 envelope, a relayed 5xx AND a relayed 429 —
      // closes the route for exactly that long, on the first failure, before
      // any threshold logic. 0 falls through to the built-in threshold
      // health, where the quota refusals poison nothing.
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
      // the route is reachable — the refusal names the caller's session or
      // budget, not the route's health. The failure streak counts only the
      // hard classes (5xx and worse); a quota answer still releases the
      // half-open probe slot (the route demonstrably answers).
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
