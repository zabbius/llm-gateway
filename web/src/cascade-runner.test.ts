import { describe, expect, test } from "bun:test";
import { planCascade, type CascadePlan, type CascadeSnapshot } from "./cascade.ts";
import {
  cascadeFailureMessage,
  combineFailureMessages,
  confirmCascadePlan,
  runCascade,
  runCascadeThenRefresh,
  type CascadeExecutor,
} from "./cascade-runner.ts";
import type { ManagedClient, ManagedModelAlias, ManagedUpstream } from "./api.ts";

function upstream(id: string): ManagedUpstream {
  return {
    id,
    type: "openai-compatible",
    baseUrl: "https://example.invalid/v1",
    apiKey: "[Configured]",
    tlsFingerprint: null,
    proxy: null,
  };
}

function model(alias: string, routes: string[]): ManagedModelAlias {
  return {
    alias,
    routes: routes.map((id) => ({
      upstream: id,
      model: `provider-${alias}`,
      weight: null,
      priority: null,
      errorCooldownSeconds: null,
    })),
    balance: { strategy: "round-robin" },
    limits: null,
    retry: null,
    meta: { contextWindow: null, outputLimit: null, capabilities: null },
  };
}

function client(name: string, models: string[]): ManagedClient {
  return { name, apiKey: "[Configured]", models };
}

function snapshot(
  upstreams: ManagedUpstream[],
  models: ManagedModelAlias[],
  clients: ManagedClient[] = [],
): CascadeSnapshot {
  return { upstreams, models, clients };
}

interface Call {
  readonly method: string;
  readonly key: string;
}

function recorder(failAt?: number): { executor: CascadeExecutor; calls: Call[] } {
  const calls: Call[] = [];
  const tick = (method: string, key: string): Promise<unknown> => {
    calls.push({ method, key });
    if (failAt !== undefined && calls.length - 1 === failAt) {
      return Promise.reject(new Error("409 resource_in_use"));
    }
    return Promise.resolve({});
  };
  const executor: CascadeExecutor = {
    updateClient: (name) => tick("updateClient", name),
    updateModel: (alias) => tick("updateModel", alias),
    deleteModel: (alias) => tick("deleteModel", alias),
    deleteUpstream: (id) => tick("deleteUpstream", id),
  };
  return { executor, calls };
}

function clientThenModelPlan(): CascadePlan {
  return planCascade(
    { kind: "model", alias: "m" },
    snapshot(
      [upstream("up-a")],
      [model("m", ["up-a"]), model("n", ["up-a"])],
      [client("c1", ["m", "n"])],
    ),
  );
}

describe("runCascade", () => {
  test("a blocked plan sends nothing and reports its blockers", async () => {
    const plan = planCascade(
      { kind: "model", alias: "m" },
      snapshot([upstream("up-a")], [model("m", ["up-a"])]),
    );
    expect(plan.blocked.length).toBeGreaterThan(0);
    const { executor, calls } = recorder();
    const result = await runCascade(plan, executor);
    expect(calls).toEqual([]);
    expect(result.applied).toEqual([]);
    expect(result.failure?.step).toBeUndefined();
    expect(result.failure?.message).toContain(plan.blocked[0]);
    expect(result.failure?.message).toContain("nothing was applied");
  });

  test("a blocked plan reports every blocker, '; '-joined", async () => {
    // The alias is the models block's last entry AND client "c1"'s last —
    // two independent blockers.
    const plan = planCascade(
      { kind: "model", alias: "m" },
      snapshot([upstream("up-a")], [model("m", ["up-a"])], [client("c1", ["m"])]),
    );
    expect(plan.blocked.length).toBeGreaterThan(1);
    const { executor, calls } = recorder();
    const result = await runCascade(plan, executor);
    expect(calls).toEqual([]);
    expect(result.applied).toEqual([]);
    expect(result.failure?.message).toBe(
      `Delete is blocked, nothing was applied: ${plan.blocked.join("; ")}`,
    );
  });

  test("an upstream cascade that would empty the models block sends nothing", async () => {
    const plan = planCascade(
      { kind: "upstream", id: "up-a" },
      snapshot(
        [upstream("up-a"), upstream("up-b")],
        [model("only-a", ["up-a"])],
      ),
    );
    expect(plan.blocked.some((line) => line.includes("models block"))).toBe(true);
    const { executor, calls } = recorder();
    const result = await runCascade(plan, executor);
    expect(calls).toEqual([]);
    expect(result.applied).toEqual([]);
    expect(result.failure?.step).toBeUndefined();
    expect(result.failure?.message).toContain("models block");
  });

  test("a clean plan runs every step in order and reports them applied", async () => {
    const plan = clientThenModelPlan();
    const { executor, calls } = recorder();
    const result = await runCascade(plan, executor);
    expect(calls).toEqual([
      { method: "updateClient", key: "c1" },
      { method: "deleteModel", key: "m" },
    ]);
    expect(result.applied).toEqual(plan.steps);
    expect(result.failure).toBeUndefined();
  });

  test("a failing step stops the walk and reports the applied prefix", async () => {
    const plan = clientThenModelPlan();
    const { executor, calls } = recorder(1);
    const result = await runCascade(plan, executor);
    expect(calls).toHaveLength(2);
    expect(result.applied).toEqual([plan.steps[0]]);
    expect(result.failure?.step).toEqual(plan.steps[1]);
    expect(result.failure?.message).toBe("409 resource_in_use");
  });
});

