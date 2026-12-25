/**
 * Route balancer contracts (specs/domains/load-balancing.md): deterministic
 * round-robin and weighted round-robin sequences, per-route health — failure
 * classification, the consecutive-failure threshold opening a route, skip
 * semantics, cooldown expiry followed by the single half-open probe — and
 * the tried-set that drives within-request failover. Time is injected, so
 * every cooldown transition is deterministic.
 */
import { describe, expect, test } from "bun:test";
import type pino from "pino";
import type {Upstream, UpstreamConfig, ModelEntry, ProxyRequest, ProxyResponse} from "../upstreams/upstream.ts";
import { UpstreamRegistry, type UpstreamFactories } from "../upstreams/registry.ts";
import type { ModelConfig, ModelRouteConfig } from "../config/schema.ts";
import {
  createRouteBalancer,
  isPreFirstByteFailure,
  AFFINITY_MAX_ENTRIES,
  ROUTE_COOLDOWN_MS,
  ROUTE_FAILURE_THRESHOLD,
  type RouteSelection,
} from "./balancer.ts";

function fakeLogger(): pino.Logger {
  const noop = () => undefined;
  return {
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => fakeLogger(),
  } as unknown as pino.Logger;
}

function entry(id: string): UpstreamConfig {
  return { type: "openai-compatible", id, baseUrl: "https://upstream.example/v1", apiKey: "sk-test" };
}

class NullUpstream implements Upstream {
  readonly id: string;
  readonly type: UpstreamConfig["type"] = "openai-compatible";

  constructor(config: UpstreamConfig) {
    this.id = config.id;
  }

  async connect(): Promise<void> {}
  async listModels(): Promise<ModelEntry[]> {
    return [];
  }
  async forward(_request: ProxyRequest): Promise<ProxyResponse> {
    return { status: 204, headers: new Headers() };
  }
}

async function registryWith(...ids: string[]) {
  const map = new Map(ids.map((id) => [id, new NullUpstream(entry(id))]));
  const factories: UpstreamFactories = {
    "openai-compatible": (config) => {
      const made = map.get(config.id);
      if (made === undefined) throw new Error(`unexpected id ${config.id}`);
      return made;
    },
  };
  return UpstreamRegistry.create(ids.map(entry), factories, fakeLogger());
}

function modelEntry(alias: string, routes: ModelConfig["routes"], strategy?: ModelConfig["balance"]["strategy"]): ModelConfig {
  return {
    alias,
    routes,
    balance: { strategy: strategy ?? (routes.some((route) => route.weight !== undefined) ? "weighted-round-robin" : "round-robin") },
  };
}

/** Controllable clock for deterministic cooldown transitions. */
function fakeClock() {
  let nowMs = 1_000_000;
  return {
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("isPreFirstByteFailure — the failure classification", () => {
  test("synthesized envelopes, relayed 5xx, and 429 fail the route", () => {
    for (const status of [429, 500, 502, 503, 504]) {
      expect(isPreFirstByteFailure({ status, headers: new Headers() })).toBe(true);
    }
  });

  test("a client-caused 4xx and a servable 2xx do not", () => {
    for (const status of [200, 201, 400, 401, 403, 404, 408, 422]) {
      expect(isPreFirstByteFailure({ status, headers: new Headers() })).toBe(false);
    }
  });
});

describe("createRouteBalancer — strategies", () => {
  test("round-robin rotates routes in config order, then repeats", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      seen.push(balancer.select("dual")?.upstreamModel ?? "null");
    }
    expect(seen).toEqual(["m-alpha", "m-bravo", "m-alpha", "m-bravo", "m-alpha"]);
  });

  test("weighted round-robin repeats each route proportionally to its weight over a cycle", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [
        modelEntry("weighted", [
          { upstream: "alpha", model: "m-alpha", weight: 2 },
          { upstream: "bravo", model: "m-bravo", weight: 1 },
        ]),
      ],
      registry,
    );
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      seen.push(balancer.select("weighted")?.upstreamModel ?? "null");
    }
    expect(seen).toEqual(["m-alpha", "m-alpha", "m-bravo", "m-alpha", "m-alpha", "m-bravo"]);
  });

  test("an absent weight defaults to 1", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [
        modelEntry("weighted", [
          { upstream: "alpha", model: "m-alpha", weight: 2 },
          { upstream: "bravo", model: "m-bravo" },
        ]),
      ],
      registry,
    );
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      seen.push(balancer.select("weighted")?.upstreamModel ?? "null");
    }
    expect(seen).toEqual(["m-alpha", "m-alpha", "m-bravo"]);
  });

  test("weighted copies of one route share a single health state — all copies skip together", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [
        modelEntry("weighted", [
          { upstream: "alpha", model: "m-alpha", weight: 2 },
          { upstream: "bravo", model: "m-bravo", weight: 1 },
        ]),
      ],
      registry,
      { now: clock.now, failureThreshold: 1, cooldownMs: 100 },
    );
    const first = balancer.select("weighted") as RouteSelection; // alpha copy 1
    expect(first.upstreamModel).toBe("m-alpha");
    balancer.report(first, false); // alpha opens (threshold 1) — both of its copies skip
    expect(balancer.select("weighted")?.upstreamModel).toBe("m-bravo");
    const second = balancer.select("weighted") as RouteSelection; // the cycle restarts at bravo
    expect(second.upstreamModel).toBe("m-bravo");
    balancer.report(second, false); // bravo opens too — nothing eligible
    expect(balancer.select("weighted")).toBeNull();
  });

  test("per-alias rotation state is independent", async () => {
    const registry = await registryWith("alpha", "bravo");
    const routes: ModelConfig["routes"] = [
      { upstream: "alpha", model: "m-alpha" },
      { upstream: "bravo", model: "m-bravo" },
    ];
    const balancer = createRouteBalancer([modelEntry("one", routes), modelEntry("two", routes)], registry);
    balancer.select("one"); // advances only "one"
    expect(balancer.select("two")?.upstreamModel).toBe("m-alpha");
    expect(balancer.select("one")?.upstreamModel).toBe("m-bravo");
  });
});

