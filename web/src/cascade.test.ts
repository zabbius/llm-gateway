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
