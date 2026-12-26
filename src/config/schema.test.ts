/**
 * Unit tests for the config schema's `clients` and `models` blocks
 * (specs/domains/configuration.md): a valid config parses into a normalized,
 * deep-frozen shape; unknown keys are rejected with one problem line each at
 * every level (client entries, model entries, nested `routes`/`balance`);
 * the cross-block references — `clients[].models` → `models[].alias` and
 * `models[].routes[].upstream` → `upstreams[].id` — are validated like any
 * other config error, strategy/weight consistency is enforced, and the
 * per-entry `limits` block accepts only known keys and positive integers
 * (a present block carries at least one), and the per-entry `retry` block
 * accepts only known keys, requires `retries` (an integer in 1..10) and
 * takes the optional `intervalMs` (an integer in 0..60000), and the root
 * `affinity` block accepts only known keys, carries at least one of
 * `sessionIdleSeconds` (an integer in 1..604800) and
 * `continuationWindowMessages` (an integer in 2..16), and normalizes to the
 * defaults (3600 s / 4 messages) whenever a key is absent. The file
 * grammar's "no value"
 * rule — absent, `null` and `""` are the only unset forms for `apiKey` /
 * `tlsFingerprint` / `proxy`, whitespace-only is a problem — is covered at
 * the validator level here. The pre-existing blocks (`server`, `auth`,
 * `upstreams`) are otherwise covered through the loader in `load.test.ts`
 * and the example sync in `example.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  AFFINITY_KEYS,
  BALANCE_KEYS,
  CLIENT_KEYS,
  DEFAULT_CONTINUATION_WINDOW_MESSAGES,
  DEFAULT_SESSION_IDLE_SECONDS,
  LIMITS_KEYS,
  MAX_CONTINUATION_WINDOW_MESSAGES,
  MAX_MODEL_RETRIES,
  MAX_RETRY_INTERVAL_MS,
  MAX_SESSION_IDLE_SECONDS,
  MIN_CONTINUATION_WINDOW_MESSAGES,
  MIN_SESSION_IDLE_SECONDS,
  MODEL_KEYS,
  MODEL_ROUTE_KEYS,
  RETRY_KEYS,
  validateGatewayConfig as validateWithModules,
} from "./schema.ts";
import type { GatewayUpstreamModule } from "./schema.ts";
import { customFieldsModule, openaiCompatibleFixtureModule, testModules } from "./testing/descriptor-fixtures.ts";

/**
 * Every schema test validates through the injected fixture bundle (ADR-018):
 * the engine consumes descriptors — these tests never hard-wire a type.
 */
const MODULES = testModules();

function validateGatewayConfig(value: unknown, modules: readonly GatewayUpstreamModule[] = MODULES) {
  return validateWithModules(value, modules);
}

const CLIENT_SECRET = "client-key-material-that-never-leaks";

/** One valid upstream entry. */
function upstream(id = "openai"): Record<string, unknown> {
  return { type: "openai-compatible", id, baseUrl: "https://api.openai.com/v1", apiKey: "sk-upstream" };
}

/** One valid client entry. */
function client(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: "local-dev", apiKey: CLIENT_SECRET, models: ["smart"], ...overrides };
}

/** One valid model entry (weighted strategy with weights on every route). */
function model(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    alias: "smart",
    routes: [
      { upstream: "openai", model: "gpt-4o", weight: 3 },
      { upstream: "ollama", model: "qwen2.5:7b-instruct", weight: 1 },
    ],
    balance: { strategy: "weighted-round-robin" },
    ...overrides,
  };
}

/** A config value valid except for the given overrides (replaced wholesale). */
function config(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { upstreams: [upstream(), upstream("ollama")], clients: [client()], models: [model()], ...overrides };
}