describe("createRouteBalancer — usable routes", () => {
  test("routesOf lists the usable routes in config order; unknown alias and ghost-only alias are null", async () => {
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer(
      [
        modelEntry("usable", [
          { upstream: "alpha", model: "m1" },
          { upstream: "ghost", model: "m2" },
        ]),
        modelEntry("unusable", [{ upstream: "ghost", model: "m3" }]),
      ],
      registry,
    );
    const usable = balancer.routesOf("usable") as ModelRouteConfig[];
    expect(usable.map((route) => route.model)).toEqual(["m1"]);
    expect(balancer.routesOf("unusable")).toBeNull();
    expect(balancer.routesOf("nope")).toBeNull();
  });

  test("a selection carries the registry upstream and the route's model", async () => {
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer([modelEntry("a", [{ upstream: "alpha", model: "m1" }])], registry);
    const selection = balancer.select("a");
    expect(selection?.upstream.id).toBe("alpha");
    expect(selection?.upstreamModel).toBe("m1");
    expect(selection?.routeId).toBe("a|alpha|m1");
  });
});

describe("createRouteBalancer — health", () => {
  test("a failure below the threshold keeps the route eligible; the tried-set excludes it for the request", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer(
      [modelEntry("solo", [{ upstream: "alpha", model: "m1" }])],
      registry,
      { now: clock.now, failureThreshold: 2, cooldownMs: 100 },
    );
    const selection = balancer.select("solo");
    balancer.report(selection as RouteSelection, false);
    expect(balancer.select("solo")).not.toBeNull(); // future requests may retry
    expect(balancer.select("solo", new Set([selection?.routeId ?? ""]))).toBeNull(); // this request is done with it
  });

  test("threshold consecutive failures open the route — selection skips it for the cooldown", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer(
      [modelEntry("solo", [{ upstream: "alpha", model: "m1" }])],
      registry,
      { now: clock.now, failureThreshold: 2, cooldownMs: 100 },
    );
    const first = balancer.select("solo") as RouteSelection;
    balancer.report(first, false);
    const second = balancer.select("solo") as RouteSelection;
    expect(second.routeId).toBe(first.routeId);
    balancer.report(second, false); // threshold reached — route opens

    clock.advance(50); // still inside the cooldown
    expect(balancer.select("solo")).toBeNull();
    expect(balancer.select("solo", new Set<string>())).toBeNull();

    clock.advance(ROUTE_COOLDOWN_MS); // way past the cooldown
    expect(balancer.select("solo")).not.toBeNull(); // half-open probe allowed
  });

  test("quota-class refusals (429) fail the attempt but never poison the health — only a 5xx counts", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer(
      [modelEntry("solo", [{ upstream: "alpha", model: "m1" }])],
      registry,
      { now: clock.now, failureThreshold: 3, cooldownMs: 100 },
    );
    const quota = (status: number) => ({ status, poisoning: false });

    // Three quota refusals in a row: the streak stays at zero, the route
    // keeps serving — no cooldown, no 503 blanket for other dialogs.
    for (let i = 0; i < 3; i++) {
      const selection = balancer.select("solo") as RouteSelection;
      expect(selection).not.toBeNull();
      balancer.report(selection, false, undefined, undefined, quota(429));
    }
    expect(balancer.select("solo")).not.toBeNull();

    // The poisoning streak counts only hard failures: one 5xx after three
    // quota refusals is streak 1, not an instant cooldown.
    let selection = balancer.select("solo") as RouteSelection;
    balancer.report(selection, false, undefined, undefined, { status: 502 });
    expect(balancer.select("solo")).not.toBeNull();

    // Two more 5xx reach the threshold — only then the route opens.
    selection = balancer.select("solo") as RouteSelection;
    balancer.report(selection, false, undefined, undefined, { status: 503 });
    selection = balancer.select("solo") as RouteSelection;
    balancer.report(selection, false, undefined, undefined, { status: 500 });
    expect(balancer.select("solo")).toBeNull();
  });

  test("a quota refusal during a half-open probe releases the probe slot without re-opening the route", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer(
      [modelEntry("solo", [{ upstream: "alpha", model: "m1" }])],
      registry,
      { now: clock.now, failureThreshold: 1, cooldownMs: 100 },
    );
    const first = balancer.select("solo") as RouteSelection;
    balancer.report(first, false); // hard failure opens immediately

    clock.advance(150); // cooldown expired — the next pick is the probe
    const probe = balancer.select("solo") as RouteSelection;
    expect(probe).not.toBeNull();
    // While the probe slot is occupied nothing else is served…
    expect(balancer.select("solo")).toBeNull();
    // …and a quota answer releases the slot WITHOUT a fresh cooldown: the
    // route is reachable, the next request may attempt it again.
    balancer.report(probe, false, undefined, undefined, { status: 429, poisoning: false });
    expect(balancer.select("solo")).not.toBeNull();
  });

  test("an unhealthy route is skipped while its siblings serve (skip, not failover-after-attempt)", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
      { now: clock.now, failureThreshold: 1, cooldownMs: 100 },
    );
    const first = balancer.select("dual") as RouteSelection;
    expect(first.upstream.id).toBe("alpha");
    balancer.report(first, false); // alpha opens immediately
    const second = balancer.select("dual") as RouteSelection;
    expect(second.upstream.id).toBe("bravo"); // alpha skipped without an attempt
    balancer.report(second, false); // bravo opens too — everything down
    expect(balancer.select("dual")).toBeNull();
  });

  test("cooldown expiry yields exactly one half-open probe: success closes, failure re-opens", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer(
      [modelEntry("solo", [{ upstream: "alpha", model: "m1" }])],
      registry,
      { now: clock.now, failureThreshold: 1, cooldownMs: 100 },
    );

    // open the route
    balancer.report(balancer.select("solo") as RouteSelection, false);
    expect(balancer.select("solo")).toBeNull();

    clock.advance(100); // cooldown expired
    const probe = balancer.select("solo") as RouteSelection;
    expect(probe).not.toBeNull();
    // the single probe occupies the route: no concurrent attempt
    expect(balancer.select("solo")).toBeNull();
    balancer.report(probe, true); // probe succeeded — route closed
    expect(balancer.select("solo")).not.toBeNull();
  });

  test("a failed half-open probe re-opens the route for a fresh cooldown", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer(
      [modelEntry("solo", [{ upstream: "alpha", model: "m1" }])],
      registry,
      { now: clock.now, failureThreshold: 1, cooldownMs: 100 },
    );
    balancer.report(balancer.select("solo") as RouteSelection, false);
    clock.advance(100);
    const probe = balancer.select("solo") as RouteSelection;
    expect(probe).not.toBeNull();
    balancer.report(probe, false); // probe failed — re-open

    clock.advance(50); // inside the fresh cooldown
    expect(balancer.select("solo")).toBeNull();
    clock.advance(60); // fresh cooldown expired
    expect(balancer.select("solo")).not.toBeNull(); // next probe
  });

  test("a success resets the consecutive-failure count", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer(
      [modelEntry("solo", [{ upstream: "alpha", model: "m1" }])],
      registry,
      { now: clock.now, failureThreshold: 2, cooldownMs: 100 },
    );
    const first = balancer.select("solo") as RouteSelection;
    balancer.report(first, false);
    balancer.report(first, true); // resets the count to 0
    const second = balancer.select("solo") as RouteSelection;
    balancer.report(second, false); // failures back to 1 — below the threshold
    expect(balancer.select("solo")).not.toBeNull(); // still eligible
  });

  test("a client-caused 4xx counts as success for the route's health", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer(
      [modelEntry("solo", [{ upstream: "alpha", model: "m1" }])],
      registry,
      { now: clock.now, failureThreshold: 1, cooldownMs: 100 },
    );
    const selection = balancer.select("solo") as RouteSelection;
    balancer.report(selection, true);
    expect(balancer.select("solo")).not.toBeNull();
  });

  test("defaults: the exported constants are the unpinned thresholds", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha");
    const balancer = createRouteBalancer([modelEntry("solo", [{ upstream: "alpha", model: "m1" }])], registry, {
      now: clock.now,
    });
    for (let i = 0; i < ROUTE_FAILURE_THRESHOLD; i++) {
      balancer.report(balancer.select("solo") as RouteSelection, false);
    }
    expect(balancer.select("solo")).toBeNull(); // open
    clock.advance(ROUTE_COOLDOWN_MS - 1);
    expect(balancer.select("solo")).toBeNull(); // still cooling down
    clock.advance(1);
    expect(balancer.select("solo")).not.toBeNull(); // half-open probe
  });
});