describe("confirmCascadePlan", () => {
  /** A previewed model cascade — alias "m" trimmed from client "c1", then
   * deleted — with the snapshot it was computed over. */
  function previewed(): { snapshot: CascadeSnapshot; plan: CascadePlan } {
    const snap = snapshot(
      [upstream("up-a")],
      [model("m", ["up-a"]), model("n", ["up-a"])],
      [client("c1", ["m", "n"])],
    );
    return { snapshot: snap, plan: planCascade({ kind: "model", alias: "m" }, snap) };
  }

  test("an unchanged snapshot runs the previewed plan and re-reads", async () => {
    const { snapshot, plan } = previewed();
    const { executor, calls } = recorder();
    let refreshed = false;
    const refresh = async (): Promise<string | null> => {
      refreshed = true;
      return null;
    };
    // The confirm's re-read parses fresh JSON — a value-equal copy, not the
    // object the preview held.
    const read = async (): Promise<CascadeSnapshot> => JSON.parse(JSON.stringify(snapshot));
    expect(await confirmCascadePlan({ snapshot, plan }, read, refresh, executor)).toBeNull();
    expect(calls).toEqual([
      { method: "updateClient", key: "c1" },
      { method: "deleteModel", key: "m" },
    ]);
    expect(refreshed).toBe(true);
  });

  test("a diverging snapshot refuses before the first call and before the re-read", async () => {
    const { snapshot: shown, plan } = previewed();
    const { executor, calls } = recorder();
    let refreshed = false;
    const refresh = async (): Promise<string | null> => {
      refreshed = true;
      return null;
    };
    // A concurrent edit since the preview: alias "o" appeared.
    const read = async (): Promise<CascadeSnapshot> =>
      snapshot(
        [upstream("up-a")],
        [model("m", ["up-a"]), model("n", ["up-a"]), model("o", ["up-a"])],
        [client("c1", ["m", "n"])],
      );
    const message = await confirmCascadePlan({ snapshot: shown, plan }, read, refresh, executor);
    expect(message).toContain("stale");
    expect(message).toContain("nothing was applied");
    expect(calls).toEqual([]);
    expect(refreshed).toBe(false);
  });
});