describe("validateGatewayConfig — clients/models blocks", () => {
  test("a valid config parses; the normalized shape carries clients and models", () => {
    const validated = validateGatewayConfig(config());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return; // narrowing; the real failure list is asserted above

    expect(validated.config.clients).toEqual([{ name: "local-dev", apiKey: CLIENT_SECRET, models: ["smart"] }]);
    expect(validated.config.models).toEqual([
      {
        alias: "smart",
        routes: [
          { upstream: "openai", model: "gpt-4o", weight: 3 },
          { upstream: "ollama", model: "qwen2.5:7b-instruct", weight: 1 },
        ],
        balance: { strategy: "weighted-round-robin" },
      },
    ]);
  });

  test("absent blocks parse into the legacy shape: no clients, no models", () => {
    const validated = validateGatewayConfig({ upstreams: [upstream()] });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.config.clients).toBeUndefined();
    expect(validated.config.models).toBeUndefined();
  });

  test("the normalized config is deep-frozen — the validated shape is immutable", () => {
    const validated = validateGatewayConfig(config());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const parsed = validated.config;

    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.server)).toBe(true);
    expect(Object.isFrozen(parsed.upstreams[0])).toBe(true);
    expect(Object.isFrozen(parsed.clients)).toBe(true);
    expect(Object.isFrozen(parsed.clients?.[0])).toBe(true);
    expect(Object.isFrozen(parsed.clients?.[0]?.models)).toBe(true);
    expect(Object.isFrozen(parsed.models)).toBe(true);
    expect(Object.isFrozen(parsed.models?.[0])).toBe(true);
    expect(Object.isFrozen(parsed.models?.[0]?.routes)).toBe(true);
    expect(Object.isFrozen(parsed.models?.[0]?.routes[0])).toBe(true);
    expect(Object.isFrozen(parsed.models?.[0]?.balance)).toBe(true);
  });

  test("the normalized entries share no object with the input", () => {
    const value = config();
    const validated = validateGatewayConfig(value);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const inputClient = (value.clients as Record<string, unknown>[])[0];
    const inputModel = (value.models as Record<string, unknown>[])[0];
    expect(inputClient).toBeDefined();
    expect(inputModel).toBeDefined();
    if (inputClient === undefined || inputModel === undefined) return;
    expect(validated.config.clients?.[0]).not.toBe(inputClient);
    expect(validated.config.clients?.[0]?.models).not.toBe(inputClient.models);
    expect(validated.config.models?.[0]).not.toBe(inputModel);
    expect(validated.config.models?.[0]?.routes[0]).not.toBe((inputModel.routes as unknown[])[0]);
    expect(validated.config.models?.[0]?.balance).not.toBe(inputModel.balance);
    // the input itself stays unfrozen and untouched
    expect(Object.isFrozen(inputClient)).toBe(false);
    expect(inputClient.models).toEqual(["smart"]);
  });

  test("empty clients/models arrays are rejected — a present block carries at least one entry", () => {
    const validated = validateGatewayConfig(config({ clients: [], models: [] }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      "clients must be an array with at least one client entry",
      "models must be an array with at least one model entry",
    ]);
  });

  test("unknown keys are rejected with one problem line at every new level", () => {
    const validated = validateGatewayConfig(
      config({
        clients: [{ name: "c", apiKey: "k", models: ["smart"], extra: 1 }],
        models: [
          {
            alias: "smart",
            routes: [{ upstream: "openai", model: "gpt-4o", weight: 1, retry: 2 }],
            balance: { strategy: "round-robin", mode: "fast" },
            limits: { context: 4096, size: 8 },
            ttl: 60,
          },
        ],
      }),
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      `clients[0]: unknown key "extra" (valid keys: ${CLIENT_KEYS.join(", ")})`,
      `models[0]: unknown key "ttl" (valid keys: ${MODEL_KEYS.join(", ")})`,
      `models[0]: routes[0]: unknown key "retry" (valid keys: ${MODEL_ROUTE_KEYS.join(", ")})`,
      `models[0]: balance: unknown key "mode" (valid keys: ${BALANCE_KEYS.join(", ")})`,
      // strategy/weight consistency: round-robin must not carry weights
      `models[0]: routes[0]: weight is only valid when the balance strategy is "weighted-round-robin" (strategy is "round-robin")`,
      `models[0]: limits: unknown key "size" (valid keys: ${LIMITS_KEYS.join(", ")})`,
    ]);
  });

  test("a client model reference that matches no alias is a fatal config error", () => {
    const validated = validateGatewayConfig(config({ clients: [client({ models: ["missing-alias"] })] }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'clients[0]: models[0]: unknown model alias "missing-alias" — no models[] entry defines it',
    ]);
  });

  test("a route upstream that matches no upstream id is a fatal config error", () => {
    const validated = validateGatewayConfig(
      config({
        models: [
          model({
            routes: [{ upstream: "no-such-upstream", model: "gpt-4o", weight: 1 }],
          }),
        ],
      }),
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'models[0]: routes[0]: unknown upstream "no-such-upstream" — no upstreams[] entry declares this id',
    ]);
  });

  test("both cross-block references are validated in one run, after the per-entry problems", () => {
    const validated = validateGatewayConfig(
      config({
        clients: [client({ models: ["ghost"] })],
        models: [model({ routes: [{ upstream: "ghost-upstream", model: "m", weight: 1 }] })],
      }),
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'clients[0]: models[0]: unknown model alias "ghost" — no models[] entry defines it',
      'models[0]: routes[0]: unknown upstream "ghost-upstream" — no upstreams[] entry declares this id',
    ]);
  });

  test("a weighted-round-robin entry requires a weight on every route", () => {
    const validated = validateGatewayConfig(
      config({
        models: [
          model({
            routes: [
              { upstream: "openai", model: "gpt-4o", weight: 2 },
              { upstream: "ollama", model: "qwen2.5:7b-instruct" },
            ],
          }),
        ],
      }),
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'models[0]: routes[1]: weight is required when the balance strategy is "weighted-round-robin"',
    ]);
  });

  test("a route weight must be a positive integer", () => {
    const validated = validateGatewayConfig(
      config({
        models: [
          model({
            balance: { strategy: "weighted-round-robin" },
            routes: [{ upstream: "openai", model: "gpt-4o", weight: 0 }],
          }),
        ],
      }),
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual(["models[0]: routes[0]: weight must be a positive integer"]);
  });

  test("a priority entry normalizes tier priorities and optional error cooldowns verbatim", () => {
    const validated = validateGatewayConfig(
      config({
        models: [
          model({
            balance: { strategy: "priority" },
            routes: [
              { upstream: "openai", model: "gpt-4o", priority: 2 },
              { upstream: "ollama", model: "qwen2.5:7b-instruct", priority: 1, errorCooldownSeconds: 60 },
              { upstream: "ollama", model: "fallback" },
            ],
          }),
        ],
      }),
    );
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.config.models).toEqual([
      {
        alias: "smart",
        routes: [
          { upstream: "openai", model: "gpt-4o", priority: 2 },
          { upstream: "ollama", model: "qwen2.5:7b-instruct", priority: 1, errorCooldownSeconds: 60 },
          { upstream: "ollama", model: "fallback" },
        ],
        balance: { strategy: "priority" },
      },
    ]);
  });

  test("a route priority is only valid under the priority strategy", () => {
    const weighted = validateGatewayConfig(
      config({
        models: [
          model({
            routes: [{ upstream: "openai", model: "gpt-4o", weight: 3, priority: 2 }],
          }),
        ],
      }),
    );
    expect(weighted.ok).toBe(false);
    if (weighted.ok) return;
    expect(weighted.problems).toEqual([
      'models[0]: routes[0]: priority is only valid when the balance strategy is "priority" (strategy is "weighted-round-robin")',
    ]);

    const roundRobin = validateGatewayConfig(
      config({
        models: [
          model({
            balance: { strategy: "round-robin" },
            routes: [{ upstream: "openai", model: "gpt-4o", priority: 0 }],
          }),
        ],
      }),
    );
    expect(roundRobin.ok).toBe(false);
    if (roundRobin.ok) return;
    expect(roundRobin.problems).toEqual([
      'models[0]: routes[0]: priority is only valid when the balance strategy is "priority" (strategy is "round-robin")',
    ]);
  });

  test("route priority and errorCooldownSeconds must be non-negative integers", () => {
    const validated = validateGatewayConfig(
      config({
        models: [
          model({
            balance: { strategy: "priority" },
            routes: [{ upstream: "openai", model: "gpt-4o", priority: -1, errorCooldownSeconds: 1.5 }],
          }),
        ],
      }),
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      "models[0]: routes[0]: priority must be a non-negative integer",
      "models[0]: routes[0]: errorCooldownSeconds must be a non-negative integer",
    ]);
  });

  test("an unknown balance strategy is rejected with the valid values listed", () => {
    const validated = validateGatewayConfig(
      config({ models: [model({ balance: { strategy: "random" }, routes: [{ upstream: "openai", model: "m" }] })] }),
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'models[0]: balance: strategy must be one of: round-robin, weighted-round-robin, priority (got "random")',
    ]);
  });

  test("model aliases are unique across the array and never contain \"/\" or whitespace", () => {
    const validated = validateGatewayConfig(config({ models: [model(), model({ alias: "smart" })] }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual(['duplicate model alias "smart" (entries 0, 1)']);

    const slashed = validateGatewayConfig(
      config({ clients: undefined, models: [model({ alias: "openai/gpt-4o" })] }),
    );
    expect(slashed.ok).toBe(false);
    if (slashed.ok) return;
    expect(slashed.problems).toEqual([
      'models[0]: model alias "openai/gpt-4o" must be a non-empty string without "/" or whitespace ("/" is the upstream-prefix separator)',
    ]);
  });

  test("duplicate client names and duplicate routes within one entry are rejected", () => {
    const validated = validateGatewayConfig(config({ clients: [client(), client()] }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual(['duplicate client name "local-dev" (entries 0, 1)']);

    const duplicateRoute = validateGatewayConfig(
      config({
        models: [
          model({
            routes: [
              { upstream: "openai", model: "gpt-4o", weight: 1 },
              { upstream: "openai", model: "gpt-4o", weight: 2 },
            ],
          }),
        ],
      }),
    );
    expect(duplicateRoute.ok).toBe(false);
    if (duplicateRoute.ok) return;
    expect(duplicateRoute.problems).toEqual(['models[0]: duplicate route "openai/gpt-4o" in the routes array']);
  });

  test("a problem line names the rule but never echoes a client apiKey — \"\" and whitespace-only alike", () => {
    for (const apiKey of ["", "   ", " \n\t "]) {
      const validated = validateGatewayConfig(config({ clients: [client({ apiKey })] }));
      expect(validated.ok).toBe(false);
      if (validated.ok) return;
      expect(validated.problems).toEqual(["clients[0]: apiKey must be a non-empty string"]);
      const raw = JSON.stringify(validated.problems);
      expect(raw).not.toContain(CLIENT_SECRET);
    }
  });

  test("a client models array entry must be a non-empty string; duplicates within one client are rejected", () => {
    const validated = validateGatewayConfig(config({ clients: [client({ models: ["smart", "smart", ""] })] }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'clients[0]: duplicate model alias "smart" in the models array',
      "clients[0]: models[2] must be a non-empty string naming a models[].alias",
    ]);
  });
});

describe("validateGatewayConfig — the model limits block", () => {
  test("a valid limits block with both keys parses, is copied and deep-frozen", () => {
    const value = config({ models: [model({ limits: { context: 128000, output: 16384 } })] });
    const validated = validateGatewayConfig(value);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return; // narrowing; the real failure list is asserted above

    const entry = validated.config.models?.[0];
    expect(entry?.limits).toEqual({ context: 128000, output: 16384 });
    expect(Object.isFrozen(entry?.limits)).toBe(true);
    // the normalized block shares no object with the input
    const inputLimits = (value.models as Record<string, unknown>[])[0]?.limits;
    expect(entry?.limits).not.toBe(inputLimits);
    expect(Object.isFrozen(inputLimits)).toBe(false); // the input stays untouched
  });

  test("a limits block with a single key parses; an absent block stays absent", () => {
    const half = validateGatewayConfig(config({ models: [model({ limits: { output: 4096 } })] }));
    expect(half.ok).toBe(true);
    if (!half.ok) return;
    expect(half.config.models?.[0]?.limits).toEqual({ output: 4096 });

    const absent = validateGatewayConfig(config());
    expect(absent.ok).toBe(true);
    if (!absent.ok) return;
    expect(absent.config.models?.[0]).not.toHaveProperty("limits");
  });

  test("an empty limits block is rejected — a present block carries at least one key", () => {
    const validated = validateGatewayConfig(config({ models: [model({ limits: {} })] }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual(['models[0]: limits must carry at least one of "context", "output"']);
  });

  test("unknown keys inside limits are rejected with the valid key set listed", () => {
    const validated = validateGatewayConfig(config({ models: [model({ limits: { context: 4096, tokens: 8 } })] }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([`models[0]: limits: unknown key "tokens" (valid keys: ${LIMITS_KEYS.join(", ")})`]);
  });

  test("context and output must be positive integers — zero, negative, fractional and non-numbers are rejected", () => {
    // `null` is not in the list: a null key is the limit not set (the test below)
    for (const bad of [0, -1, -4096, 4096.5, "4096"]) {
      const byContext = validateGatewayConfig(config({ models: [model({ limits: { context: bad } })] }));
      expect(byContext.ok).toBe(false);
      if (!byContext.ok) {
        expect(byContext.problems).toEqual(["models[0]: limits: context must be a positive integer"]);
      }

      const byOutput = validateGatewayConfig(config({ models: [model({ limits: { output: bad } })] }));
      expect(byOutput.ok).toBe(false);
      if (!byOutput.ok) {
        expect(byOutput.problems).toEqual(["models[0]: limits: output must be a positive integer"]);
      }
    }
  });

  test("a limits block that is not a JSON object is rejected", () => {
    const validated = validateGatewayConfig(config({ models: [model({ limits: "up to 4096 tokens" })] }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual(["models[0]: limits must be a JSON object"]);
  });

  test("a null limit is not set — a block of only nulls is empty, a null sibling leaves the other limit", () => {
    const partial = validateGatewayConfig(config({ models: [model({ limits: { context: null, output: 8192 } })] }));
    expect(partial.ok).toBe(true);
    if (partial.ok) expect(partial.config.models?.[0]?.limits).toEqual({ output: 8192 });

    const hollow = validateGatewayConfig(config({ models: [model({ limits: { context: null, output: null } })] }));
    expect(hollow.ok).toBe(false);
    if (!hollow.ok) {
      expect(hollow.problems).toEqual(['models[0]: limits must carry at least one of "context", "output"']);
    }
  });

  test("a null key in a client or model entry is not set — required keys read as missing, optional ones fall away", () => {
    const hollowClient = validateGatewayConfig(config({ clients: [{ name: null, apiKey: null, models: null }] }));
    expect(hollowClient.ok).toBe(false);
    if (!hollowClient.ok) {
      expect(hollowClient.problems).toEqual([
        'clients[0]: missing required key "name"',
        'clients[0]: missing required key "apiKey"',
        "clients[0]: models must be an array with at least one model alias",
      ]);
    }

    // no client block here — its default alias reference would add a cross-ref problem
    const hollowModel = validateGatewayConfig(
      config({ clients: undefined, models: [{ alias: null, routes: null, balance: null, limits: null }] }),
    );
    expect(hollowModel.ok).toBe(false);
    if (!hollowModel.ok) {
      expect(hollowModel.problems).toEqual([
        'models[0]: missing required key "alias"',
        "models[0]: routes must be an array with at least one route entry",
        'models[0]: missing required key "balance"',
      ]);
    }

    // the null-stripped entry normalizes exactly like one written without the key
    const plain = validateGatewayConfig(
      config({
        models: [
          model({
            balance: { strategy: "round-robin" },
            limits: null,
            routes: [{ upstream: "openai", model: "gpt-4o", weight: null }],
          }),
        ],
      }),
    );
    expect(plain.ok).toBe(true);
    if (plain.ok) {
      expect(plain.config.models?.[0]).toEqual({
        alias: "smart",
        routes: [{ upstream: "openai", model: "gpt-4o" }],
        balance: { strategy: "round-robin" },
      });
      expect(Object.hasOwn(plain.config.models?.[0] ?? {}, "limits")).toBe(false);
    }
  });
});

describe("validateGatewayConfig — the model retry block", () => {
  test("a valid retry block with both keys parses, is copied and deep-frozen", () => {
    const value = config({ models: [model({ retry: { retries: 2, intervalMs: 1000 } })] });
    const validated = validateGatewayConfig(value);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return; // narrowing; the real failure list is asserted above

    const entry = validated.config.models?.[0];
    expect(entry?.retry).toEqual({ retries: 2, intervalMs: 1000 });
    expect(Object.isFrozen(entry?.retry)).toBe(true);
    // the normalized block shares no object with the input
    const inputRetry = (value.models as Record<string, unknown>[])[0]?.retry;
    expect(entry?.retry).not.toBe(inputRetry);
    expect(Object.isFrozen(inputRetry)).toBe(false); // the input stays untouched
  });

  test("a retries-only block parses; the 1..10 / 0..60000 bounds are valid; an absent block stays absent", () => {
    const minimal = validateGatewayConfig(config({ models: [model({ retry: { retries: 1 } })] }));
    expect(minimal.ok).toBe(true);
    if (!minimal.ok) return;
    expect(minimal.config.models?.[0]?.retry).toEqual({ retries: 1 });
    expect(Object.hasOwn(minimal.config.models?.[0]?.retry ?? {}, "intervalMs")).toBe(false);

    const bounds = validateGatewayConfig(config({ models: [model({ retry: { retries: 10, intervalMs: 60000 } })] }));
    expect(bounds.ok).toBe(true);
    if (!bounds.ok) return;
    expect(bounds.config.models?.[0]?.retry).toEqual({ retries: 10, intervalMs: 60000 });

    const immediate = validateGatewayConfig(config({ models: [model({ retry: { retries: 3, intervalMs: 0 } })] }));
    expect(immediate.ok).toBe(true);
    if (!immediate.ok) return;
    expect(immediate.config.models?.[0]?.retry).toEqual({ retries: 3, intervalMs: 0 });

    const absent = validateGatewayConfig(config());
    expect(absent.ok).toBe(true);
    if (!absent.ok) return;
    expect(absent.config.models?.[0]).not.toHaveProperty("retry");
  });

  test("a present block without retries never validates — an empty block included", () => {
    // `null` is in the list only as the stripped-to-empty view: the null rule
    // makes `retries: null` read exactly like an omitted key
    for (const retry of [{}, { intervalMs: 500 }, { retries: null }]) {
      const validated = validateGatewayConfig(config({ models: [model({ retry })] }));
      expect(validated.ok).toBe(false);
      if (!validated.ok) {
        expect(validated.problems).toEqual(['models[0]: retry: missing required key "retries"']);
      }
    }
  });

  test("unknown keys inside retry are rejected with the valid key set listed", () => {
    const validated = validateGatewayConfig(config({ models: [model({ retry: { retries: 1, delay: 100 } })] }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      `models[0]: retry: unknown key "delay" (valid keys: ${RETRY_KEYS.join(", ")})`,
    ]);
  });

  test("retries must be an integer in 1..10 — zero, negative, over the bound, fractional and non-numbers are rejected", () => {
    for (const retries of [0, -1, 11, 2.5, "2"]) {
      const validated = validateGatewayConfig(config({ models: [model({ retry: { retries } })] }));
      expect(validated.ok).toBe(false);
      if (!validated.ok) {
        expect(validated.problems).toEqual([
          `models[0]: retry: retries must be an integer in 1..${MAX_MODEL_RETRIES}`,
        ]);
      }
    }
  });

  test("intervalMs must be an integer in 0..60000 — negative, over the bound, fractional and non-numbers are rejected", () => {
    for (const intervalMs of [-1, 60001, 0.5, "100"]) {
      const validated = validateGatewayConfig(config({ models: [model({ retry: { retries: 1, intervalMs } })] }));
      expect(validated.ok).toBe(false);
      if (!validated.ok) {
        expect(validated.problems).toEqual([
          `models[0]: retry: intervalMs must be an integer in 0..${MAX_RETRY_INTERVAL_MS}`,
        ]);
      }
    }
  });

  test("a non-object retry block is rejected; a null retry block is the block not set", () => {
    const nonObject = validateGatewayConfig(config({ models: [model({ retry: 2 })] }));
    expect(nonObject.ok).toBe(false);
    if (!nonObject.ok) {
      expect(nonObject.problems).toEqual(["models[0]: retry must be a JSON object"]);
    }

    // the null rule: `retry: null` reads exactly like an omitted block
    const cleared = validateGatewayConfig(config({ models: [model({ retry: null })] }));
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(Object.hasOwn(cleared.config.models?.[0] ?? {}, "retry")).toBe(false);
  });
});

describe("validateGatewayConfig — the file grammar's \"no value\" rule", () => {
  // Absent, `null` and `""` are the only ways to say "no value" for the
  // optional pin/proxy; whitespace-only is a problem. apiKey has no "no
  // value" form at all: "" and whitespace-only both fail as non-empty-required.

  test("absent, null and \"\" pin/proxy values are valid and leave the entry without the key", () => {
    for (const overrides of [{}, { tlsFingerprint: null, proxy: null }, { tlsFingerprint: "", proxy: "" }]) {
      const validated = validateGatewayConfig({
        ...config(),
        upstreams: [{ ...upstream(), ...overrides }, upstream("ollama")],
      });
      expect(validated.ok).toBe(true);
      if (!validated.ok) return;
      const entry = validated.config.upstreams[0];
      expect(Object.hasOwn(entry ?? {}, "tlsFingerprint")).toBe(false);
      expect(Object.hasOwn(entry ?? {}, "proxy")).toBe(false);
    }
  });

  test("a whitespace-only upstream apiKey is rejected as non-empty-required, exactly like \"\"", () => {
    for (const apiKey of ["", "   ", " \n\t "]) {
      const validated = validateGatewayConfig({
        ...config(),
        upstreams: [{ ...upstream(), apiKey }, upstream("ollama")],
      });
      expect(validated.ok).toBe(false);
      if (!validated.ok) {
        expect(validated.problems).toEqual(["upstreams[0]: apiKey must be a non-empty string"]);
      }
    }
  });

  test("a whitespace-only tlsFingerprint / proxy is a problem naming the key and rule, never the value", () => {
    const validated = validateGatewayConfig({
      ...config(),
      upstreams: [{ ...upstream(), tlsFingerprint: " \n\t ", proxy: "   " }, upstream("ollama")],
    });
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'upstreams[0]: tlsFingerprint must not be whitespace-only — omit the key, use null or "" for no value',
      'upstreams[0]: proxy must not be whitespace-only — omit the key, use null or "" for no value',
    ]);
  });

  test("whitespace inside a non-empty pin/proxy is still stripped — only the all-whitespace value is a problem", () => {
    const pin = Buffer.alloc(32, 7).toString("base64");
    const validated = validateGatewayConfig({
      ...config(),
      upstreams: [
        {
          ...upstream(),
          tlsFingerprint: `  ${pin.slice(0, 20)}\n${pin.slice(20)}  `,
          proxy: "  http://proxy.example:8080\n ",
        },
        upstream("ollama"),
      ],
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.config.upstreams[0]?.tlsFingerprint).toBe(pin);
    expect(validated.config.upstreams[0]?.proxy).toBe("http://proxy.example:8080");
  });
});

describe("validateGatewayConfig — the descriptor-driven engine (ADR-018)", () => {
  /** One valid entry of the second fixture type (one field per class). */
  function acme(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { type: "acme-legacy", id: "acme-1", token: "tok-secret", region: "eu", maxConns: 4, ...overrides };
  }

  test("a second registered type validates and normalizes from its own descriptor", () => {
    const validated = validateGatewayConfig({ upstreams: [acme()] }, [customFieldsModule]);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.config.upstreams).toEqual([
      { type: "acme-legacy", id: "acme-1", token: "tok-secret", region: "eu", maxConns: 4 },
    ] as never);
  });

  test("the registered-type list in the unknown-type problem comes from the injected bundle", () => {
    const validated = validateGatewayConfig(config(), [customFieldsModule]);
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'upstreams[0]: unknown key "baseUrl" (valid keys: type, id, token, region, maxConns)',
      'upstreams[0]: unknown key "apiKey" (valid keys: type, id, token, region, maxConns)',
      'upstreams[0]: unknown upstream type "openai-compatible" (registered upstream types: acme-legacy)',
      'upstreams[1]: unknown key "baseUrl" (valid keys: type, id, token, region, maxConns)',
      'upstreams[1]: unknown key "apiKey" (valid keys: type, id, token, region, maxConns)',
      'upstreams[1]: unknown upstream type "openai-compatible" (registered upstream types: acme-legacy)',
    ]);
  });

  test("an empty bundle fails every entry honestly — no registered types", () => {
    const validated = validateGatewayConfig({ upstreams: [upstream()] }, []);
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'upstreams[0]: unknown key "baseUrl" (valid keys: type, id)',
      'upstreams[0]: unknown key "apiKey" (valid keys: type, id)',
      'upstreams[0]: unknown upstream type "openai-compatible" (registered upstream types: )',
    ]);
  });

  test("duplicate types in a bundle are a wiring bug and throw", () => {
    expect(() =>
      validateWithModules(config(), [openaiCompatibleFixtureModule(), openaiCompatibleFixtureModule()]),
    ).toThrow('duplicate upstream module type "openai-compatible"');
  });

  test("an unresolved type skips per-field validation but keeps totality: the strict-key pass runs over the union", () => {
    const validated = validateGatewayConfig(
      { upstreams: [{ token: "tok", baseUrl: "https://x.example/v1", id: "mystery", mysteryKey: 1 }] },
      [customFieldsModule, ...MODULES],
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'upstreams[0]: unknown key "mysteryKey" (valid keys: type, id, token, region, maxConns, baseUrl, apiKey, tlsFingerprint, proxy)',
      'upstreams[0]: missing required key "type" (registered upstream types: acme-legacy, openai-compatible)',
    ]);
  });

  test("strict keys of a resolved type come from its own descriptor — another type's fields are unknown keys", () => {
    const validated = validateGatewayConfig(
      { upstreams: [acme({ apiKey: "sk-x" })] },
      [customFieldsModule, ...MODULES],
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'upstreams[0]: unknown key "apiKey" (valid keys: type, id, token, region, maxConns)',
    ]);
  });

  test("per-type required fields report missing like the shell does", () => {
    const validated = validateGatewayConfig({ upstreams: [acme({ token: undefined, region: undefined, maxConns: undefined })] }, [
      customFieldsModule,
    ]);
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'upstreams[0]: missing required key "token"',
      'upstreams[0]: missing required key "region"',
    ]);
  });

  test("a plain optional field is absent-tolerant; null is not set; a bad value names the descriptor's rule", () => {
    const absent = validateGatewayConfig({ upstreams: [acme({ maxConns: undefined })] }, [customFieldsModule]);
    expect(absent.ok).toBe(true);

    const cleared = validateGatewayConfig({ upstreams: [acme({ maxConns: null })] }, [customFieldsModule]);
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.config.upstreams[0]).toEqual({ type: "acme-legacy", id: "acme-1", token: "tok-secret", region: "eu" } as never);
    }

    const bad = validateGatewayConfig({ upstreams: [acme({ maxConns: "4" })] }, [customFieldsModule]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.problems).toEqual(["upstreams[0]: maxConns must be a positive integer"]);
    }
  });

  test("per-type credential problems stay value-free; verbatim problems may echo", () => {
    const validated = validateGatewayConfig(
      { upstreams: [acme({ token: "", region: "EU1" })] },
      [customFieldsModule],
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      "upstreams[0]: token must be a non-empty token string",
      'upstreams[0]: region "EU1" must be a lowercase region id',
    ]);
  });

  test("descriptor normalization: a trailing slash on the fixture baseUrl is stripped", () => {
    const validated = validateGatewayConfig(
      { upstreams: [{ ...upstream(), baseUrl: "https://api.openai.com/v1/" }] },
      MODULES,
    );
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.config.upstreams[0]?.baseUrl).toBe("https://api.openai.com/v1");
  });
});