describe("createRouteBalancer — session affinity (ADR-009)", () => {
  test("a keyed request sticks to its bound route across requests; another key and keyless requests follow the schedule", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    const first = balancer.select("dual", undefined, "k1") as RouteSelection;
    expect(first.upstream.id).toBe("alpha"); // no binding yet: the schedule decides
    balancer.report(first, true, "k1"); // bound k1 → alpha
    const second = balancer.select("dual", undefined, "k2") as RouteSelection;
    expect(second.upstream.id).toBe("bravo"); // k2 is unbound: pure rotation
    balancer.report(second, true, "k2"); // bound k2 → bravo

    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("alpha");
    expect((balancer.select("dual", undefined, "k2") as RouteSelection).upstream.id).toBe("bravo");
    expect((balancer.select("dual") as RouteSelection).upstream.id).toBe("alpha"); // keyless keeps rotating
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("alpha"); // still stuck
  });

  test("a pre-first-byte failure on the bound route releases the binding — the key migrates with failover", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    balancer.report(balancer.select("dual", undefined, "k1") as RouteSelection, true, "k1"); // k1 → alpha
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("alpha");

    // the bound route fails before its first byte: the binding is released …
    balancer.report(balancer.select("dual", undefined, "k1") as RouteSelection, false, "k1");
    // … and the failover attempt (alpha already tried in this request) lands on bravo,
    // whose success re-binds the key there.
    const moved = balancer.select("dual", new Set(["dual|alpha|m-alpha"]), "k1") as RouteSelection;
    expect(moved.upstream.id).toBe("bravo");
    balancer.report(moved, true, "k1");
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("bravo");
  });

  test("a bound route made ineligible by health is skipped for the request; the binding survives until a success re-binds", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
      { now: clock.now, failureThreshold: 1, cooldownMs: 100 },
    );
    balancer.report(balancer.select("dual", undefined, "k1") as RouteSelection, true, "k1"); // k1 → alpha
    balancer.report(balancer.select("dual") as RouteSelection, true); // keyless rotation keeps everything healthy
    const alphaPick = balancer.select("dual") as RouteSelection; // keyless rotation reaches alpha
    expect(alphaPick.upstream.id).toBe("alpha");
    balancer.report(alphaPick, false, "kx"); // alpha opens via an unbound key — k1's binding is untouched

    // alpha is cooling down: the keyed request falls through to the schedule…
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("bravo");
    // … no success reported, so the binding to alpha survives…
    clock.advance(100); // alpha's cooldown expires
    // … and the affinity pick returns to alpha — as the single half-open probe.
    const probe = balancer.select("dual", undefined, "k1") as RouteSelection;
    expect(probe.upstream.id).toBe("alpha");
    // the probe occupies the route: a concurrent keyed request takes the sibling
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("bravo");
    balancer.report(probe, true, "k1"); // probe succeeded — closed, re-bound
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("alpha");
  });

  test("without a key, selection is the pure schedule choice even while other keys are bound", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    balancer.report(balancer.select("dual", undefined, "k1") as RouteSelection, true, "k1");
    expect((balancer.select("dual") as RouteSelection).upstream.id).toBe("bravo");
    expect((balancer.select("dual") as RouteSelection).upstream.id).toBe("alpha");
    expect((balancer.select("dual") as RouteSelection).upstream.id).toBe("bravo");
  });

  test("keys are scoped per alias — the same key binds independently in each", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("one", [{ upstream: "alpha", model: "m-alpha" }]), modelEntry("two", [{ upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    balancer.report(balancer.select("one", undefined, "k") as RouteSelection, true, "k"); // (one, k) → alpha
    expect((balancer.select("two", undefined, "k") as RouteSelection).upstream.id).toBe("bravo"); // two: own schedule
    expect((balancer.select("one", undefined, "k") as RouteSelection).upstream.id).toBe("alpha");
  });

  test("an empty key is no key: it neither reads nor writes a binding", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    balancer.report(balancer.select("dual", undefined, "") as RouteSelection, true, "");
    expect((balancer.select("dual", undefined, "") as RouteSelection).upstream.id).toBe("bravo"); // rotated, not stuck
  });

  test("affinityMaxEntries 0 disables binding entirely", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
      { affinityMaxEntries: 0 },
    );
    balancer.report(balancer.select("dual", undefined, "k1") as RouteSelection, true, "k1");
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("bravo"); // pure rotation
  });

  test("the map is LRU-bounded: inserting past affinityMaxEntries evicts the least-recently-used key", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
      { affinityMaxEntries: 2 },
    );
    balancer.report(balancer.select("dual", undefined, "k1") as RouteSelection, true, "k1"); // [k1]
    balancer.report(balancer.select("dual", undefined, "k2") as RouteSelection, true, "k2"); // [k1, k2]
    balancer.report(balancer.select("dual", undefined, "k3") as RouteSelection, true, "k3"); // [k2, k3] — k1 evicted
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("bravo"); // unbound: schedule
    expect((balancer.select("dual", undefined, "k3") as RouteSelection).upstream.id).toBe("alpha"); // retained
    expect((balancer.select("dual", undefined, "k2") as RouteSelection).upstream.id).toBe("bravo"); // retained
  });

  test("a served hit refreshes recency — the touched key survives while an untouched one is evicted", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
      { affinityMaxEntries: 2 },
    );
    balancer.report(balancer.select("dual", undefined, "k1") as RouteSelection, true, "k1"); // [k1]
    balancer.report(balancer.select("dual", undefined, "k2") as RouteSelection, true, "k2"); // [k1, k2]
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("alpha"); // hit: [k2, k1]
    balancer.report(balancer.select("dual", undefined, "k3") as RouteSelection, true, "k3"); // evicts k2 → [k1, k3]
    expect((balancer.select("dual", undefined, "k2") as RouteSelection).upstream.id).toBe("alpha"); // evicted: schedule
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("alpha"); // survived
    expect((balancer.select("dual", undefined, "k3") as RouteSelection).upstream.id).toBe("bravo"); // survived (bound to bravo)
  });

  test("defaults: the exported constant is the unpinned bound", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    for (let i = 0; i <= AFFINITY_MAX_ENTRIES; i++) {
      balancer.report(balancer.select("dual", undefined, `k${i}`) as RouteSelection, true, `k${i}`);
    }
    // the very first key was evicted by the (N+1)-th insert…
    expect((balancer.select("dual", undefined, "k0") as RouteSelection).upstream.id).toBe("bravo");
    // … while the newest key is still stuck.
    expect((balancer.select("dual", undefined, `k${AFFINITY_MAX_ENTRIES}`) as RouteSelection).upstream.id).toBe("alpha");
  });
});

