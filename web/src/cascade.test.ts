import { describe, expect, test } from "bun:test";
import { planCascade, type CascadeSnapshot } from "./cascade.ts";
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

function model(alias: string, routes: Array<{ upstream: string; weight?: number }>): ManagedModelAlias {
  return {
    alias,
    routes: routes.map((route) => ({
      upstream: route.upstream,
      model: `provider-${alias}`,
      weight: route.weight ?? null,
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
  return {
    name,
    apiKey: "[Configured]",
    models,
  };
}

function snapshot(
  upstreams: ManagedUpstream[],
  models: ManagedModelAlias[],
  clients: ManagedClient[] = [],
): CascadeSnapshot {
  return { upstreams, models, clients };
}

describe("planCascade — upstream", () => {
  test("an unreferenced upstream yields one delete step, no blockers", () => {
    const plan = planCascade(
      { kind: "upstream", id: "up-a" },
      snapshot([upstream("up-a"), upstream("up-b")], [model("m", [{ upstream: "up-b" }])]),
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.kind).toBe("delete-upstream");
    expect(plan.summary).toHaveLength(1);
  });

  test("a shared model drops the route and keeps the model, then deletes the upstream", () => {
    const plan = planCascade(
      { kind: "upstream", id: "up-a" },
      snapshot(
        [upstream("up-a"), upstream("up-b")],
        [model("m", [{ upstream: "up-a" }, { upstream: "up-b" }])],
      ),
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.steps.map((step) => step.kind)).toEqual(["update-model", "delete-upstream"]);
    const update = plan.steps[0];
    expect(update?.kind === "update-model" && update.alias).toBe("m");
    expect(update?.kind === "update-model" && update.body.routes).toHaveLength(1);
    expect(update?.kind === "update-model" && update.body.routes[0]?.upstream).toBe("up-b");
  });

  test("a model left with no route is deleted whole (empty-model rule)", () => {
    const plan = planCascade(
      { kind: "upstream", id: "up-a" },
      snapshot(
        [upstream("up-a"), upstream("up-b")],
        [model("only-a", [{ upstream: "up-a" }]), model("keeps-b", [{ upstream: "up-b" }])],
      ),
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.steps.map((step) => step.kind)).toEqual(["delete-model", "delete-upstream"]);
    expect(plan.steps[0]?.kind === "delete-model" && plan.steps[0].alias).toBe("only-a");
  });

  test("a client whose ACL names a doomed model has the alias trimmed first", () => {
    const plan = planCascade(
      { kind: "upstream", id: "up-a" },
      snapshot(
        [upstream("up-a"), upstream("up-b")],
        [model("doomed", [{ upstream: "up-a" }]), model("survives", [{ upstream: "up-b" }])],
        [client("c1", ["doomed", "survives"])],
      ),
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.steps.map((step) => step.kind)).toEqual([
      "update-client",
      "delete-model",
      "delete-upstream",
    ]);
    const clientStep = plan.steps[0];
    expect(clientStep?.kind === "update-client" && clientStep.body.models).toEqual(["survives"]);
  });

  test("the last upstream is blocked", () => {
    const plan = planCascade(
      { kind: "upstream", id: "up-a" },
      snapshot([upstream("up-a")], [model("m", [{ upstream: "up-a" }])]),
    );
    expect(plan.blocked.length).toBeGreaterThan(0);
  });

  test("a cascade that would empty the models block is blocked", () => {
    const plan = planCascade(
      { kind: "upstream", id: "up-a" },
      snapshot(
        [upstream("up-a"), upstream("up-b")],
        [model("only-a", [{ upstream: "up-a" }])],
      ),
    );
    expect(plan.blocked.some((line) => line.includes("models block"))).toBe(true);
    expect(plan.steps.map((step) => step.kind)).toEqual(["delete-model", "delete-upstream"]);
  });

  test("a client left with no alias blocks the cascade", () => {
    const plan = planCascade(
      { kind: "upstream", id: "up-a" },
      snapshot(
        [upstream("up-a"), upstream("up-b")],
        [model("only-a", [{ upstream: "up-a" }]), model("keeps-b", [{ upstream: "up-b" }])],
        [client("c1", ["only-a"])],
      ),
    );
    expect(plan.blocked.some((line) => line.includes("c1"))).toBe(true);
  });

  test("an unknown upstream is blocked", () => {
    const plan = planCascade(
      { kind: "upstream", id: "missing" },
      snapshot([upstream("up-a")], [model("m", [{ upstream: "up-a" }])]),
    );
    expect(plan.blocked.some((line) => line.includes("missing"))).toBe(true);
    expect(plan.steps).toHaveLength(0);
  });
});

describe("planCascade — model", () => {
  test("an unreferenced alias yields one delete step", () => {
    const plan = planCascade(
      { kind: "model", alias: "m" },
      snapshot([upstream("up-a")], [model("m", [{ upstream: "up-a" }]), model("n", [{ upstream: "up-a" }])]),
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.steps.map((step) => step.kind)).toEqual(["delete-model"]);
  });

  test("a client ACL naming the alias is trimmed first", () => {
    const plan = planCascade(
      { kind: "model", alias: "m" },
      snapshot(
        [upstream("up-a")],
        [model("m", [{ upstream: "up-a" }]), model("n", [{ upstream: "up-a" }])],
        [client("c1", ["m", "n"])],
      ),
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.steps.map((step) => step.kind)).toEqual(["update-client", "delete-model"]);
  });

  test("the last model alias is blocked", () => {
    const plan = planCascade(
      { kind: "model", alias: "m" },
      snapshot([upstream("up-a")], [model("m", [{ upstream: "up-a" }])]),
    );
    expect(plan.blocked.length).toBeGreaterThan(0);
  });

  test("a client left with no alias blocks the alias delete", () => {
    const plan = planCascade(
      { kind: "model", alias: "m" },
      snapshot(
        [upstream("up-a")],
        [model("m", [{ upstream: "up-a" }]), model("n", [{ upstream: "up-a" }])],
        [client("c1", ["m"])],
      ),
    );
    expect(plan.blocked.some((line) => line.includes("c1"))).toBe(true);
  });
});

describe("write-body reconstruction (update-model step)", () => {
  function richModel(
    alias: string,
    overrides: Partial<ManagedModelAlias>,
  ): ManagedModelAlias {
    return {
      alias,
      routes: [
        { upstream: "up-a", model: "p", weight: null, priority: null, errorCooldownSeconds: null },
        { upstream: "up-b", model: "p", weight: null, priority: null, errorCooldownSeconds: null },
      ],
      balance: { strategy: "round-robin" },
      limits: null,
      retry: null,
      meta: { contextWindow: null, outputLimit: null, capabilities: null },
      ...overrides,
    };
  }

  function updateStepBody(model: ManagedModelAlias) {
    const plan = planCascade(
      { kind: "upstream", id: "up-a" },
      snapshot([upstream("up-a"), upstream("up-b")], [model]),
    );
    expect(plan.blocked).toEqual([]);
    const step = plan.steps.find((candidate) => candidate.kind === "update-model");
    if (step === undefined || step.kind !== "update-model") throw new Error("no update-model step");
    return step.body;
  }

  test("a weighted model carries the surviving route's weight and no priority key", () => {
    const body = updateStepBody(
      richModel("m", {
        routes: [
          { upstream: "up-a", model: "p", weight: 1, priority: null, errorCooldownSeconds: null },
          { upstream: "up-b", model: "p", weight: 3, priority: null, errorCooldownSeconds: 7 },
        ],
        balance: { strategy: "weighted-round-robin" },
      }),
    );
    expect(body.balance).toEqual({ strategy: "weighted-round-robin" });
    expect(body.routes).toEqual([
      { upstream: "up-b", model: "p", weight: 3, errorCooldownSeconds: 7 },
    ]);
    expect("priority" in (body.routes[0] as object)).toBe(false);
  });

  test("a priority model carries priority and no weight key", () => {
    const body = updateStepBody(
      richModel("m", {
        routes: [
          { upstream: "up-a", model: "p", weight: null, priority: 1, errorCooldownSeconds: null },
          { upstream: "up-b", model: "p", weight: null, priority: 5, errorCooldownSeconds: null },
        ],
        balance: { strategy: "priority" },
      }),
    );
    expect(body.routes).toEqual([{ upstream: "up-b", model: "p", priority: 5 }]);
    expect("weight" in (body.routes[0] as object)).toBe(false);
  });

  test("limits travel only when they carry a value", () => {
    const both = updateStepBody(
      richModel("m", { limits: { context: 1000, output: 500 }, retry: null }),
    );
    expect(both.limits).toEqual({ context: 1000, output: 500 });

    const contextOnly = updateStepBody(
      richModel("m", { limits: { context: 1000, output: null }, retry: null }),
    );
    expect(contextOnly.limits).toEqual({ context: 1000 });

    const empty = updateStepBody(
      richModel("m", { limits: { context: null, output: null }, retry: null }),
    );
    expect("limits" in (empty as object)).toBe(false);
  });

  test("retry is sent as stored, intervalMs only when set", () => {
    const plain = updateStepBody(
      richModel("m", { retry: { retries: 3, intervalMs: null } }),
    );
    expect(plain.retry).toEqual({ retries: 3 });
    expect("intervalMs" in (plain.retry as object)).toBe(false);

    const interval = updateStepBody(
      richModel("m", { retry: { retries: 2, intervalMs: 500 } }),
    );
    expect(interval.retry).toEqual({ retries: 2, intervalMs: 500 });
  });

  test("the alias is omitted from the write body (the path parameter owns it)", () => {
    const body = updateStepBody(richModel("m", {}));
    expect("alias" in (body as object)).toBe(false);
  });
});