describe("validateGatewayConfig — the affinity block", () => {
  test("an absent affinity block normalizes to the defaults (3600 s, 4 messages) and is deep-frozen", () => {
    const validated = validateGatewayConfig(config());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    expect(validated.config.affinity).toEqual({
      sessionIdleSeconds: DEFAULT_SESSION_IDLE_SECONDS,
      continuationWindowMessages: DEFAULT_CONTINUATION_WINDOW_MESSAGES,
    });
    // the defaults are the pre-config derivation values (ADR-009, carried forward by ADR-024)
    expect(validated.config.affinity.sessionIdleSeconds).toBe(3600);
    expect(validated.config.affinity.continuationWindowMessages).toBe(4);
    expect(Object.isFrozen(validated.config.affinity)).toBe(true);
  });

  test("a present affinity block applies the given values; an omitted key takes its default", () => {
    const both = validateGatewayConfig(
      config({ affinity: { sessionIdleSeconds: 120, continuationWindowMessages: 8 } }),
    );
    expect(both.ok).toBe(true);
    if (!both.ok) return;
    expect(both.config.affinity).toEqual({ sessionIdleSeconds: 120, continuationWindowMessages: 8 });

    const idleOnly = validateGatewayConfig(config({ affinity: { sessionIdleSeconds: 60 } }));
    expect(idleOnly.ok).toBe(true);
    if (!idleOnly.ok) return;
    expect(idleOnly.config.affinity).toEqual({
      sessionIdleSeconds: 60,
      continuationWindowMessages: DEFAULT_CONTINUATION_WINDOW_MESSAGES,
    });

    const windowOnly = validateGatewayConfig(config({ affinity: { continuationWindowMessages: 2 } }));
    expect(windowOnly.ok).toBe(true);
    if (!windowOnly.ok) return;
    expect(windowOnly.config.affinity).toEqual({
      sessionIdleSeconds: DEFAULT_SESSION_IDLE_SECONDS,
      continuationWindowMessages: 2,
    });
  });

  test("the normalized affinity block shares no object with the input and leaves the input untouched", () => {
    const value = config({ affinity: { sessionIdleSeconds: 120 } });
    const validated = validateGatewayConfig(value);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const inputAffinity = value.affinity;
    expect(validated.config.affinity).not.toBe(inputAffinity);
    expect(Object.isFrozen(inputAffinity)).toBe(false);
  });

  test("both bounds are inclusive — the minimum and maximum values are accepted", () => {
    const idleMin = validateGatewayConfig(config({ affinity: { sessionIdleSeconds: MIN_SESSION_IDLE_SECONDS } }));
    expect(idleMin.ok).toBe(true);
    if (idleMin.ok) expect(idleMin.config.affinity.sessionIdleSeconds).toBe(MIN_SESSION_IDLE_SECONDS);

    const idleMax = validateGatewayConfig(config({ affinity: { sessionIdleSeconds: MAX_SESSION_IDLE_SECONDS } }));
    expect(idleMax.ok).toBe(true);
    if (idleMax.ok) expect(idleMax.config.affinity.sessionIdleSeconds).toBe(MAX_SESSION_IDLE_SECONDS);

    const windowMin = validateGatewayConfig(
      config({ affinity: { continuationWindowMessages: MIN_CONTINUATION_WINDOW_MESSAGES } }),
    );
    expect(windowMin.ok).toBe(true);
    if (windowMin.ok) expect(windowMin.config.affinity.continuationWindowMessages).toBe(MIN_CONTINUATION_WINDOW_MESSAGES);

    const windowMax = validateGatewayConfig(
      config({ affinity: { continuationWindowMessages: MAX_CONTINUATION_WINDOW_MESSAGES } }),
    );
    expect(windowMax.ok).toBe(true);
    if (windowMax.ok) expect(windowMax.config.affinity.continuationWindowMessages).toBe(MAX_CONTINUATION_WINDOW_MESSAGES);
  });

  test("an empty affinity block is rejected — a present block carries at least one key", () => {
    const validated = validateGatewayConfig(config({ affinity: {} }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'affinity must carry at least one of "sessionIdleSeconds", "continuationWindowMessages"',
    ]);
  });

  test("unknown keys inside affinity are rejected with the rejected key and valid key set named", () => {
    const validated = validateGatewayConfig(config({ affinity: { sessionIdleSeconds: 60, ttl: 5 } }));
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([`affinity: unknown key "ttl" (valid keys: ${AFFINITY_KEYS.join(", ")})`]);
  });

  test("sessionIdleSeconds must be an integer in 1..604800 — zero, negative, fractional, out-of-range and non-numbers are rejected", () => {
    // `null` is not in the list: a null key is not set (the test below)
    for (const bad of [0, -1, 1.5, MAX_SESSION_IDLE_SECONDS + 1, "3600", true]) {
      const validated = validateGatewayConfig(config({ affinity: { sessionIdleSeconds: bad } }));
      expect(validated.ok).toBe(false);
      if (validated.ok) return;
      expect(validated.problems).toEqual([
        `affinity: sessionIdleSeconds must be an integer in ${MIN_SESSION_IDLE_SECONDS}..${MAX_SESSION_IDLE_SECONDS}`,
      ]);
    }
  });

  test("continuationWindowMessages must be an integer in 2..16 — below-min, above-max, fractional and non-numbers are rejected", () => {
    // `null` is not in the list: a null key is not set (the test below)
    for (const bad of [0, 1, MAX_CONTINUATION_WINDOW_MESSAGES + 1, 2.5, "4", true]) {
      const validated = validateGatewayConfig(config({ affinity: { continuationWindowMessages: bad } }));
      expect(validated.ok).toBe(false);
      if (validated.ok) return;
      expect(validated.problems).toEqual([
        `affinity: continuationWindowMessages must be an integer in ${MIN_CONTINUATION_WINDOW_MESSAGES}..${MAX_CONTINUATION_WINDOW_MESSAGES}`,
      ]);
    }
  });

  test("an affinity block that is not a JSON object is rejected", () => {
    for (const bad of [[3600], "3600", 4, true]) {
      const validated = validateGatewayConfig(config({ affinity: bad }));
      expect(validated.ok).toBe(false);
      if (validated.ok) return;
      expect(validated.problems).toEqual(["affinity must be a JSON object"]);
    }
  });

  test("a null affinity key is not set — a block of only nulls is empty, a null sibling takes its default, a null block falls away", () => {
    const partial = validateGatewayConfig(
      config({ affinity: { sessionIdleSeconds: null, continuationWindowMessages: 8 } }),
    );
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      expect(partial.config.affinity).toEqual({
        sessionIdleSeconds: DEFAULT_SESSION_IDLE_SECONDS,
        continuationWindowMessages: 8,
      });
    }

    const hollow = validateGatewayConfig(
      config({ affinity: { sessionIdleSeconds: null, continuationWindowMessages: null } }),
    );
    expect(hollow.ok).toBe(false);
    if (!hollow.ok) {
      expect(hollow.problems).toEqual([
        'affinity must carry at least one of "sessionIdleSeconds", "continuationWindowMessages"',
      ]);
    }

    const nullBlock = validateGatewayConfig(config({ affinity: null }));
    expect(nullBlock.ok).toBe(true);
    if (nullBlock.ok) {
      expect(nullBlock.config.affinity).toEqual({
        sessionIdleSeconds: DEFAULT_SESSION_IDLE_SECONDS,
        continuationWindowMessages: DEFAULT_CONTINUATION_WINDOW_MESSAGES,
      });
    }
  });
});