describe("createRouteBalancer — affinity prefixes (derived-key fallback)", () => {
  test("a prefix hit is an affinity win: the continuation turn follows the session route under round-robin and pre-binds the canonical key", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    // Seed the prefix composite: an earlier turn bound the derived key to alpha.
    const seeded = balancer.select("dual", undefined, "conv1") as RouteSelection;
    expect(seeded.upstream.id).toBe("alpha");
    balancer.report(seeded, true, "conv1");

    // The next turn carries a fresh session key plus the derived prefix:
    // round-robin would take bravo, the prefix hit pins alpha…
    const hit = balancer.select("dual", undefined, "sess1", ["conv1"]) as RouteSelection;
    expect(hit.upstream.id).toBe("alpha");
    // … and the hit pre-binds the canonical key even before report().
    expect((balancer.select("dual", undefined, "sess1") as RouteSelection).upstream.id).toBe("alpha");
  });

  test("migration: pre-first-byte failure of the prefix-served route moves the session; the success re-binds canonical and consumes the prefixes", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    // Seed the derived prefix p1 → alpha, then serve a turn through it: the
    // canonical sess1 is pre-bound to alpha.
    balancer.report(balancer.select("dual", undefined, "p1") as RouteSelection, true, "p1");
    const failed = balancer.select("dual", undefined, "sess1", ["p1"]) as RouteSelection;
    expect(failed.upstream.id).toBe("alpha");

    // Pre-first-byte failure: the same release branch frees the pre-bound
    // canonical binding; the prefix composite survives the failure.
    balancer.report(failed, false, "sess1", ["p1"]);
    // The failover attempt (alpha already tried in this request) skips the
    // now-untried-eligible-only prefix composite and lands on bravo.
    const moved = balancer.select("dual", new Set([failed.routeId]), "sess1", ["p1"]) as RouteSelection;
    expect(moved.upstream.id).toBe("bravo");
    // The success re-binds the canonical key and consumes the alias's prefixes.
    balancer.report(moved, true, "sess1", ["p1"]);
    // The next turn goes to the new upstream.
    expect((balancer.select("dual", undefined, "sess1") as RouteSelection).upstream.id).toBe("bravo");
  });

  test("a failed turn keeps the prefixes: the bare retry re-derives the session route instead of rotating", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    balancer.report(balancer.select("dual", undefined, "p1") as RouteSelection, true, "p1"); // p1 → alpha
    const failedTurn = balancer.select("dual", undefined, "sess1", ["p1"]) as RouteSelection;
    expect(failedTurn.upstream.id).toBe("alpha");
    balancer.report(failedTurn, false, "sess1", ["p1"]); // the canonical pre-bind is released, p1 stays

    // Fresh request (the client retried the turn): the prefix still names
    // the session's route — one failure is below the threshold, so alpha
    // serves again rather than the rotation picking bravo.
    expect((balancer.select("dual", undefined, "sess1", ["p1"]) as RouteSelection).upstream.id).toBe("alpha");
  });

  test("a success consumes the prefixes: they stop steering new sessions while the canonical stays bound", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    balancer.report(balancer.select("dual", undefined, "p1") as RouteSelection, true, "p1"); // p1 → alpha; rotation at bravo
    const turn = balancer.select("dual", undefined, "sess1", ["p1"]) as RouteSelection;
    expect(turn.upstream.id).toBe("alpha"); // prefix hit (the schedule would take bravo)
    balancer.report(turn, true, "sess1", ["p1"]); // sess1 → alpha, p1 consumed

    expect((balancer.select("dual", undefined, "sess1") as RouteSelection).upstream.id).toBe("alpha"); // canonical retained
    // Another key with the same prefix now follows the schedule (bravo) —
    // proof that the consumed prefix no longer steers anyone.
    expect((balancer.select("dual", undefined, "sess2", ["p1"]) as RouteSelection).upstream.id).toBe("bravo");
  });

  test("prefix composites are scoped per alias — one alias's prefix never steers another", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("one", [{ upstream: "alpha", model: "m-alpha" }]), modelEntry("two", [{ upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    balancer.report(balancer.select("one", undefined, "p") as RouteSelection, true, "p"); // (one, p) → alpha
    expect((balancer.select("two", undefined, "sess", ["p"]) as RouteSelection).upstream.id).toBe("bravo"); // no cross-alias hit
    expect((balancer.select("one", undefined, "sess", ["p"]) as RouteSelection).upstream.id).toBe("alpha"); // within its alias it steers
  });

  test("prefixes are inert without a usable canonical key or with empty prefix strings", async () => {
    const registry = await registryWith("alpha", "bravo", "charlie");
    const balancer = createRouteBalancer(
      [
        modelEntry("tri", [
          { upstream: "alpha", model: "m-alpha" },
          { upstream: "bravo", model: "m-bravo" },
          { upstream: "charlie", model: "m-charlie" },
        ]),
      ],
      registry,
    );
    balancer.report(balancer.select("tri", undefined, "p1") as RouteSelection, true, "p1"); // p1 → alpha; rotation at bravo
    // No key → the pure schedule; the prefix is ignored.
    expect((balancer.select("tri", undefined, undefined, ["p1"]) as RouteSelection).upstream.id).toBe("bravo");
    // An empty key is no key — same.
    expect((balancer.select("tri", undefined, "", ["p1"]) as RouteSelection).upstream.id).toBe("charlie");
    // An empty prefix string is not probed — the schedule serves.
    expect((balancer.select("tri", undefined, "sess", [""]) as RouteSelection).upstream.id).toBe("alpha");
  });

  test("an ineligible prefix hit falls through; after the cooldown the prefix returns as the half-open probe", async () => {
    const clock = fakeClock();
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
      { now: clock.now, failureThreshold: 1, cooldownMs: 100 },
    );
    balancer.report(balancer.select("dual", undefined, "p1") as RouteSelection, true, "p1"); // p1 → alpha
    balancer.report(balancer.select("dual") as RouteSelection, true); // keyless bravo keeps the schedule moving
    balancer.report(balancer.select("dual") as RouteSelection, false); // keyless alpha opens (threshold 1)

    // The prefix names an open route: ineligible → the schedule serves bravo.
    const bravo = balancer.select("dual", undefined, "sess", ["p1"]) as RouteSelection;
    expect(bravo.upstream.id).toBe("bravo");
    balancer.report(bravo, true, "other"); // another key's success — sess untouched, p1 intact

    clock.advance(100); // alpha's cooldown expires
    // The prefix hit returns — as the single half-open probe.
    const probe = balancer.select("dual", undefined, "sess", ["p1"]) as RouteSelection;
    expect(probe.upstream.id).toBe("alpha");
    // The in-flight probe occupies alpha: the next keyed request takes bravo.
    expect((balancer.select("dual", undefined, "sess", ["p1"]) as RouteSelection).upstream.id).toBe("bravo");
    balancer.report(probe, true, "sess", ["p1"]); // probe succeeded — closed, re-bound, prefixes consumed
    expect((balancer.select("dual", undefined, "sess") as RouteSelection).upstream.id).toBe("alpha");
  });

  test("affinityMaxEntries 0 disables prefix probing along with canonical binding", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
      { affinityMaxEntries: 0 },
    );
    balancer.report(balancer.select("dual", undefined, "p1") as RouteSelection, true, "p1");
    expect((balancer.select("dual", undefined, "sess", ["p1"]) as RouteSelection).upstream.id).toBe("bravo"); // schedule
  });

  test("an explicit key with an empty prefixes list behaves exactly as the legacy keyed path", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [modelEntry("dual", [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
      registry,
    );
    balancer.report(balancer.select("dual", undefined, "k1") as RouteSelection, true, "k1"); // k1 → alpha
    expect((balancer.select("dual", undefined, "k1", []) as RouteSelection).upstream.id).toBe("alpha");
    expect((balancer.select("dual", undefined, "k1") as RouteSelection).upstream.id).toBe("alpha");
  });
});