describe("cascadeFailureMessage", () => {
  test("null when nothing failed", async () => {
    const plan = clientThenModelPlan();
    const result = await runCascade(plan, recorder().executor);
    expect(cascadeFailureMessage(plan, result)).toBeNull();
  });

  test("the bare message when no step applied", async () => {
    const plan = clientThenModelPlan();
    const result = await runCascade(plan, recorder(0).executor);
    expect(cascadeFailureMessage(plan, result)).toBe("409 resource_in_use");
  });

  test("reports how many steps applied before the failure", async () => {
    const plan = clientThenModelPlan();
    const result = await runCascade(plan, recorder(1).executor);
    expect(cascadeFailureMessage(plan, result)).toBe(
      "Applied 1 of 2 steps, then failed: 409 resource_in_use",
    );
  });

  test("a blocked plan surfaces its blocker as the bare message", async () => {
    const plan = planCascade(
      { kind: "model", alias: "m" },
      snapshot([upstream("up-a")], [model("m", ["up-a"])]),
    );
    const result = await runCascade(plan, recorder().executor);
    expect(result.failure).toBeDefined();
    expect(cascadeFailureMessage(plan, result)).toBe(result.failure?.message ?? null);
  });
});

describe("combineFailureMessages", () => {
  test("null when neither the re-read nor the cascade failed", () => {
    expect(combineFailureMessages(null, null)).toBeNull();
  });

  test("the refresh failure alone when the cascade succeeded", () => {
    expect(combineFailureMessages("GET /api/models failed", null)).toBe("GET /api/models failed");
  });

  test("the cascade message alone when the re-read succeeded", () => {
    expect(combineFailureMessages(null, "Applied 1 of 3 steps, then failed: 4xx")).toBe(
      "Applied 1 of 3 steps, then failed: 4xx",
    );
  });

  test("both facts survive when both failed", () => {
    const combined = combineFailureMessages(
      "GET /api/models failed",
      "Applied 1 of 3 steps, then failed: 4xx",
    );
    expect(combined).toContain("GET /api/models failed");
    expect(combined).toContain("Applied 1 of 3 steps, then failed: 4xx");
  });
});

describe("runCascadeThenRefresh", () => {
  test("a clean run re-reads the section only after the whole cascade and reports null", async () => {
    const plan = clientThenModelPlan();
    const { executor, calls } = recorder();
    let refreshSawCalls = -1;
    const refresh = async (): Promise<string | null> => {
      refreshSawCalls = calls.length;
      return null;
    };
    expect(await runCascadeThenRefresh(plan, refresh, executor)).toBeNull();
    expect(refreshSawCalls).toBe(plan.steps.length);
  });

  test("a failed cascade reaches the alert; the re-read does not erase it", async () => {
    const plan = clientThenModelPlan();
    const refresh = async (): Promise<string | null> => null;
    expect(await runCascadeThenRefresh(plan, refresh, recorder(1).executor)).toBe(
      "Applied 1 of 2 steps, then failed: 409 resource_in_use",
    );
  });

  test("a failed re-read survives a clean cascade", async () => {
    const plan = clientThenModelPlan();
    const refresh = async (): Promise<string | null> => "GET /api/models failed";
    expect(await runCascadeThenRefresh(plan, refresh, recorder().executor)).toBe(
      "GET /api/models failed",
    );
  });

  test("both failures survive on one line", async () => {
    const plan = clientThenModelPlan();
    const refresh = async (): Promise<string | null> => "GET /api/models failed";
    const message = await runCascadeThenRefresh(plan, refresh, recorder(1).executor);
    expect(message).toContain("GET /api/models failed");
    expect(message).toContain("Applied 1 of 2 steps, then failed: 409 resource_in_use");
    expect(message).toContain("not re-read");
  });

  test("a blocked plan still reports its blocker and still re-reads", async () => {
    const plan = planCascade(
      { kind: "model", alias: "m" },
      snapshot([upstream("up-a")], [model("m", ["up-a"])]),
    );
    const { executor, calls } = recorder();
    let refreshed = false;
    const refresh = async (): Promise<string | null> => {
      refreshed = true;
      return null;
    };
    expect(await runCascadeThenRefresh(plan, refresh, executor)).toContain("nothing was applied");
    expect(calls).toEqual([]);
    expect(refreshed).toBe(true);
  });

  test("a throwing re-read propagates after the cascade ran", async () => {
    const plan = clientThenModelPlan();
    const { executor, calls } = recorder();
    const refresh = async (): Promise<string | null> => {
      throw new Error("boom");
    };
    await expect(runCascadeThenRefresh(plan, refresh, executor)).rejects.toThrow("boom");
    expect(calls).toHaveLength(2);
  });
});
