import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateGatewayConfig } from "./schema";
import { ConfigStore } from "./store";
import { testModules } from "./testing/descriptor-fixtures";

const MODULES = testModules();

function seed(): { store: ConfigStore; path: string } {
  const path = join(mkdtempSync(join(tmpdir(), "persist-routes-")), "config.json");
  writeFileSync(
    path,
    JSON.stringify(
      {
        upstreams: [
          { type: "openai-compatible", id: "u", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "sk-test-key" },
        ],
        models: [
          {
            alias: "priority-alias",
            routes: [{ upstream: "u", model: "pm", priority: 2, errorCooldownSeconds: 60 }],
            balance: { strategy: "priority" },
          },
          {
            alias: "plain-alias",
            routes: [{ upstream: "u", model: "pm2" }],
            balance: { strategy: "round-robin" },
          },
        ],
      },
      null,
      2,
    ),
  );
  const validated = validateGatewayConfig(JSON.parse(readFileSync(path, "utf8")), MODULES as never);
  if (!validated.ok) throw new Error(validated.problems.join("; "));
  return { store: new ConfigStore(validated.config as never, path, MODULES as never), path };
}

describe("config write-back keeps route priority and errorCooldownSeconds", () => {
  test("a runtime mutation of another resource does not drop route fields", () => {
    const { store, path } = seed();
    expect(store.addClient({ name: "c", apiKey: "ck-123456", models: ["priority-alias"] }).ok).toBe(true);

    const onDisk = JSON.parse(readFileSync(path, "utf8"));
    const route = onDisk.models.find((m: { alias: string }) => m.alias === "priority-alias").routes[0];

    expect(route.priority).toBe(2);
    expect(route.errorCooldownSeconds).toBe(60);
  });

  test("an added model keeps its route fields and round-trips through validation", () => {
    const { store, path } = seed();
    expect(
      store.addModel({
        alias: "added",
        routes: [{ upstream: "u", model: "am", priority: 7, errorCooldownSeconds: 15 }],
        balance: { strategy: "priority" },
      }).ok,
    ).toBe(true);

    const onDisk = JSON.parse(readFileSync(path, "utf8"));
    expect(onDisk.models.find((m: { alias: string }) => m.alias === "added").routes[0]).toEqual({
      upstream: "u",
      model: "am",
      priority: 7,
      errorCooldownSeconds: 15,
    });
    expect(validateGatewayConfig(onDisk, MODULES as never).ok).toBe(true);
  });

  test("unset fields stay absent from the written file", () => {
    const { store, path } = seed();
    expect(store.addClient({ name: "c2", apiKey: "ck-654321", models: ["plain-alias"] }).ok).toBe(true);

    const onDisk = JSON.parse(readFileSync(path, "utf8"));
    const route = onDisk.models.find((m: { alias: string }) => m.alias === "plain-alias").routes[0];

    expect(Object.keys(route).sort()).toEqual(["model", "upstream"]);
  });
});