describe("createRouteBalancer — priority strategy", () => {
  test("every fresh selection lands on the top tier; equal priorities keep config order", async () => {
    const registry = await registryWith("alpha", "bravo", "charlie");
    const balancer = createRouteBalancer(
      [
        modelEntry(
          "tiered",
          [
            { upstream: "bravo", model: "m-bravo", priority: 1 },
            { upstream: "charlie", model: "m-charlie", priority: 5 },
            { upstream: "alpha", model: "m-alpha", priority: 5 },
          ],
          "priority",
        ),
      ],
      registry,
    );
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) seen.push(balancer.select("tiered")?.upstreamModel ?? "null");
    // no rotation: charlie and alpha share the top tier, config order wins
    expect(seen).toEqual(["m-charlie", "m-charlie", "m-charlie"]);
    // routesOf answers the config-order list, not the priority-sorted schedule
    expect(balancer.routesOf("tiered")?.map((route) => route.upstream)).toEqual(["bravo", "charlie", "alpha"]);
  });

  test("a pre-first-byte failure descends the tiers within one request", async () => {
    const registry = await registryWith("alpha", "bravo", "charlie");
    const clock = fakeClock();
    const balancer = createRouteBalancer(
      [
        modelEntry(
          "tiered",
          [
            { upstream: "alpha", model: "m-alpha", priority: 3 },
            { upstream: "bravo", model: "m-bravo", priority: 2 },
            { upstream: "charlie", model: "m-charlie", priority: 1 },
          ],
          "priority",
        ),
      ],
      registry,
      { now: clock.now },
    );
    const tried = new Set<string>();
    const first = balancer.select("tiered", tried) as RouteSelection;
    expect(first.upstreamModel).toBe("m-alpha");
    tried.add(first.routeId);
    balancer.report(first, false);
    const second = balancer.select("tiered", tried) as RouteSelection;
    expect(second.upstreamModel).toBe("m-bravo");
    tried.add(second.routeId);
    balancer.report(second, false);
    const third = balancer.select("tiered", tried) as RouteSelection;
    expect(third.upstreamModel).toBe("m-charlie");
  });

  test("a recovered top tier takes the traffic back (no rotation)", async () => {
    const registry = await registryWith("alpha", "bravo");
    const clock = fakeClock();
    const balancer = createRouteBalancer(
      [
        modelEntry(
          "tiered",
          [
            { upstream: "alpha", model: "m-alpha", priority: 2 },
            { upstream: "bravo", model: "m-bravo", priority: 1 },
          ],
          "priority",
        ),
      ],
      registry,
      { now: clock.now, failureThreshold: 1, cooldownMs: 1_000 },
    );
    // alpha fails once — opens for the cooldown, bravo serves
    const first = balancer.select("tiered") as RouteSelection;
    expect(first.how).toBe("priority"); // the tier scan carries its own verdict label, not "rotation"
    balancer.report(first, false);
    expect((balancer.select("tiered") as RouteSelection).upstreamModel).toBe("m-bravo");
    expect((balancer.select("tiered") as RouteSelection).upstreamModel).toBe("m-bravo");
    // after the cooldown alpha returns as the half-open probe and recovers
    clock.advance(1_001);
    const probe = balancer.select("tiered") as RouteSelection;
    expect(probe.upstreamModel).toBe("m-alpha");
    expect(probe.how).toBe("probe");
    balancer.report(probe, true);
    expect((balancer.select("tiered") as RouteSelection).upstreamModel).toBe("m-alpha");
  });

  test("session affinity still wins over the priority tiers (ADR-009)", async () => {
    const registry = await registryWith("alpha", "bravo");
    const balancer = createRouteBalancer(
      [
        modelEntry(
          "tiered",
          [
            { upstream: "alpha", model: "m-alpha", priority: 2 },
            { upstream: "bravo", model: "m-bravo", priority: 1 },
          ],
          "priority",
        ),
      ],
      registry,
    );
    // the session lands on bravo through a within-request failover
    const first = balancer.select("tiered", undefined, "sess") as RouteSelection;
    balancer.report(first, false, "sess");
    const second = balancer.select("tiered", new Set([first.routeId]), "sess") as RouteSelection;
    expect(second.upstreamModel).toBe("m-bravo");
    balancer.report(second, true, "sess"); // binds sess → bravo
    // the live binding beats the eligible higher tier
    const bound = balancer.select("tiered", undefined, "sess") as RouteSelection;
    expect(bound.upstreamModel).toBe("m-bravo");
    expect(bound.how).toBe("affinity");
  });
});

describe("createRouteBalancer — per-route error cooldown (errorCooldownSeconds)", () => {
  test("a configured cooldown closes the route on the FIRST failure, quota 429 included", async () => {
    const registry = await registryWith("alpha", "bravo");
    const clock = fakeClock();
    const balancer = createRouteBalancer(
      [
        modelEntry("dual", [
          { upstream: "alpha", model: "m-alpha", errorCooldownSeconds: 60 },
          { upstream: "bravo", model: "m-bravo" },
        ]),
      ],
      registry,
      { now: clock.now },
    );
    const first = balancer.select("dual") as RouteSelection;
    expect(first.upstream.id).toBe("alpha");
    // a quota refusal never poisons the threshold health — the configured
    // mark closes the route all the same
    balancer.report(first, false, undefined, undefined, { status: 429, poisoning: false });
    const snapshot = balancer.healthSnapshot("dual").find((row) => row.upstreamId === "alpha");
    expect(snapshot?.cooldownMsLeft).toBe(60_000);
    // fresh requests skip alpha while it is marked
    expect((balancer.select("dual") as RouteSelection).upstream.id).toBe("bravo");
    clock.advance(1_000);
    expect((balancer.select("dual") as RouteSelection).upstream.id).toBe("bravo");
    // after the interval alpha returns as the single half-open probe
    clock.advance(60_000);
    const probe = balancer.select("dual") as RouteSelection;
    expect(probe.upstream.id).toBe("alpha");
    expect(probe.how).toBe("probe");
  });

  test("the default (0) keeps the threshold health untouched — 429 never opens a route", async () => {
    const registry = await registryWith("alpha");
    const clock = fakeClock();
    const balancer = createRouteBalancer(
      [modelEntry("solo", [{ upstream: "alpha", model: "m-alpha" }])],
      registry,
      { now: clock.now, failureThreshold: 3, cooldownMs: 30_000 },
    );
    for (let i = 0; i < 5; i++) {
      const selection = balancer.select("solo") as RouteSelection;
      balancer.report(selection, false, undefined, undefined, { status: 429, poisoning: false });
    }
    // quota refusals opened nothing: the route keeps serving
    expect(balancer.healthSnapshot("solo")[0]?.cooldownMsLeft).toBe(0);
    // the poisoning class still opens the route at the threshold
    for (let i = 0; i < 3; i++) {
      const selection = balancer.select("solo") as RouteSelection;
      balancer.report(selection, false, undefined, undefined, { status: 500, poisoning: true });
    }
    expect(balancer.healthSnapshot("solo")[0]?.cooldownMsLeft).toBe(30_000);
  });

  test("a probe failure re-marks the route for the full configured interval", async () => {
    const registry = await registryWith("alpha");
    const clock = fakeClock();
    const balancer = createRouteBalancer(
      [modelEntry("solo", [{ upstream: "alpha", model: "m-alpha", errorCooldownSeconds: 60 }])],
      registry,
      { now: clock.now },
    );
    // first failure (a thrown forward reports without a reason) marks for 60s
    const first = balancer.select("solo") as RouteSelection;
    balancer.report(first, false);
    expect(balancer.healthSnapshot("solo")[0]?.cooldownMsLeft).toBe(60_000);
    clock.advance(60_000);
    const probe = balancer.select("solo") as RouteSelection;
    expect(probe.how).toBe("probe");
    // the probe fails — the route closes again for the full interval
    balancer.report(probe, false);
    expect(balancer.healthSnapshot("solo")[0]?.cooldownMsLeft).toBe(60_000);
    expect(balancer.select("solo")).toBeNull();
    clock.advance(60_000);
    const recovered = balancer.select("solo") as RouteSelection;
    expect(recovered.how).toBe("probe");
    balancer.report(recovered, true);
    expect(balancer.healthSnapshot("solo")[0]?.cooldownMsLeft).toBe(0);
  });
});
