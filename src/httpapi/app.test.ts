/**
 * The HTTP surface end to end, driven through `app.request`
 * (specs/contracts/client-gateway.md): the alias catalog on GET
 * /llm/v1/models, alias dispatch against mock upstreams (body.model rewritten
 * to the selected route's model), the 400/403/404/413/502/504 error table,
 * unchanged relay (incl. unbuffered SSE), auth stage preceding routing, ≥1
 * log line per request, the GET /api/status health probe
 * (specs/contracts/gateway-management.md), and the /ui
 * namespace serving — root 302 redirect, static assets, SPA fallback,
 * envelope-404 fallthrough (ADR-005, specs/domains/frontend.md).
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type pino from "pino";
import type { Upstream, UpstreamConfig, ModelEntry, ProxyRequest } from "../upstreams/upstream.ts";
import { UpstreamRegistry, type UpstreamFactories } from "../upstreams/registry.ts";
import { OpenAICompatibleUpstream } from "../../upstreams/openai-compatible/index.ts";
import { createApp, type UiServingOptions } from "./app.ts";
import { type MultipartPart, findPart, multipartBoundary, parseMultipartBody, partText } from "./body.ts";
import { writeOpenApiArtifact } from "./generate-openapi.ts";
import { redactedConfigView as redactedViewWithModules } from "../config/redact.ts";
import { openaiCompatibleModule } from "../../upstreams/openai-compatible/index.ts";
import { Hono } from "hono";
import { type GatewayEnv, createRebuildableRoutingTable } from "../gateway/router.ts";
import { handleChatCompletions } from "./handlers/completions.ts";

/** The descriptor bundle threaded through every view the tests build (ADR-018). */
const MODULES = [openaiCompatibleModule];

function redactedConfigView(config: Parameters<typeof redactedViewWithModules>[0]): ReturnType<typeof redactedViewWithModules> {
  return redactedViewWithModules(config, MODULES);
}
import { MetadataStore } from "../gateway/metastore.ts";
import { DEFAULT_MAX_REQUEST_BODY_BYTES, type ClientConfig, type ModelConfig } from "../config/schema.ts";
import { PROCESS_STARTED_AT } from "./handlers/models.ts";

/* ------------------------------------------------------------------ */
/* test infrastructure                                                 */
/* ------------------------------------------------------------------ */

interface CapturedLine {
  level: string;
  bindings: Record<string, unknown>;
  obj: unknown;
  msg: string;
}

/** Minimal capturing stand-in for the root pino logger. */
function fakeLogger(): { logger: pino.Logger; lines: CapturedLine[] } {
  const lines: CapturedLine[] = [];
  const emit =
    (level: string, bound: Record<string, unknown>) =>
    (obj: unknown, msg?: string): void => {
      lines.push({ level, bindings: bound, obj, msg: typeof obj === "string" ? obj : (msg ?? "") });
    };
  const build = (bound: Record<string, unknown>): pino.Logger =>
    ({
      trace: emit("trace", bound),
      debug: emit("debug", bound),
      info: emit("info", bound),
      warn: emit("warn", bound),
      error: emit("error", bound),
      fatal: emit("fatal", bound),
      child: (next: Record<string, unknown>) => build({ ...bound, ...next }),
    }) as unknown as pino.Logger;
  return { logger: build({}), lines };
}

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function model(id: string, overrides: Partial<ModelEntry> = {}): ModelEntry {
  return { id, object: "model", created: 1712267047, owned_by: "openai", ...overrides };
}

type Responder = (request: ProxyRequest) => Response | Promise<Response>;

class FakeUpstream implements Upstream {
  readonly id: string;
  readonly type: UpstreamConfig["type"] = "openai-compatible";
  readonly received: ProxyRequest[] = [];

  constructor(
    config: UpstreamConfig,
    private readonly options: {
      models?: ModelEntry[];
      modelsError?: Error;
      respond?: Responder;
      connectError?: Error;
    },
  ) {
    this.id = config.id;
  }

  async connect(): Promise<void> {
    if (this.options.connectError !== undefined) {
      throw this.options.connectError;
    }
  }

  async listModels(): Promise<ModelEntry[]> {
    if (this.options.modelsError !== undefined) {
      throw this.options.modelsError;
    }
    return this.options.models ?? [];
  }

  async forward(request: ProxyRequest): Promise<Response> {
    this.received.push(request);
    return this.options.respond?.(request) ?? jsonResponse({ object: "chat.completion" });
  }
}

interface UpstreamSpec {
  id: string;
  models?: ModelEntry[];
  modelsError?: Error;
  respond?: Responder;
  connectError?: Error;
  /** Credential material the redacted configuration view must mask away. */
  apiKey?: string;
  tlsFingerprint?: string;
}

/** One alias → single route model entry for the routing table (ADR-008). */
function aliasTo(
  alias: string,
  upstream: string,
  model: string,
  overrides: Partial<ModelConfig> = {},
): ModelConfig {
  return {
    alias,
    routes: [{ upstream, model }],
    balance: { strategy: "round-robin" },
    ...overrides,
  };
}

/** Build a registry of fake upstreams plus the app wired to it. */
async function gateway(
  specs: UpstreamSpec[],
  logger: pino.Logger,
  ui: UiServingOptions = {},
  models: ModelConfig[] = [],
) {
  const entries: UpstreamConfig[] = specs.map((spec) => ({
    type: "openai-compatible",
    id: spec.id,
    baseUrl: `https://${spec.id}.example/v1`,
    apiKey: spec.apiKey ?? "sk-test",
    ...(spec.tlsFingerprint !== undefined ? { tlsFingerprint: spec.tlsFingerprint } : {}),
  }));
  const upstreams = new Map<string, FakeUpstream>(
    specs.map((spec, index) => [spec.id, new FakeUpstream(entries[index] as UpstreamConfig, spec)]),
  );
  const factories: UpstreamFactories = {
    "openai-compatible": (entry) => {
      const made = upstreams.get(entry.id);
      if (made === undefined) throw new Error(`unexpected upstream id "${entry.id}"`);
      return made;
    },
  };
  const registry = await UpstreamRegistry.create(entries, factories, logger);
  // The entry point builds the redacted view from the same entries and hands
  // it to createApp — the raw config never crosses into the HTTP layer.
  const configuration = redactedConfigView({
    server: { listen: "127.0.0.1:8080", maxRequestBodyBytes: DEFAULT_MAX_REQUEST_BODY_BYTES },
    logLevel: "info",
    ...(ui.clients !== undefined ? { clients: ui.clients } : {}),
    ...(models.length > 0 ? { models } : {}),
    upstreams: entries,
  });
  return { app: createApp(registry, logger, configuration, { ...ui, models }), upstreams };
}

function completionRequest(
  modelId: string,
  authorization?: string,
  extraHeaders: Record<string, string> = {},
): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(authorization === undefined ? {} : { authorization }),
      "x-custom": "keep-me",
      ...extraHeaders,
    },
    body: JSON.stringify({ model: modelId, temperature: 0.5, stream: false }),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `GET /llm/v1/models` (ADR-008) — the gateway's alias catalog: no upstream
 * is contacted, entries carry the alias id, the process start epoch, and
 * owned_by "llm-gateway"; with a clients block the list is scoped to the
 * authenticated client's aliases.
 */

describe("GET /llm/v1/models", () => {
  test("the alias catalog: ascending by id, OpenAI shape, owned_by llm-gateway, created = process start", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway(
      [
        { id: "alpha", models: [model("gpt-4o")] },
        { id: "bravo", models: [model("davinci")] },
      ],
      logger,
      {},
      [
        aliasTo("fast", "alpha", "gpt-4o"),
        aliasTo("embed", "alpha", "text-embed"),
        aliasTo("legacy", "bravo", "davinci"),
      ],
    );

    const response = await app.request("/llm/v1/models");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const list = (await response.json()) as {
      object: string;
      data: Array<{ id: string; object: string; created: number; owned_by: string }>;
    };
    expect(list.object).toBe("list");
    // ascending by alias id (plain codepoint) — config order is not the
    // answer's order (client-gateway.md)
    expect(list.data).toEqual([
      { id: "embed", object: "model", created: PROCESS_STARTED_AT, owned_by: "llm-gateway" },
      { id: "fast", object: "model", created: PROCESS_STARTED_AT, owned_by: "llm-gateway" },
      { id: "legacy", object: "model", created: PROCESS_STARTED_AT, owned_by: "llm-gateway" },
    ]);
  });

  test("no upstream contact: an unreachable upstream's alias is still listed, and no warnings are logged", async () => {
    const { logger, lines } = fakeLogger();
    const { app } = await gateway(
      [{ id: "broken", modelsError: new Error("upstream down") }],
      logger,
      {},
      [aliasTo("fast", "broken", "gpt-4o")],
    );

    const response = await app.request("/llm/v1/models");
    expect(response.status).toBe(200);
    const list = (await response.json()) as { object: string; data: Array<{ id: string }> };
    expect(list.data.map((entry) => entry.id)).toEqual(["fast"]);
    expect(lines.filter((line) => line.level === "warn")).toHaveLength(0);
  });

  test("client-scoped: a configured clients block lists only the authenticated client's aliases", async () => {
    const { logger } = fakeLogger();
    const clients: ClientConfig[] = [
      { name: "ci", apiKey: "sk-client-one", models: ["fast"] },
      { name: "batch", apiKey: "sk-client-two", models: ["legacy", "embed"] },
    ];
    const { app } = await gateway(
      [
        { id: "alpha", models: [model("gpt-4o")] },
        { id: "bravo", models: [model("davinci")] },
      ],
      logger,
      { clients },
      [
        aliasTo("fast", "alpha", "gpt-4o"),
        aliasTo("embed", "alpha", "text-embed"),
        aliasTo("legacy", "bravo", "davinci"),
      ],
    );

    const first = await app.request("/llm/v1/models", { headers: { authorization: "Bearer sk-client-one" } });
    expect(first.status).toBe(200);
    const firstList = (await first.json()) as { data: Array<{ id: string }> };
    expect(firstList.data.map((entry) => entry.id)).toEqual(["fast"]);

    const second = await app.request("/llm/v1/models", { headers: { authorization: "Bearer sk-client-two" } });
    expect(second.status).toBe(200);
    const secondList = (await second.json()) as { data: Array<{ id: string }> };
    // ascending by alias id, filtered to the client's aliases
    expect(secondList.data.map((entry) => entry.id)).toEqual(["embed", "legacy"]);
  });

  test("a wired metadataStore projects the aggregated metadata onto the catalog entries", async () => {
    const { logger } = fakeLogger();
    const store = new MetadataStore();
    store.set("alpha", [
      {
        id: "gpt-4o",
        object: "model",
        created: 1,
        owned_by: "openai",
        limit: { context: 128000, output: 16384 },
        capabilities: { tools: { supported: true }, reasoning: { supported: true }, temperature: false },
        modalities: { input: ["text", "image/png"] },
      },
    ]);
    const { app } = await gateway([{ id: "alpha", models: [model("gpt-4o")] }], logger, { metadataStore: store }, [
      aliasTo("fast", "alpha", "gpt-4o"),
    ]);

    // the catalog entry carries the wire projection
    const response = await app.request("/llm/v1/models");
    expect(response.status).toBe(200);
    const list = (await response.json()) as {
      data: Array<{
        id: string;
        limit?: { context: number; output: number };
        capabilities?: { tools: { supported: boolean }; reasoning: { supported: boolean }; temperature: boolean };
        modalities?: { input: string[] };
      }>;
    };
    expect(list.data[0]?.id).toBe("fast");
    expect(list.data[0]?.limit).toEqual({ context: 128000, output: 16384 });
    expect(list.data[0]?.capabilities).toEqual({
      tools: { supported: true },
      reasoning: { supported: true },
      temperature: false,
    });
    expect(list.data[0]?.modalities).toEqual({ input: ["text", "image/png"] });
  });
});

/* ------------------------------------------------------------------ */
/* single-entry retrieval                                              */
/* ------------------------------------------------------------------ */

/**
 * `GET /llm/v1/models/:alias` — one catalog entry through the mounted app:
 * the exact list item (byte-for-byte, projection included), the 404/403
 * pair in the dispatch's order (existence ≠ permission, ADR-008), client
 * scoping through the real ADR-007 gate, and never an upstream contact.
 */
describe("GET /llm/v1/models/:alias", () => {
  test("the entry equals the list item byte-for-byte — no upstream contact", async () => {
    const { logger } = fakeLogger();
    const store = new MetadataStore();
    store.set("alpha", [
      {
        id: "gpt-4o",
        object: "model",
        created: 1,
        owned_by: "openai",
        limit: { context: 128000, output: 16384 },
        capabilities: { tools: { supported: true }, reasoning: { supported: true }, temperature: false },
        modalities: { input: ["text", "image/png"] },
      },
    ]);
    const { app, upstreams } = await gateway([{ id: "alpha", models: [model("gpt-4o")] }], logger, { metadataStore: store }, [
      aliasTo("fast", "alpha", "gpt-4o"),
    ]);

    const listRaw = await (await app.request("/llm/v1/models")).text();
    const response = await app.request("/llm/v1/models/fast");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const entryRaw = await response.text();
    expect(listRaw).toContain(entryRaw);
    const list = JSON.parse(listRaw) as { data: Array<{ id: string; limit?: { context: number; output: number } }> };
    expect(JSON.parse(entryRaw)).toEqual(list.data[0]);
    expect(list.data[0]?.limit).toEqual({ context: 128000, output: 16384 });

    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("unknown alias → 404 model_not_found, no upstream contact", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha", models: [model("gpt-4o")] }], logger, {}, [
      aliasTo("fast", "alpha", "gpt-4o"),
    ]);

    const response = await app.request("/llm/v1/models/nope");
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({
      error: {
        message: "The model 'nope' does not exist",
        type: "invalid_request_error",
        param: "model",
        code: "model_not_found",
      },
    });
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("client-scoped: allowed alias answers; ACL-denied → 403; unknown stays 404 (existence ≠ permission)", async () => {
    const { logger } = fakeLogger();
    const clients: ClientConfig[] = [
      { name: "ci", apiKey: "sk-client-one", models: ["fast"] },
    ];
    const { app, upstreams } = await gateway([{ id: "alpha", models: [model("gpt-4o")] }], logger, { clients }, [
      aliasTo("fast", "alpha", "gpt-4o"),
      aliasTo("legacy", "alpha", "davinci"),
    ]);

    // allowed: the same entry the list serves this client
    const allowed = await app.request("/llm/v1/models/fast", {
      headers: { authorization: "Bearer sk-client-one" },
    });
    expect(allowed.status).toBe(200);
    const entryRaw = await allowed.text();
    const listRaw = await (
      await app.request("/llm/v1/models", { headers: { authorization: "Bearer sk-client-one" } })
    ).text();
    expect(listRaw).toContain(entryRaw);

    // configured but outside clients[].models → 403, param "model", no code
    const denied = await app.request("/llm/v1/models/legacy", {
      headers: { authorization: "Bearer sk-client-one" },
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: {
        message: "You are not allowed to use the model 'legacy'",
        type: "invalid_request_error",
        param: "model",
      },
    });

    // not configured at all → 404, not 403 — the 404 decision precedes the ACL
    const unknown = await app.request("/llm/v1/models/ghost", {
      headers: { authorization: "Bearer sk-client-one" },
    });
    expect(unknown.status).toBe(404);
    const body = (await unknown.json()) as { error: { code?: string } };
    expect(body.error.code).toBe("model_not_found");

    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* dispatch                                                            */
/* ------------------------------------------------------------------ */

describe("POST /llm/v1/chat/completions and /llm/v1/completions", () => {
  test("rewrites body.model to the selected route's model (the only transformation), relays headers minus credentials, response unchanged", async () => {
    const { logger } = fakeLogger();
    const upstreamBody = JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      choices: [{ message: { content: "hello" } }],
    });
    const respond: Responder = () =>
      new Response(upstreamBody, {
        status: 200,
        headers: { "content-type": "application/json", "x-upstream-marker": "yes" },
      });
    const { app, upstreams } = await gateway([{ id: "alpha", respond }], logger, {}, [
      aliasTo("fast", "alpha", "gpt-4o"),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("fast"));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-upstream-marker")).toBe("yes");
    expect(await response.text()).toBe(upstreamBody);

    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    const received = upstreams.get("alpha")?.received[0];
    if (received === undefined) throw new Error("upstream was not called");
    expect(received.path).toBe("chat/completions");
    expect(received.method).toBe("POST");
    const forwarded = await new Response(received.body).json();
    expect(forwarded).toEqual({ model: "gpt-4o", temperature: 0.5, stream: false });
    expect(received.headers["content-type"]).toBe("application/json");
    expect(received.headers["x-custom"]).toBe("keep-me");
    expect(received.headers["authorization"]).toBeUndefined();
  });

  test("trace forensics: shapes and hashes only — payload content never reaches the log stream", async () => {
    const { logger, lines } = fakeLogger();
    const respond: Responder = () => jsonResponse({ choices: [{ message: { content: "ok" } }] }, 200);
    const { app } = await gateway([{ id: "alpha", respond }], logger, {}, [aliasTo("fast", "alpha", "gpt-4o")]);

    const PAYLOAD = "NEVER-LOG-ME-9f3-secret-prompt-text";
    const body = JSON.stringify({
      model: "fast",
      stream: false,
      max_tokens: 512,
      messages: [
        { role: "system", content: `You are a test. ${PAYLOAD}` },
        { role: "user", content: `${PAYLOAD} user turn` },
      ],
      tools: [
        {
          type: "function",
          function: { name: "echo_tool", description: `A tool about ${PAYLOAD}`, parameters: { type: "object" } },
        },
      ],
    });
    const response = await app.request("/llm/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(response.status).toBe(200);
    void (await response.text());

    // The trace story exists: the accepted request's shape …
    const accepted = lines.filter((line) => line.msg === "dispatch — request accepted");
    expect(accepted).toHaveLength(1);
    const acceptedObj = (accepted[0]?.obj ?? {}) as Record<string, unknown>;
    expect(typeof acceptedObj.bodySha).toBe("string");
    expect(acceptedObj.messages).toBe(2);
    expect(acceptedObj.tools).toBe(1);
    expect(acceptedObj.toolNames).toEqual(["echo_tool"]);
    expect(acceptedObj.maxTokens).toBe(512);
    expect(acceptedObj.stream).toBe(false);
    // … and the attempt's outcome.
    const attempt = lines.filter((line) => line.msg === "upstream attempt completed");
    expect(attempt).toHaveLength(1);
    const attemptObj = (attempt[0]?.obj ?? {}) as Record<string, unknown>;
    expect(attemptObj.status).toBe(200);
    expect(attemptObj.upstreamBodyBytes).toBeGreaterThan(0);
    expect(typeof attemptObj.attemptMs).toBe("number");

    // Payload-freeness (SECURITY.md): no captured line carries prompt,
    // tool-description or completion content — at any level.
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain(PAYLOAD);
    expect(serialized).not.toContain("secret-prompt-text");
    // The response's own content is relayed to the client but never logged.
    expect(serialized).not.toContain('"content":"ok"');
  });

  test("legacy /llm/v1/completions forwards the completions upstream path", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger, {}, [
      aliasTo("davinci-legacy", "alpha", "davinci"),
    ]);

    const response = await app.request("/llm/v1/completions", completionRequest("davinci-legacy"));
    expect(response.status).toBe(200);
    const received = upstreams.get("alpha")?.received[0];
    if (received === undefined) throw new Error("upstream was not called");
    expect(received.path).toBe("completions");
    const forwarded = (await new Response(received.body).json()) as { model: string };
    expect(forwarded.model).toBe("davinci");
  });

  test("the route's model name is forwarded verbatim — whether the upstream knows it is the upstream's verdict", async () => {
    const { logger } = fakeLogger();
    const respond: Responder = () => jsonResponse({ error: { message: "no such model" } }, 404);
    const { app, upstreams } = await gateway([{ id: "alpha", respond }], logger, {}, [
      aliasTo("fast", "alpha", "does-not-exist"),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("fast"));
    expect(response.status).toBe(404); // relayed from the upstream, NOT model_not_found from the gateway
    const body = (await response.json()) as { error: { code?: string } };
    expect(body.error.code).toBeUndefined(); // upstream's own envelope, byte-for-byte semantics
    const received = upstreams.get("alpha")?.received[0];
    if (received === undefined) throw new Error("upstream was not called");
    const forwarded = (await new Response(received.body).json()) as { model: string };
    expect(forwarded.model).toBe("does-not-exist");
  });

  test("SSE streams pass through unbuffered: chunks arrive progressively, never end-loaded", async () => {
    const { logger } = fakeLogger();
    const encoder = new TextEncoder();
    const respond: Responder = () => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode("data: first\n\n"));
          await sleep(60);
          controller.enqueue(encoder.encode("data: second\n\n"));
          await sleep(60);
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const { app } = await gateway([{ id: "alpha", respond }], logger, {}, [
      aliasTo("fast", "alpha", "gpt-4o"),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("fast"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("no response body");
    const decoder = new TextDecoder();
    const arrivals: Array<{ at: number; text: string }> = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      arrivals.push({ at: performance.now(), text: decoder.decode(next.value) });
    }
    expect(arrivals.map((arrival) => arrival.text).join("")).toContain("data: [DONE]");
    expect(arrivals.length).toBeGreaterThanOrEqual(3);
    // the second chunk must not have been buffered until the stream ended
    const second = arrivals[1];
    const first = arrivals[0];
    if (second === undefined || first === undefined) throw new Error("missing chunks");
    expect(second.at - first.at).toBeGreaterThanOrEqual(40);
  });
});

/* ------------------------------------------------------------------ */
/* the canonical method table's JSON surface (ADR-019)                 */
/* ------------------------------------------------------------------ */

/**
 * `POST /llm/v1/{embeddings,moderations,images/generations,audio/speech,
 * responses,reasoning}` (ADR-019) — the canonical table's other JSON model-scoped
 * methods, dispatched through the same shared path as the completion
 * endpoints: alias resolution + the model rewrite per method, the ACL, the
 * gateway-side failure table (404/413/503), pre-first-byte failover, SSE
 * pass-through on /responses, and nothing mounted beyond the table.
 */
describe("POST /llm/v1/{embeddings,moderations,images/generations,audio/speech,responses,reasoning} (ADR-019)", () => {
  const methodCases = [
    { clientPath: "/llm/v1/embeddings", upstreamPath: "embeddings", alias: "embed", upstreamModel: "text-embed-3" },
    { clientPath: "/llm/v1/moderations", upstreamPath: "moderations", alias: "guard", upstreamModel: "omni-moderation-latest" },
    { clientPath: "/llm/v1/images/generations", upstreamPath: "images/generations", alias: "image", upstreamModel: "gpt-image-1" },
    { clientPath: "/llm/v1/audio/speech", upstreamPath: "audio/speech", alias: "voice", upstreamModel: "tts-1" },
    { clientPath: "/llm/v1/responses", upstreamPath: "responses", alias: "agent", upstreamModel: "gpt-responses" },
    { clientPath: "/llm/v1/reasoning", upstreamPath: "reasoning", alias: "reason", upstreamModel: "reasoner-x" },
  ] as const;

  test("each method resolves its alias, forwards the table's upstream path and rewrites body.model", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway(
      [{ id: "alpha" }],
      logger,
      {},
      methodCases.map((c) => aliasTo(c.alias, "alpha", c.upstreamModel)),
    );

    for (const [index, c] of methodCases.entries()) {
      const response = await app.request(c.clientPath, completionRequest(c.alias));
      expect(response.status).toBe(200);
      const received = upstreams.get("alpha")?.received[index];
      if (received === undefined) throw new Error(`upstream was not called for ${c.clientPath}`);
      expect(received.path).toBe(c.upstreamPath);
      expect(received.method).toBe("POST");
      const forwarded = await new Response(received.body).json();
      expect(forwarded).toEqual({ model: c.upstreamModel, temperature: 0.5, stream: false });
    }
  });

  test("the ACL answers 403 on every method — configured alias outside the client's models", async () => {
    const { logger } = fakeLogger();
    const clients: ClientConfig[] = [{ name: "ci", apiKey: "sk-client-one", models: ["held"] }];
    const { app, upstreams } = await gateway(
      [{ id: "alpha" }],
      logger,
      { clients },
      [
        aliasTo("held", "alpha", "held-model"),
        ...methodCases.map((c) => aliasTo(c.alias, "alpha", c.upstreamModel)),
      ],
    );

    // every case alias is configured but outside the client's ACL
    for (const c of methodCases) {
      const response = await app.request(c.clientPath, completionRequest(c.alias, "Bearer sk-client-one"));
      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: { param?: string; code?: string } };
      expect(body.error.param).toBe("model");
      expect(body.error.code).toBeUndefined();
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(0);

    // the one alias the client may address still forwards — on a method surface
    const allowed = await app.request("/llm/v1/embeddings", completionRequest("held", "Bearer sk-client-one"));
    expect(allowed.status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    expect(upstreams.get("alpha")?.received[0]?.path).toBe("embeddings");
    const forwarded = await new Response(upstreams.get("alpha")?.received[0]?.body).json();
    expect(forwarded).toEqual({ model: "held-model", temperature: 0.5, stream: false });
  });

  test("an unconfigured alias answers 404 model_not_found on every method — no upstream contact", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger, {}, [
      aliasTo("embed", "alpha", "text-embed-3"),
    ]);

    for (const c of methodCases) {
      const response = await app.request(c.clientPath, completionRequest("nope"));
      expect(response.status).toBe(404);
      const body = (await response.json()) as { error: { code?: string } };
      expect(body.error.code).toBe("model_not_found");
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("413 request_too_large under the same body cap on every method — no upstream contact", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger, {}, [
      aliasTo("embed", "alpha", "text-embed-3"),
    ]);

    for (const c of methodCases) {
      const response = await app.request(c.clientPath, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(DEFAULT_MAX_REQUEST_BODY_BYTES + 1) },
        body: JSON.stringify({ model: c.alias }),
      });
      expect(response.status).toBe(413);
      const body = (await response.json()) as { error: { code?: string } };
      expect(body.error.code).toBe("request_too_large");
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("503 upstream_unavailable when every route of the alias is open — the dispatch's shared table", async () => {
    const { logger } = fakeLogger();
    const respond: Responder = () => jsonResponse({ error: { message: "solo is down" } }, 500);
    const { app, upstreams } = await gateway(
      [{ id: "solo", respond }],
      logger,
      {},
      [{ alias: "embed", routes: [{ upstream: "solo", model: "text-embed-3" }], balance: { strategy: "round-robin" } }],
    );

    // The first requests relay the upstream's failure; the third opens the
    // route, and the next request is the 503 — answered without contact.
    for (let i = 1; i <= 3; i++) {
      const relayed = await app.request("/llm/v1/embeddings", completionRequest("embed"));
      expect(relayed.status).toBe(500);
      expect(upstreams.get("solo")?.received).toHaveLength(i);
    }
    const refused = await app.request("/llm/v1/embeddings", completionRequest("embed"));
    expect(refused.status).toBe(503);
    const body = (await refused.json()) as { error: { code?: string } };
    expect(body.error.code).toBe("upstream_unavailable");
    expect(upstreams.get("solo")?.received).toHaveLength(3);
  });

  test("a pre-first-byte failure fails over on a method surface — /llm/v1/responses answers from the healthy route", async () => {
    const { logger } = fakeLogger();
    const respond: Responder = () => jsonResponse({ error: { message: "alpha is down" } }, 500);
    const { app, upstreams } = await gateway(
      [
        { id: "alpha", respond },
        { id: "bravo" },
      ],
      logger,
      {},
      [
        {
          alias: "agent",
          routes: [
            { upstream: "alpha", model: "m-alpha" },
            { upstream: "bravo", model: "m-bravo" },
          ],
          balance: { strategy: "round-robin" },
        },
      ],
    );

    const response = await app.request("/llm/v1/responses", completionRequest("agent"));
    expect(response.status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    const bravoReceived = upstreams.get("bravo")?.received[0];
    if (bravoReceived === undefined) throw new Error("failover route was not called");
    expect(bravoReceived.path).toBe("responses");
    const forwarded = await new Response(bravoReceived.body).json();
    expect(forwarded).toEqual({ model: "m-bravo", temperature: 0.5, stream: false });
  });

  test("SSE streams pass through unbuffered on /llm/v1/responses", async () => {
    const { logger } = fakeLogger();
    const encoder = new TextEncoder();
    const respond: Responder = () => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode("event: response.created\n\n"));
          await sleep(60);
          controller.enqueue(encoder.encode("data: chunk\n\n"));
          await sleep(60);
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const { app } = await gateway([{ id: "alpha", respond }], logger, {}, [
      aliasTo("agent", "alpha", "gpt-responses"),
    ]);

    const response = await app.request("/llm/v1/responses", completionRequest("agent"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("no response body");
    const decoder = new TextDecoder();
    const arrivals: string[] = [];
    const stamps: number[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      arrivals.push(decoder.decode(next.value));
      stamps.push(performance.now());
    }
    expect(arrivals.join("")).toContain("data: [DONE]");
    expect(arrivals.length).toBeGreaterThanOrEqual(3);
    const first = stamps[0];
    const second = stamps[1];
    if (first === undefined || second === undefined) throw new Error("missing chunks");
    expect(second - first).toBeGreaterThanOrEqual(40);
  });

  test("nothing outside the table routes: the deferred group-C paths answer the envelope 404", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger, {}, [
      aliasTo("embed", "alpha", "text-embed-3"),
    ]);

    for (const deferred of [
      "/llm/v1/files",
      "/llm/v1/fine_tuning/jobs",
    ]) {
      const response = await app.request(deferred, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "embed" }),
      });
      expect(response.status).toBe(404);
      const body = (await response.json()) as { error: { type: string } };
      expect(body.error.type).toBe("invalid_request_error");
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* the canonical method table's multipart surface (ADR-019 D6)         */
/* ------------------------------------------------------------------ */

/**
 * `POST /llm/v1/{images/edits,images/variations,audio/transcriptions,
 * audio/translations}` (ADR-019 D6) — the canonical table's multipart
 * model-scoped methods, dispatched through the same shared path as the JSON
 * methods: the form is buffered whole under the cap, the `model` part is
 * rewritten per failover attempt and the form rebuilt at a fresh gateway
 * boundary, with every other part preserved byte-for-byte. Gateway-side
 * failure table (400/403/404/413) all answered before any upstream contact.
 */

/** A raw form builder — the tests control every byte (always CRLF framing). */
function buildForm(
  boundary: string,
  parts: Array<{ name: string; value: string | Uint8Array; filename?: string; contentType?: string }>,
): Buffer {
  const enc = (s: string): Buffer => Buffer.from(s, "utf8");
  const pieces: Buffer[] = [];
  for (const part of parts) {
    pieces.push(
      enc(`--${boundary}\r\n`),
      enc(`Content-Disposition: form-data; name="${part.name}"`),
      ...(part.filename !== undefined ? [enc(`; filename="${part.filename}"`)] : []),
      enc("\r\n"),
      ...(part.contentType !== undefined ? [enc(`Content-Type: ${part.contentType}\r\n`)] : []),
      enc("\r\n"),
      typeof part.value === "string" ? enc(part.value) : Buffer.from(part.value),
      enc("\r\n"),
    );
  }
  pieces.push(enc(`--${boundary}--\r\n`));
  return Buffer.concat(pieces);
}

describe("POST /llm/v1/{images/edits,images/variations,audio/transcriptions,audio/translations} multipart (ADR-019)", () => {
  const methodCases = [
    { clientPath: "/llm/v1/images/edits", upstreamPath: "images/edits", alias: "image-edit", upstreamModel: "gpt-image-1" },
    { clientPath: "/llm/v1/images/variations", upstreamPath: "images/variations", alias: "image-var", upstreamModel: "dall-e-2" },
    { clientPath: "/llm/v1/audio/transcriptions", upstreamPath: "audio/transcriptions", alias: "hear", upstreamModel: "whisper-1" },
    { clientPath: "/llm/v1/audio/translations", upstreamPath: "audio/translations", alias: "ear", upstreamModel: "whisper-large" },
  ] as const;

  /** The client-side boundary — the upstream must never see it again. */
  const CLIENT_BOUNDARY = "clientFormBoundary42";
  /** Binary payload carrying CRLF and `--` sequences a naive parser would choke on. */
  const FILE_BYTES = Uint8Array.from([0, 1, 2, 13, 10, 45, 45, 255, 254, 65, 200, 7]);
  /** A non-ASCII prompt part with embedded CRLFs. */
  const PROMPT = "décris l'image\r\nligne deux";

  /** The form the tests send: model + a binary file part + a textual prompt. */
  function formRequest(alias: string, authorization?: string): RequestInit {
    return {
      method: "POST",
      headers: {
        "content-type": `multipart/form-data; boundary=${CLIENT_BOUNDARY}`,
        accept: "application/json",
        ...(authorization === undefined ? {} : { authorization }),
      },
      body: buildForm(CLIENT_BOUNDARY, [
        { name: "model", value: alias },
        { name: "file", value: FILE_BYTES, filename: "clip.wav", contentType: "audio/wav" },
        { name: "prompt", value: PROMPT },
      ]),
    };
  }

  /** Parse what an upstream actually received — boundary and parts. */
  async function receivedForm(received: ProxyRequest): Promise<{ boundary: string; parts: MultipartPart[] }> {
    const bytes = Buffer.from(await new Response(received.body).arrayBuffer());
    const boundary = multipartBoundary(received.headers["content-type"]);
    if (boundary === undefined) throw new Error(`upstream content-type carries no boundary: ${received.headers["content-type"]}`);
    return { boundary, parts: parseMultipartBody(bytes, boundary) };
  }

  function partNamed(parts: MultipartPart[], name: string): MultipartPart {
    const part = findPart(parts, name);
    if (part === undefined) throw new Error(`the relayed form lost its "${name}" part`);
    return part;
  }

  test("each method resolves its alias, forwards the table's upstream path, rewrites the model part and rebuilds the boundary", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway(
      [{ id: "alpha" }],
      logger,
      {},
      methodCases.map((c) => aliasTo(c.alias, "alpha", c.upstreamModel)),
    );

    for (const [index, c] of methodCases.entries()) {
      const response = await app.request(c.clientPath, formRequest(c.alias));
      expect(response.status).toBe(200);
      const received = upstreams.get("alpha")?.received[index];
      if (received === undefined) throw new Error(`upstream was not called for ${c.clientPath}`);
      expect(received.path).toBe(c.upstreamPath);
      expect(received.method).toBe("POST");
      const { boundary, parts } = await receivedForm(received);
      // the model part carries the route's provider-native model
      expect(partText(partNamed(parts, "model"))).toBe(c.upstreamModel);
      // the file part rides byte-for-byte — binary bytes, CRLFs and all
      expect(Buffer.from(partNamed(parts, "file").value).equals(Buffer.from(FILE_BYTES))).toBe(true);
      expect(partNamed(parts, "file").filename).toBe("clip.wav");
      expect(partNamed(parts, "file").contentType).toBe("audio/wav");
      // the prompt part rides byte-for-byte, non-ASCII and embedded CRLFs intact
      expect(partText(partNamed(parts, "prompt"))).toBe(PROMPT);
      // the rebuilt form carries a fresh gateway boundary, never the client's
      expect(boundary).not.toBe(CLIENT_BOUNDARY);
      expect(received.headers["content-type"]).toBe(`multipart/form-data; boundary=${boundary}`);
    }
  });

  test("the ACL answers 403 on every method — configured alias outside the client's models, no upstream contact", async () => {
    const { logger } = fakeLogger();
    const clients: ClientConfig[] = [{ name: "ci", apiKey: "sk-client-one", models: ["held"] }];
    const { app, upstreams } = await gateway(
      [{ id: "alpha" }],
      logger,
      { clients },
      [
        aliasTo("held", "alpha", "held-model"),
        ...methodCases.map((c) => aliasTo(c.alias, "alpha", c.upstreamModel)),
      ],
    );

    for (const c of methodCases) {
      const response = await app.request(c.clientPath, formRequest(c.alias, "Bearer sk-client-one"));
      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: { param?: string; code?: string } };
      expect(body.error.param).toBe("model");
      expect(body.error.code).toBeUndefined();
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("an unconfigured alias answers 404 model_not_found on every method — no upstream contact", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger, {}, [
      aliasTo("hear", "alpha", "whisper-1"),
    ]);

    for (const c of methodCases) {
      const response = await app.request(c.clientPath, formRequest("nope"));
      expect(response.status).toBe(404);
      const body = (await response.json()) as { error: { code?: string } };
      expect(body.error.code).toBe("model_not_found");
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("413 request_too_large under the same cap on every method — ahead of any parse or upstream contact", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger, {}, [
      aliasTo("hear", "alpha", "whisper-1"),
    ]);

    for (const c of methodCases) {
      const response = await app.request(c.clientPath, {
        method: "POST",
        headers: {
          "content-type": `multipart/form-data; boundary=${CLIENT_BOUNDARY}`,
          "content-length": String(DEFAULT_MAX_REQUEST_BODY_BYTES + 1),
        },
        body: buildForm(CLIENT_BOUNDARY, [{ name: "model", value: c.alias }]),
      });
      expect(response.status).toBe(413);
      const body = (await response.json()) as { error: { code?: string } };
      expect(body.error.code).toBe("request_too_large");
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("malformed multipart answers the 400 envelope — no upstream contact", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger, {}, [
      aliasTo("hear", "alpha", "whisper-1"),
    ]);
    const path = "/llm/v1/audio/transcriptions";
    const cases: Array<{ name: string; init: RequestInit }> = [
      {
        name: "no multipart content-type",
        init: { method: "POST", headers: { "content-type": "application/json" }, body: buildForm(CLIENT_BOUNDARY, [{ name: "model", value: "hear" }]) },
      },
      {
        name: "multipart content-type without a boundary",
        init: {
          method: "POST",
          headers: { "content-type": "multipart/form-data" },
          body: buildForm(CLIENT_BOUNDARY, [{ name: "model", value: "hear" }]),
        },
      },
      {
        name: "truncated form — the closing boundary is missing",
        init: {
          method: "POST",
          headers: { "content-type": `multipart/form-data; boundary=${CLIENT_BOUNDARY}` },
          body: Buffer.from(`--${CLIENT_BOUNDARY}\r\nContent-Disposition: form-data; name="model"\r\n\r\nhear\r\n`, "utf8"),
        },
      },
      {
        name: "no model part",
        init: {
          method: "POST",
          headers: { "content-type": `multipart/form-data; boundary=${CLIENT_BOUNDARY}` },
          body: buildForm(CLIENT_BOUNDARY, [{ name: "prompt", value: "no model here" }]),
        },
      },
      {
        name: "an empty model part",
        init: {
          method: "POST",
          headers: { "content-type": `multipart/form-data; boundary=${CLIENT_BOUNDARY}` },
          body: buildForm(CLIENT_BOUNDARY, [{ name: "model", value: "" }]),
        },
      },
    ];
    for (const { init } of cases) {
      const response = await app.request(path, init);
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: { type: string; code?: string } };
      expect(body.error.type).toBe("invalid_request_error");
      expect(body.error.code).toBeUndefined();
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("failover rebuilds the form per attempt — each route sees its own model and a fresh boundary", async () => {
    const { logger } = fakeLogger();
    const respond: Responder = () => jsonResponse({ error: { message: "alpha is down" } }, 500);
    const { app, upstreams } = await gateway(
      [
        { id: "alpha", respond },
        { id: "bravo" },
      ],
      logger,
      {},
      [
        {
          alias: "hear",
          routes: [
            { upstream: "alpha", model: "whisper-alpha" },
            { upstream: "bravo", model: "whisper-bravo" },
          ],
          balance: { strategy: "round-robin" },
        },
      ],
    );

    const response = await app.request("/llm/v1/audio/transcriptions", formRequest("hear"));
    expect(response.status).toBe(200);
    const alpha = upstreams.get("alpha")?.received[0];
    const bravo = upstreams.get("bravo")?.received[0];
    if (alpha === undefined || bravo === undefined) throw new Error("both failover routes must see the attempt");
    const alphaForm = await receivedForm(alpha);
    const bravoForm = await receivedForm(bravo);
    // each attempt carries its own route's provider-native model
    expect(partText(partNamed(alphaForm.parts, "model"))).toBe("whisper-alpha");
    expect(partText(partNamed(bravoForm.parts, "model"))).toBe("whisper-bravo");
    // the binary part is byte-identical on every attempt
    expect(Buffer.from(partNamed(alphaForm.parts, "file").value).equals(Buffer.from(FILE_BYTES))).toBe(true);
    expect(Buffer.from(partNamed(bravoForm.parts, "file").value).equals(Buffer.from(FILE_BYTES))).toBe(true);
    // and each rebuild chose its own fresh gateway boundary — the client's
    // boundary never crosses, and no two attempts share one
    expect(alphaForm.boundary).not.toBe(CLIENT_BOUNDARY);
    expect(bravoForm.boundary).not.toBe(CLIENT_BOUNDARY);
    expect(alphaForm.boundary).not.toBe(bravoForm.boundary);
  });
});

/* ------------------------------------------------------------------ */
/* gateway-side failures — no upstream contact                         */
/* ------------------------------------------------------------------ */

describe("gateway-generated errors", () => {
  test("404 model_not_found for an unconfigured alias — upstream never called", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger, {}, [
      aliasTo("fast", "alpha", "gpt-4o"),
    ]);

    for (const bad of ["nope", "fast/suffixed", "FAST"]) {
      const response = await app.request("/llm/v1/chat/completions", completionRequest(bad));
      expect(response.status).toBe(404);
      const body = (await response.json()) as { error: Record<string, string> };
      expect(body.error.type).toBe("invalid_request_error");
      expect(body.error.param).toBe("model");
      expect(body.error.code).toBe("model_not_found");
      expect(body.error.message).toContain(bad);
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("403 for a configured alias the authenticated client is not allowed to address — upstream never called", async () => {
    const { logger } = fakeLogger();
    const clients: ClientConfig[] = [
      { name: "ci", apiKey: "sk-client-one", models: ["fast"] },
    ];
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger, { clients }, [
      aliasTo("fast", "alpha", "gpt-4o"),
      aliasTo("secret", "alpha", "gpt-4o-secret"),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("secret", "Bearer sk-client-one"));
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: Record<string, string> };
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.param).toBe("model");
    expect(body.error.message).toContain("secret");
    expect(upstreams.get("alpha")?.received).toHaveLength(0);

    // the same client reaches its own alias fine
    const allowed = await app.request("/llm/v1/chat/completions", completionRequest("fast", "Bearer sk-client-one"));
    expect(allowed.status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
  });

  test("403 distinguishes from 404: an unconfigured alias stays 404 even for an authenticated client", async () => {
    const { logger } = fakeLogger();
    const clients: ClientConfig[] = [
      { name: "ci", apiKey: "sk-client-one", models: ["fast"] },
    ];
    const { app } = await gateway([{ id: "alpha" }], logger, { clients }, [
      aliasTo("fast", "alpha", "gpt-4o"),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("nope", "Bearer sk-client-one"));
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: Record<string, string> };
    expect(body.error.code).toBe("model_not_found");
  });

  test("400 invalid_request_error (no code) for malformed JSON, non-object body, missing or non-string model", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger);

    const post = (raw: string): RequestInit => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    for (const raw of ["{not json", "[]", JSON.stringify({ temperature: 1 }), JSON.stringify({ model: 7 })]) {
      const response = await app.request("/llm/v1/chat/completions", post(raw));
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: Record<string, unknown> };
      expect(body.error.type).toBe("invalid_request_error");
      expect(body.error.code).toBeUndefined();
      expect(typeof body.error.message).toBe("string");
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("413 request_too_large when the body exceeds the gateway cap — no upstream contact", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }], logger);

    const response = await app.request("/llm/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(DEFAULT_MAX_REQUEST_BODY_BYTES + 1) },
      body: JSON.stringify({ model: "fast" }),
    });
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: Record<string, unknown> };
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.code).toBe("request_too_large");
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("413 honors the configured server.maxRequestBodyBytes, not just the default", async () => {
    const { logger } = fakeLogger();
    const entries: UpstreamConfig[] = [
      { type: "openai-compatible", id: "capped", baseUrl: "http://127.0.0.1:1/v1", apiKey: "sk-test" },
    ];
    const registry = await UpstreamRegistry.create(
      entries,
      { "openai-compatible": (entry, child) => new OpenAICompatibleUpstream(entry, child) },
      logger,
    );
    const app = createApp(
      registry,
      logger,
      redactedConfigView({
        server: { listen: "127.0.0.1:8080", maxRequestBodyBytes: 32 },
        logLevel: "info",
        upstreams: entries,
      }),
      { models: [aliasTo("fast", "capped", "gpt-4o")] },
    );

    // 40 declared bytes — over the configured 32-byte cap, far under the default
    const response = await app.request("/llm/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "40" },
      body: JSON.stringify({ model: "fast" }),
    });
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: Record<string, unknown> };
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.code).toBe("request_too_large");
  });

  test("502 upstream_error envelope relayed from a real upstream when the upstream answers non-JSON", async () => {
    const { logger } = fakeLogger();
    const upstream = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") return jsonResponse({ data: [] });
        return new Response("<html>gateway exploded</html>", {
          status: 500,
          headers: { "content-type": "text/html" },
        });
      },
    });
    try {
      const entries: UpstreamConfig[] = [
        {
          type: "openai-compatible",
          id: "real",
          baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
          apiKey: "sk-test",
        },
      ];
      const registry = await UpstreamRegistry.create(
        entries,
        { "openai-compatible": (entry, child) => new OpenAICompatibleUpstream(entry, child) },
        logger,
      );
      const app = createApp(registry, logger, redactedConfigView({ server: { listen: "127.0.0.1:8080", maxRequestBodyBytes: DEFAULT_MAX_REQUEST_BODY_BYTES }, logLevel: "info", models: [aliasTo("fast", "real", "gpt-4o")], upstreams: entries }), {
        models: [aliasTo("fast", "real", "gpt-4o")],
      });

      const response = await app.request("/llm/v1/chat/completions", completionRequest("fast"));
      expect(response.status).toBe(502);
      const body = (await response.json()) as { error: Record<string, unknown> };
      expect(body.error.type).toBe("api_error");
      expect(body.error.code).toBe("upstream_error");
    } finally {
      upstream.stop(true);
    }
  });

  test("504 upstream_timeout envelope relayed from a real upstream when the upstream is unreachable", async () => {
    const { logger } = fakeLogger();
    // port 1: nothing listens there — connect() degrades with a warning, per-request forward synthesizes 504
    const entries: UpstreamConfig[] = [
      { type: "openai-compatible", id: "dead", baseUrl: "http://127.0.0.1:1/v1", apiKey: "sk-test" },
    ];
    const registry = await UpstreamRegistry.create(
      entries,
      { "openai-compatible": (entry, child) => new OpenAICompatibleUpstream(entry, child) },
      logger,
    );
    const app = createApp(registry, logger, redactedConfigView({ server: { listen: "127.0.0.1:8080", maxRequestBodyBytes: DEFAULT_MAX_REQUEST_BODY_BYTES }, logLevel: "info", models: [aliasTo("dead-alias", "dead", "gpt-4o")], upstreams: entries }), {
      models: [aliasTo("dead-alias", "dead", "gpt-4o")],
    });

    const response = await app.request("/llm/v1/chat/completions", completionRequest("dead-alias"));
    expect(response.status).toBe(504);
    const body = (await response.json()) as { error: Record<string, unknown> };
    expect(body.error.type).toBe("api_error");
    expect(body.error.code).toBe("upstream_timeout");
    expect(body.error.message).toContain("unreachable");
  });

  test("an upstream contract violation (forward rejecting) becomes a mapped 502 envelope, logged at error level", async () => {
    const { logger, lines } = fakeLogger();
    const respond: Responder = () => {
      throw new Error("upstream contract violated");
    };
    const { app } = await gateway([{ id: "alpha", respond }], logger, {}, [
      aliasTo("fast", "alpha", "gpt-4o"),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("fast"));
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error: Record<string, unknown> };
    expect(body.error.type).toBe("api_error");
    expect(body.error.code).toBe("upstream_error");
    // the internal reason is logged, never leaked into the envelope
    expect(JSON.stringify(body)).not.toContain("contract violated");
    const errors = lines.filter((line) => line.level === "error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(errors[0]?.obj)).toContain("upstream contract violated");
  });
});

/* ------------------------------------------------------------------ */
/* load balancing (specs/domains/load-balancing.md)                    */
/* ------------------------------------------------------------------ */

describe("load balancing", () => {
  function multiAlias(routes: Array<{ upstream: string; model: string }>): ModelConfig {
    return { alias: "dual", routes, balance: { strategy: "round-robin" } };
  }

  test("a pre-first-byte failure fails over to the next route — the client sees the healthy route's answer", async () => {
    const { logger } = fakeLogger();
    const respond: Responder = () => jsonResponse({ error: { message: "alpha is down" } }, 500);
    const { app, upstreams } = await gateway(
      [
        { id: "alpha", respond },
        { id: "bravo" },
      ],
      logger,
      {},
      [multiAlias([{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
    );

    const response = await app.request("/llm/v1/chat/completions", completionRequest("dual"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { object: string };
    expect(body.object).toBe("chat.completion");
    // both routes were attempted, alpha first (config order)
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    const bravoReceived = upstreams.get("bravo")?.received[0];
    if (bravoReceived === undefined) throw new Error("failover route was not called");
    const forwarded = await new Response(bravoReceived.body).json();
    expect(forwarded).toEqual({ model: "m-bravo", temperature: 0.5, stream: false });
  });

  test("a relayed 429 fails over; a client-caused 4xx relays without failover", async () => {
    const { logger } = fakeLogger();
    const rated: Responder = () => jsonResponse({ error: { message: "rate limited" } }, 429);
    const { app, upstreams } = await gateway(
      [
        { id: "alpha", respond: rated },
        { id: "bravo" },
        { id: "charlie", respond: () => jsonResponse({ error: { message: "bad key" } }, 401) },
        { id: "delta" },
      ],
      logger,
      {},
      [
        multiAlias([{ upstream: "alpha", model: "m" }, { upstream: "bravo", model: "m" }]),
        { alias: "badreq", routes: [{ upstream: "charlie", model: "m" }, { upstream: "delta", model: "m" }], balance: { strategy: "round-robin" } },
      ],
    );

    const limited = await app.request("/llm/v1/chat/completions", completionRequest("dual"));
    expect(limited.status).toBe(200); // the 429 failed over to bravo
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    expect(upstreams.get("bravo")?.received).toHaveLength(1);

    const bad = await app.request("/llm/v1/chat/completions", completionRequest("badreq"));
    expect(bad.status).toBe(401); // relayed unchanged — the upstream's verdict
    expect(upstreams.get("charlie")?.received).toHaveLength(1);
    expect(upstreams.get("delta")?.received).toHaveLength(0); // no failover on a client-caused 4xx
  });

  test("a quota-429 burst never 503-blankets: every request reaches the upstreams, the alias stays servable", async () => {
    const { logger, lines } = fakeLogger();
    const rated: Responder = () =>
      jsonResponse({ error: { message: "free quota exhausted", code: "free_usage_limit" } }, 429);
    const { app, upstreams } = await gateway(
      [
        { id: "alpha", respond: rated },
        { id: "bravo", respond: rated },
        { id: "charlie", respond: rated },
      ],
      logger,
      {},
      [multiAlias([{ upstream: "alpha", model: "m" }, { upstream: "bravo", model: "m" }, { upstream: "charlie", model: "m" }])],
    );

    // A burst of conversations: each one fails over through all three
    // quota-dead routes and relays the last 429 — never a 503.
    for (let i = 0; i < 5; i++) {
      const response = await app.request("/llm/v1/chat/completions", completionRequest("dual"));
      expect(response.status).toBe(429);
      const body = (await response.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("free_usage_limit");
    }
    // Every route took contact on every request — nothing was skipped by a
    // health cooldown.
    expect(upstreams.get("alpha")?.received).toHaveLength(5);
    expect(upstreams.get("bravo")?.received).toHaveLength(5);
    expect(upstreams.get("charlie")?.received).toHaveLength(5);
    // No gateway-synthesized 503 line exists.
    expect(lines.some((line) => line.msg.includes("no healthy route"))).toBe(false);
  });

  test("after the failure threshold the route is skipped without contact until it recovers", async () => {
    const { logger } = fakeLogger();
    const respond: Responder = () => jsonResponse({ error: { message: "alpha is down" } }, 500);
    const { app, upstreams } = await gateway(
      [
        { id: "alpha", respond },
        { id: "bravo" },
      ],
      logger,
      {},
      [multiAlias([{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
    );

    // Three consecutive requests each fail on alpha first (failover to bravo
    // answers 200) — the third failure crosses the default threshold (3).
    for (let i = 0; i < 3; i++) {
      const response = await app.request("/llm/v1/chat/completions", completionRequest("dual"));
      expect(response.status).toBe(200);
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(3);
    expect(upstreams.get("bravo")?.received).toHaveLength(3);

    // From here selection skips alpha outright: bravo serves without alpha
    // being contacted again.
    const fourth = await app.request("/llm/v1/chat/completions", completionRequest("dual"));
    expect(fourth.status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(3);
    expect(upstreams.get("bravo")?.received).toHaveLength(4);
  });

  test("503 upstream_unavailable when every route of the alias is open — no upstream contact", async () => {
    const { logger } = fakeLogger();
    const respond: Responder = () => jsonResponse({ error: { message: "solo is down" } }, 500);
    const { app, upstreams } = await gateway(
      [{ id: "solo", respond }],
      logger,
      {},
      [{ alias: "solo-alias", routes: [{ upstream: "solo", model: "m" }], balance: { strategy: "round-robin" } }],
    );

    // The first requests relay the upstream's failure (single route: failover
    // exhausts immediately); the third opens the route.
    for (let i = 1; i <= 3; i++) {
      const response = await app.request("/llm/v1/chat/completions", completionRequest("solo-alias"));
      expect(response.status).toBe(500);
      expect(upstreams.get("solo")?.received).toHaveLength(i);
    }

    const refused = await app.request("/llm/v1/chat/completions", completionRequest("solo-alias"));
    expect(refused.status).toBe(503);
    const body = (await refused.json()) as { error: { type: string; code: string; message: string } };
    expect(body.error.type).toBe("api_error");
    expect(body.error.code).toBe("upstream_unavailable");
    expect(body.error.message).toContain("solo-alias");
    expect(upstreams.get("solo")?.received).toHaveLength(3); // refused without contact
  });

  test("no failover once streaming started — a truncated stream relays as received", async () => {
    const { logger } = fakeLogger();
    const encoder = new TextEncoder();
    const streamer: Responder = () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("data: first\n\n"));
          controller.close(); // stream starts, then dies without [DONE]
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const { app, upstreams } = await gateway(
      [
        { id: "alpha", respond: streamer },
        { id: "bravo" },
      ],
      logger,
      {},
      [multiAlias([{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
    );

    const response = await app.request("/llm/v1/chat/completions", completionRequest("dual"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    expect(text).toContain("data: first");
    expect(text).not.toContain("[DONE]");
    // the 200 counted as a healthy attempt: the failover sibling was never contacted
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    expect(upstreams.get("bravo")?.received).toHaveLength(0);
  });

  test("exhausted failover relays the last upstream failure unchanged", async () => {
    const { logger } = fakeLogger();
    const respond: Responder = () => jsonResponse({ error: { message: "no capacity" } }, 503);
    const { app, upstreams } = await gateway(
      [
        { id: "alpha", respond },
        { id: "bravo", respond },
      ],
      logger,
      {},
      [multiAlias([{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }])],
    );

    const response = await app.request("/llm/v1/chat/completions", completionRequest("dual"));
    expect(response.status).toBe(503); // the upstream's own 503, relayed byte-for-byte
    const body = (await response.json()) as { error: Record<string, unknown> };
    expect(body.error.message).toBe("no capacity"); // NOT the gateway envelope
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    expect(upstreams.get("bravo")?.received).toHaveLength(1);
  });
});

describe("session affinity (ADR-009)", () => {
  function dualAlias(): ModelConfig {
    return {
      alias: "dual",
      routes: [{ upstream: "alpha", model: "m-alpha" }, { upstream: "bravo", model: "m-bravo" }],
      balance: { strategy: "round-robin" },
    };
  }

  test("the same X-Session-Id lands on one healthy route across requests; other sessions follow the rotation", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }, { id: "bravo" }], logger, {}, [dualAlias()]);

    for (let i = 0; i < 3; i++) {
      const response = await app.request(
        "/llm/v1/chat/completions",
        completionRequest("dual", undefined, { "x-session-id": "sess-1" }),
      );
      expect(response.status).toBe(200);
    }
    expect(upstreams.get("alpha")?.received).toHaveLength(3); // stuck to the first route it was served by
    expect(upstreams.get("bravo")?.received).toHaveLength(0);

    const other = await app.request(
      "/llm/v1/chat/completions",
      completionRequest("dual", undefined, { "x-session-id": "sess-2" }),
    );
    expect(other.status).toBe(200);
    expect(upstreams.get("bravo")?.received).toHaveLength(1); // an unbound session follows the schedule
    expect(upstreams.get("alpha")?.received).toHaveLength(3);

    await app.request("/llm/v1/chat/completions", completionRequest("dual", undefined, { "x-session-id": "sess-1" }));
    expect(upstreams.get("alpha")?.received).toHaveLength(4); // sess-1 still stuck
    expect(upstreams.get("bravo")?.received).toHaveLength(1);
  });

  test("the user field binds when no header is present; the header wins when both are given", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }, { id: "bravo" }], logger, {}, [dualAlias()]);
    const post = (body: object, headers: Record<string, string> = {}) =>
      app.request("/llm/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...headers },
        body: JSON.stringify(body),
      });

    await post({ model: "dual", user: "u-9" }); // unbound: rotation picks alpha, binds (dual, "u-9")
    await post({ model: "dual", user: "u-9" }); // affinity: alpha again
    await post({ model: "dual", user: "u-9" }, { "x-session-id": "sess-H" }); // header wins: unbound → rotation → bravo
    await post({ model: "dual" }, { "x-session-id": "sess-H" }); // header-only session: stuck to bravo
    await post({ model: "dual", user: "u-9" }); // the user binding survived: alpha

    expect(upstreams.get("alpha")?.received).toHaveLength(3);
    expect(upstreams.get("bravo")?.received).toHaveLength(2);
  });

  test("a pre-first-byte failure releases the binding — the session migrates with failover", async () => {
    const { logger } = fakeLogger();
    const respond: Responder = () => jsonResponse({ error: { message: "alpha is down" } }, 500);
    const { app, upstreams } = await gateway(
      [{ id: "alpha", respond }, { id: "bravo" }],
      logger,
      {},
      [dualAlias()],
    );

    const first = await app.request(
      "/llm/v1/chat/completions",
      completionRequest("dual", undefined, { "x-session-id": "sess-1" }),
    );
    expect(first.status).toBe(200); // alpha failed 500 pre-first-byte → failover served by bravo
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    expect(upstreams.get("bravo")?.received).toHaveLength(1);

    const second = await app.request(
      "/llm/v1/chat/completions",
      completionRequest("dual", undefined, { "x-session-id": "sess-1" }),
    );
    expect(second.status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(1); // the session moved: alpha is not retried first
    expect(upstreams.get("bravo")?.received).toHaveLength(2);
  });

  /**
   * A synthesized `504 upstream_connection_error` (the socket died before
   * the first byte) is a pre-first-byte failure like any other: it fails
   * over immediately, health-recorded, and a session-bound pick migrates
   * (the 2026-12-24 live-bisect shape, without the same-session retry).
   */
  const resetEnvelope = (): Response =>
    jsonResponse(
      {
        error: {
          message: 'upstream "test" is unreachable: ECONNRESET: The socket connection was closed unexpectedly',
          type: "api_error",
          code: "upstream_connection_error",
        },
      },
      504,
    );

  test("a connection error on the bound route fails over immediately — the session migrates", async () => {
    const { logger } = fakeLogger();
    let alphaCalls = 0;
    const { app, upstreams } = await gateway(
      [
        {
          id: "alpha",
          respond: () => {
            alphaCalls += 1;
            // Turn 1 serves and binds; turn 2 (bound) dies before the
            // first byte with the provider's reset envelope.
            return alphaCalls === 2 ? resetEnvelope() : jsonResponse({ object: "chat.completion" });
          },
        },
        { id: "bravo" },
      ],
      logger,
      {},
      [dualAlias()],
    );

    const first = await app.request(
      "/llm/v1/chat/completions",
      completionRequest("dual", undefined, { "x-session-id": "sess-move" }),
    );
    expect(first.status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(1);

    // Turn 2 rides the binding; alpha resets → straight failover, bravo
    // serves, the binding moves with the session.
    const second = await app.request(
      "/llm/v1/chat/completions",
      completionRequest("dual", undefined, { "x-session-id": "sess-move" }),
    );
    expect(second.status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(2);
    expect(upstreams.get("bravo")?.received).toHaveLength(1);

    // The session now lives on bravo — alpha is not retried first.
    const third = await app.request(
      "/llm/v1/chat/completions",
      completionRequest("dual", undefined, { "x-session-id": "sess-move" }),
    );
    expect(third.status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(2);
    expect(upstreams.get("bravo")?.received).toHaveLength(2);
  });

  test("a connection error on a rotation pick fails over immediately — no same-route retry", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway(
      [{ id: "alpha", respond: () => resetEnvelope() }, { id: "bravo" }],
      logger,
      {},
      [dualAlias()],
    );

    const response = await app.request(
      "/llm/v1/chat/completions",
      completionRequest("dual", undefined, { "x-session-id": "sess-rotate" }),
    );
    expect(response.status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(1); // one attempt, straight failover
    expect(upstreams.get("bravo")?.received).toHaveLength(1);
  });

  test("no key — the pure balancer choice, one request per route", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }, { id: "bravo" }], logger, {}, [dualAlias()]);

    await app.request("/llm/v1/chat/completions", completionRequest("dual"));
    await app.request("/llm/v1/chat/completions", completionRequest("dual"));
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    expect(upstreams.get("bravo")?.received).toHaveLength(1);
  });

  /**
   * The conversation-derived key (ADR-009 + src/gateway/conversation-key.ts):
   * a chat request without `X-Session-Id` and without `user` derives its
   * affinity key from the `messages` history — the rolling-chain key of the
   * full input, probed against the minus-2/-3/-4 continuation candidates a
   * grown conversation's predecessor turn stored its binding under. Plain
   * dialog turns grow by +2 messages (assistant reply + next user message),
   * so the minus-2 candidate carries them.
   */
  test("a two-turn chat dialog sticks to one route on the derived key alone — no header, no user", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }, { id: "bravo" }], logger, {}, [dualAlias()]);
    const post = (messages: unknown[]) =>
      app.request("/llm/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ model: "dual", messages }),
      });
    const turn1 = [{ role: "user", content: "hi" }];
    const turn2 = [...turn1, { role: "assistant", content: "hello" }, { role: "user", content: "again" }];
    const turn3 = [
      ...turn2,
      { role: "assistant", content: "sure" },
      { role: "user", content: "more" },
    ];

    expect((await post(turn1)).status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(1); // unbound rotation: alpha
    expect((await post(turn2)).status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(2); // minus-2 candidate finds turn 1's binding
    expect((await post(turn3)).status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(3); // turn 3's minus-2 finds turn 2's binding
    expect(upstreams.get("bravo")?.received).toHaveLength(0); // plain RR would have rotated every request
  });

  test("a pre-first-byte failure migrates the derived session — the next dialog turn lands on the new route", async () => {
    const { logger } = fakeLogger();
    const respond: Responder = () => jsonResponse({ error: { message: "alpha is down" } }, 500);
    const { app, upstreams } = await gateway(
      [{ id: "alpha", respond }, { id: "bravo" }],
      logger,
      {},
      [dualAlias()],
    );
    const post = (messages: unknown[]) =>
      app.request("/llm/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ model: "dual", messages }),
      });

    const first = await post([{ role: "user", content: "hi" }]);
    expect(first.status).toBe(200); // alpha failed pre-first-byte → failover answered from bravo
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    expect(upstreams.get("bravo")?.received).toHaveLength(1);

    // The next turn derives turn 1's key — re-bound to bravo by the
    // failover landing — and sticks there: the session moved for good.
    const second = await post([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "again" },
    ]);
    expect(second.status).toBe(200);
    expect(upstreams.get("alpha")?.received).toHaveLength(1);
    expect(upstreams.get("bravo")?.received).toHaveLength(2);
  });

  test("an explicit user field or X-Session-Id outranks the derived conversation key", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }, { id: "bravo" }], logger, {}, [dualAlias()]);
    const post = (body: object, headers: Record<string, string> = {}) =>
      app.request("/llm/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const turn1 = [{ role: "user", content: "hi" }];
    const turn2 = [...turn1, { role: "assistant", content: "hello" }, { role: "user", content: "again" }];
    const turn3 = [
      ...turn2,
      { role: "assistant", content: "sure" },
      { role: "user", content: "more" },
    ];

    await post({ model: "dual", messages: turn1 }); // derived key → rotation → alpha, binds it
    expect(upstreams.get("alpha")?.received).toHaveLength(1);

    // The same dialog WITH a user field: the explicit key suppresses the
    // derivation — its minus-2 candidate would have hit alpha — so the
    // unbound user session follows the rotation to bravo.
    await post({ model: "dual", user: "u-1", messages: turn2 });
    expect(upstreams.get("bravo")?.received).toHaveLength(1);
    expect(upstreams.get("alpha")?.received).toHaveLength(1);

    // Without any explicit key the derivation is alive again: alpha.
    await post({ model: "dual", messages: turn2 });
    expect(upstreams.get("alpha")?.received).toHaveLength(2);

    await post({ model: "dual", messages: turn2 }, { "x-session-id": "sess-H" }); // header session → rotation → bravo
    // Even when the derivation would point at alpha (turn 2's key is bound
    // there), the header session stays on its own bound route.
    await post({ model: "dual", messages: turn3 }, { "x-session-id": "sess-H" });
    expect(upstreams.get("bravo")?.received).toHaveLength(3);
    expect(upstreams.get("alpha")?.received).toHaveLength(2);
  });

  test("a broken `messages` body derives nothing — clean rotation, no 4xx", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }, { id: "bravo" }], logger, {}, [dualAlias()]);
    const post = (messages: unknown) =>
      app.request("/llm/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ model: "dual", messages }),
      });

    expect((await post("not-an-array")).status).toBe(200);
    expect((await post([])).status).toBe(200); // empty conversation — nothing to derive
    expect((await post("not-an-array")).status).toBe(200); // still keyless: pure rotation
    expect(upstreams.get("alpha")?.received).toHaveLength(2);
    expect(upstreams.get("bravo")?.received).toHaveLength(1); // no affinity: the requests alternated
  });

  test("an identical repeated turn does not migrate the derived session", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha" }, { id: "bravo" }], logger, {}, [dualAlias()]);
    const post = (messages: unknown[]) =>
      app.request("/llm/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ model: "dual", messages }),
      });
    const turn1 = [{ role: "user", content: "hi" }];
    const turn2 = [...turn1, { role: "assistant", content: "hello" }, { role: "user", content: "again" }];

    await post(turn1); // rotation → alpha, binds the derived key
    await post(turn1); // identical repeat: the canonical key is bound → alpha again
    await post(turn2); // continuation: the minus-2 candidate finds alpha
    await post(turn2); // identical repeat: the canonical key is bound → alpha again
    expect(upstreams.get("alpha")?.received).toHaveLength(4);
    expect(upstreams.get("bravo")?.received).toHaveLength(0); // plain RR would have served two of these
  });
});

/* ------------------------------------------------------------------ */
/* management surface                                                  */
/* ------------------------------------------------------------------ */

describe("GET /api/status", () => {
  test("the health probe: the fixed ok literal, anonymous without the session gate", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger);

    const response = await app.request("/api/status");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as { status: string; authenticated: boolean };
    // exact contract shape (specs/contracts/gateway-management.md): the
    // probe carries the fixed literal plus the session bit — no inventory
    expect(body).toEqual({ status: "ok", authenticated: false });
    // probe outcomes and the route inventory are startup log lines, never
    // body material: the retired sections stay absent
    expect(JSON.stringify(body)).not.toContain("upstreams");
    expect(JSON.stringify(body)).not.toContain("routes");
    expect(JSON.stringify(body)).not.toContain("meta");
  });

  test("always 200 even when a probe failed — the failure is a log line, the HTTP answer is unaffected", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway(
      [
        { id: "alpha", models: [model("gpt-4o")] },
        { id: "dead", connectError: new Error("connection refused") },
      ],
      logger,
    );

    const response = await app.request("/api/status");
    expect(response.status).toBe(200);
    expect((await response.json()) as { status: string; authenticated: boolean }).toEqual({
      status: "ok",
      authenticated: false,
    });
  });

  test("behind the session gate a valid session reads authenticated: true", async () => {
    // app.ts mounts the probe with the auth-enabled flag: the gate admits
    // only valid sessions, so reaching the handler proves the session — the
    // SPA's Log out control survives reloads on this bit.
    const password = "status-probe-fixture-password";
    const passwordHash = Bun.password.hashSync(password, { algorithm: "argon2id" });
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, {
      auth: { enabled: true, user: "admin", passwordHash },
    });

    // without a session the gate answers first
    const gated = await app.request("/api/status");
    expect(gated.status).toBe(401);

    const login = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: "admin", password }),
    });
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const admitted = await app.request("/api/status", { headers: { cookie } });
    expect(admitted.status).toBe(200);
    expect((await admitted.json()) as { status: string; authenticated: boolean }).toEqual({
      status: "ok",
      authenticated: true,
    });
  });
});

describe("retired management routes", () => {
  test("/api/configuration and the discovery mounts are gone — every method answers the envelope 404", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger);

    const removed: Array<{ path: string; init?: RequestInit }> = [
      { path: "/api/configuration" },
      { path: "/api/discovery" },
      { path: "/api/discovery", init: { method: "POST" } },
      { path: "/api/discovery/upstream/alpha", init: { method: "POST" } },
      { path: "/api/discovery/alias/fast", init: { method: "POST" } },
      { path: "/api/upstreams/alpha/discover" },
      { path: "/api/upstreams/alpha/discover", init: { method: "POST" } },
    ];
    for (const { path, init } of removed) {
      const response = await app.request(path, { ...init, headers: { ...(init?.headers ?? {}) } });
      expect(response.status, path).toBe(404);
      expect(response.headers.get("content-type"), path).toContain("application/json");
      const body = (await response.json()) as { error: { message: string; type: string } };
      expect(body.error.type, path).toBe("invalid_request_error");
      expect(body.error.message, path).toContain(path);
    }
  });
});

/* ------------------------------------------------------------------ */
/* UI namespace — root redirect + /ui/* serving (ADR-005)              */
/* ------------------------------------------------------------------ */

/** Distinctive fixture contents — index equality proves the SPA shell. */
const UI_INDEX_HTML = "<!doctype html><title>ui fixture</title>SPA-shell-marker";
const UI_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';

/** Absolute fixture dirs: serveStatic joins any root verbatim (node:path). */
const UI_DIST_FIXTURE = join(import.meta.dir, "..", "..", "web", "dist-fixture");
const UI_DIST_ABSENT = join(import.meta.dir, "..", "..", "web", "dist-absent-fixture");
/** Exists but carries no index.html — the SPA fallback's missing-document path. */
const UI_DIST_EMPTY = join(import.meta.dir, "..", "..", "web", "dist-empty-fixture");

describe("docs namespace: GET /docs and GET /docs/openapi.json", () => {
  /**
   * The build-time artifact (`bun run apidocs`) served through the app via
   * the openApiDocPath option — production reads dist/openapi.json the same
   * way. The fixture lives under web/ next to the UI fixture dirs (distinct
   * from openapi.test.ts's: the files may run concurrently).
   */
  const DOCS_FIXTURE_DIR = join(import.meta.dir, "..", "..", "web", "docs-fixture-app");
  const DOCS_FIXTURE_DOC = join(DOCS_FIXTURE_DIR, "openapi.json");
  const DOCS_ABSENT_DOC = join(DOCS_FIXTURE_DIR, "absent.json");

  beforeAll(async () => {
    await writeOpenApiArtifact(DOCS_FIXTURE_DOC);
  });
  afterAll(() => {
    rmSync(DOCS_FIXTURE_DIR, { recursive: true, force: true });
  });

  /**
   * The twenty-five operation paths the artifact always describes — the document
   * is deployment-independent: the auth actions belong to the interface
   * whether or not a given deployment enables the session gate (`:id`/
   * `:alias`/`:name` render as `{id}`/`{alias}`/`{name}` in the OpenAPI
   * document).
   */
  const DESCRIBED_PATHS = [
    "/llm/v1/models",
    "/llm/v1/models/{alias}",
    "/llm/v1/chat/completions",
    "/llm/v1/completions",
    "/llm/v1/embeddings",
    "/llm/v1/moderations",
    "/llm/v1/images/generations",
    "/llm/v1/audio/speech",
    "/llm/v1/responses",
    "/llm/v1/reasoning",
    "/llm/v1/images/edits",
    "/llm/v1/images/variations",
    "/llm/v1/audio/transcriptions",
    "/llm/v1/audio/translations",
    "/api/status",
    "/api/upstreams",
    "/api/upstreams/{id}",
    "/api/upstreams/{id}/models",
    "/api/tls-fingerprint",
    "/api/models",
    "/api/models/{alias}",
    "/api/clients",
    "/api/clients/{name}",
    "/api/login",
    "/api/logout",
  ];

  test("GET /docs answers 200 text/html — the shell referencing the document route", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, { openApiDocPath: DOCS_FIXTURE_DOC });
    const response = await app.request("/docs");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=UTF-8");
    const html = await response.text();
    expect(html).toContain("/docs/openapi.json");
    expect(html).toContain("swagger-ui-bundle.js");
  });

  test("GET /docs/openapi.json serves the artifact — 200 application/json, OpenAPI 3.x, no upstream contact", async () => {
    const { logger } = fakeLogger();
    const { app, upstreams } = await gateway([{ id: "alpha", models: [model("gpt-4o")] }], logger, {
      openApiDocPath: DOCS_FIXTURE_DOC,
    }, [
      aliasTo("fast", "alpha", "gpt-4o"),
    ]);
    const response = await app.request("/docs/openapi.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const document = (await response.json()) as {
      openapi: string;
      info: { title: string };
      paths: Record<string, unknown>;
    };
    expect(document.openapi).toMatch(/^3\./);
    expect(document.info.title).toBe("llm-gateway");
    // The artifact describes the full interface — all twenty-four operations,
    // independent of this deployment's auth block: a static document is
    // deployment-independent, and the auth actions' own descriptions state
    // the auth.enabled condition.
    expect(Object.keys(document.paths).sort()).toEqual([...DESCRIBED_PATHS].sort());
    // Serving reads a file — no upstream contact happens.
    expect(upstreams.get("alpha")?.received).toHaveLength(0);
  });

  test("auth enabled: both docs routes answer 200 without a session — the namespace sits outside every gate prefix", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, {
      auth: { enabled: true, user: "admin", passwordHash: "synthetic-fixture-hash-not-a-real-credential" },
      openApiDocPath: DOCS_FIXTURE_DOC,
    });
    // The gate itself is active in this fixture: a gated sibling answers
    // 401 without a cookie, while the docs namespace answers 200.
    const gated = await app.request("/api/status");
    expect(gated.status).toBe(401);

    const html = await app.request("/docs");
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toContain("text/html");

    const document = await app.request("/docs/openapi.json");
    expect(document.status).toBe(200);
    expect(document.headers.get("content-type")).toContain("application/json");
    // With the auth gate mounted the document gains the auth actions.
    // The document is deployment-independent: the auth actions are
    // described exactly as with the gate off — what this fixture proves is
    // that the docs namespace passes the live gate untouched.
    const body = (await document.json()) as { paths: Record<string, unknown> };
    expect(body.paths["/api/login"]).toBeDefined();
    expect(body.paths["/api/logout"]).toBeDefined();
  });

  test("a missing artifact answers the envelope 404 with the regenerate hint — the server never generates", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, { openApiDocPath: DOCS_ABSENT_DOC });
    const response = await app.request("/docs/openapi.json");
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as { error: { message: string; type: string } };
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toContain("bun run apidocs");
  });

  test("unknown /docs/* paths are not mounted — the envelope 404 fallthrough", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, { openApiDocPath: DOCS_FIXTURE_DOC });
    const response = await app.request("/docs/ui-bundle.js");
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { type: string; code?: string } };
    expect(body.error.type).toBe("invalid_request_error");
  });
});

describe("UI namespace (ADR-005): GET / redirect and /ui/* serving", () => {
  beforeAll(() => {
    mkdirSync(UI_DIST_FIXTURE, { recursive: true });
    writeFileSync(join(UI_DIST_FIXTURE, "index.html"), UI_INDEX_HTML);
    writeFileSync(join(UI_DIST_FIXTURE, "icon.svg"), UI_ICON_SVG);
    mkdirSync(UI_DIST_EMPTY, { recursive: true });
  });
  afterAll(() => {
    rmSync(UI_DIST_FIXTURE, { recursive: true, force: true });
    rmSync(UI_DIST_EMPTY, { recursive: true, force: true });
  });

  /** Assert the OpenAI error envelope shape and hand back the body. */
  async function expectEnvelope(response: Response): Promise<{ error: Record<string, unknown> }> {
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as { error: Record<string, unknown> };
    expect(body.error.type).toBe("invalid_request_error");
    return body;
  }

  test("GET / answers 302 -> /ui, with and without the build output", async () => {
    const { logger } = fakeLogger();
    const served = await gateway([{ id: "alpha" }], logger, { webDistDir: UI_DIST_FIXTURE });
    const redirect = await served.app.request("/");
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/ui");

    const absent = await gateway([{ id: "alpha" }], logger, { webDistDir: UI_DIST_ABSENT });
    const bare = await absent.app.request("/");
    expect(bare.status).toBe(302);
    expect(bare.headers.get("location")).toBe("/ui");
  });

  test("GET /ui serves the SPA document from the build output", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, { webDistDir: UI_DIST_FIXTURE });

    const response = await app.request("/ui");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toBe(UI_INDEX_HTML);
  });

  test("deep /ui/* routes serve index.html — React owns everything beyond /ui", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, { webDistDir: UI_DIST_FIXTURE });

    for (const path of ["/ui/status", "/ui/stats", "/ui/admin/upstreams"]) {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(await response.text()).toBe(UI_INDEX_HTML);
    }
    // HEAD falls back the same way GET does.
    const head = await app.request("/ui/status", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("text/html");
  });

  test("a build output whose index.html vanished since startup answers plain-text 404 — no envelope, no 502", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, { webDistDir: UI_DIST_EMPTY });

    const response = await app.request("/ui/status");
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).toContain("SPA document unavailable");
  });

  test("existing assets are served from the build output", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, { webDistDir: UI_DIST_FIXTURE });

    const response = await app.request("/ui/icon.svg");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("image/svg");
    expect(await response.text()).toBe(UI_ICON_SVG);
  });

  test("unmatched paths outside /ui keep the envelope — even with the build output present", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, { webDistDir: UI_DIST_FIXTURE });

    for (const path of ["/llm/v1/nope", "/api/nope", "/v2/models", "/nope"]) {
      const response = await app.request(path);
      expect(response.status).toBe(404);
      await expectEnvelope(response);
    }
  });

  test("non-GET/HEAD requests under /ui/* keep the envelope 404", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, { webDistDir: UI_DIST_FIXTURE });

    const response = await app.request("/ui/status", { method: "POST" });
    expect(response.status).toBe(404);
    await expectEnvelope(response);
  });

  test("without the build output, /ui/* is not served: envelope 404", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger, { webDistDir: UI_DIST_ABSENT });

    for (const path of ["/ui", "/ui/status"]) {
      const response = await app.request(path);
      expect(response.status).toBe(404);
      await expectEnvelope(response);
    }
  });
});

/* ------------------------------------------------------------------ */
/* cross-cutting: logging, auth order, unmatched routes                */
/* ------------------------------------------------------------------ */

describe("cross-cutting middleware", () => {
  test("every request produces at least one log line, incl. method, path, status", async () => {
    const { logger, lines } = fakeLogger();
    const { app } = await gateway([{ id: "alpha", models: [model("gpt-4o")] }], logger, {}, [
      aliasTo("fast", "alpha", "gpt-4o"),
    ]);

    await app.request("/llm/v1/models");
    await app.request("/llm/v1/chat/completions", completionRequest("fast"));
    await app.request("/llm/v1/chat/completions", completionRequest("bad-model"));
    await app.request("/nope");

    for (const path of ["/llm/v1/models", "/llm/v1/chat/completions", "/nope"]) {
      const forPath = lines.filter(
        (line) => line.level === "debug" && (line.obj as { path?: string }).path === path,
      );
      expect(forPath.length).toBeGreaterThanOrEqual(1);
    }
    const dispatch = lines.find(
      (line) => (line.obj as { path?: string; upstreamId?: string })?.upstreamId === "alpha",
    );
    expect(dispatch).toBeDefined();
  });

  test("the auth stage runs before routing — its trace line appears even for unmatched routes", async () => {
    const { logger, lines } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger);

    const response = await app.request("/nope");
    expect(response.status).toBe(404);
    const authLines = lines.filter((line) => line.msg.includes("auth stage"));
    expect(authLines.length).toBe(1);
    expect((authLines[0]?.obj as { path?: string }).path).toBe("/nope");
    expect(typeof (authLines[0]?.obj as { requestId?: string }).requestId).toBe("string");
  });

  test("per-request correlation: one requestId joins the request log and the dispatch lines", async () => {
    const { logger, lines } = fakeLogger();
    const { app } = await gateway(
      [{ id: "alpha", models: [model("gpt-4o")] }, { id: "beta", models: [model("gpt-4o")] }],
      logger,
      {},
      [aliasTo("fast", "alpha", "gpt-4o"), aliasTo("fast", "beta", "gpt-4o")],
    );

    // Two requests to the same alias: their ids must differ.
    await app.request("/llm/v1/chat/completions", completionRequest("fast"));
    await app.request("/llm/v1/chat/completions", completionRequest("fast"));

    const handled = lines.filter((line) => line.msg === "request handled");
    expect(handled.length).toBe(2);
    const ids = handled.map((line) => (line.obj as { requestId?: string }).requestId);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(ids).size).toBe(2);

    // Each request's dispatch line (alias resolved) carries that request's id.
    for (const id of ids) {
      const dispatch = lines.find(
        (line) =>
          line.msg.includes("alias resolved") &&
          line.bindings.requestId === id,
      );
      expect(dispatch).toBeDefined();
    }

    // And the id is the only correlation key: no payload byte rides with it.
    const dispatchObjs = lines
      .filter((line) => line.msg.includes("alias resolved"))
      .map((line) => ({ ...line.bindings, ...(line.obj as Record<string, unknown>) }));
    for (const obj of dispatchObjs) {
      expect(Object.keys(obj)).toContain("requestId");
      expect(Object.keys(obj)).not.toContain("messages");
      expect(JSON.stringify(obj)).not.toContain("temperature");
    }
  });

  test("unmatched routes answer in the OpenAI envelope, not plain text", async () => {
    const { logger } = fakeLogger();
    const { app } = await gateway([{ id: "alpha" }], logger);

    // /v1/models must 404 too — clean cut at /llm/v1, no alias (ADR-005).
    // An unknown /api/* path is a 404 envelope as well (gateway-management.md).
    for (const path of ["/v2/models", "/v1/models", "/api/nope"]) {
      const response = await app.request(path);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("application/json");
      const body = (await response.json()) as { error: Record<string, unknown> };
      expect(body.error.type).toBe("invalid_request_error");
      expect(body.error.code).toBeUndefined();
    }
  });
});

/* ------------------------------------------------------------------ */
/* routing-pass retry (ADR-021)                                        */
/* ------------------------------------------------------------------ */

describe("routing-pass retry (ADR-021)", () => {
  /** A fake pause: records every interval instead of awaiting it. */
  function recordingSleep(): { sleep: (ms: number) => Promise<void>; pauses: number[] } {
    const pauses: number[] = [];
    return {
      pauses,
      sleep: async (ms: number) => {
        pauses.push(ms);
      },
    };
  }

  test("a relayed 500 exhausts the first pass; the repeat pass succeeds — the client sees only the 200", async () => {
    const { logger, lines } = fakeLogger();
    const { sleep, pauses } = recordingSleep();
    let calls = 0;
    const respond: Responder = () => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ error: { message: "transient" } }, 500)
        : jsonResponse({ object: "chat.completion", answer: 42 });
    };
    const { app, upstreams } = await gateway([{ id: "solo", respond }], logger, { sleep }, [
      aliasTo("smart", "solo", "gpt-x", { retry: { retries: 3, intervalMs: 25 } }),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("smart"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ object: "chat.completion", answer: 42 }); // no error signs
    // pass 1 contacted the upstream once (failover exhausted), the repeat pass once more
    expect(upstreams.get("solo")?.received).toHaveLength(2);
    // exactly one pause, exactly the configured interval
    expect(pauses).toEqual([25]);
    // the failed pass logged warn with log-safe fields only (alias + status)
    const warnLine = lines.find((line) => line.msg === "routing pass failed — repeat pass scheduled");
    expect(warnLine?.level).toBe("warn");
    expect(warnLine?.obj).toMatchObject({ alias: "smart", status: 500 });
    // the repeat pass announced at info with the pass counters and the interval
    const startLine = lines.find((line) => line.msg === "retry routing pass starting");
    expect(startLine?.level).toBe("info");
    expect(startLine?.obj).toMatchObject({ alias: "smart", pass: 2, maxPasses: 4, intervalMs: 25 });
  });

  test("every pass fails — the last upstream failure is relayed byte-for-byte after retries + 1 passes", async () => {
    const { logger, lines } = fakeLogger();
    const { sleep, pauses } = recordingSleep();
    const upstreamBody = JSON.stringify({ error: { message: "no capacity" } });
    const respond: Responder = () => jsonResponse({ error: { message: "no capacity" } }, 503);
    const { app, upstreams } = await gateway([{ id: "solo", respond }], logger, { sleep }, [
      aliasTo("smart", "solo", "gpt-x", { retry: { retries: 2, intervalMs: 7 } }),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("smart"));
    expect(response.status).toBe(503); // the upstream's own 503
    expect(await response.text()).toBe(upstreamBody); // byte-for-byte, NOT the gateway envelope
    expect(upstreams.get("solo")?.received).toHaveLength(3); // retries + 1 full passes
    expect(pauses).toEqual([7, 7]); // one pause before each repeat pass
    // a contacted exhaustion keeps its attribution — the final pass's last upstream
    const handled = lines.find((line) => line.msg === "request handled");
    expect(handled?.obj).toMatchObject({ path: "/llm/v1/chat/completions", status: 503, upstreamId: "solo" });
  });

  test("a relayed 429 triggers the repeat pass — the client sees the successful answer", async () => {
    const { logger } = fakeLogger();
    const { sleep, pauses } = recordingSleep();
    let calls = 0;
    const respond: Responder = () => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ error: { message: "quota" } }, 429, { "retry-after": "1" })
        : jsonResponse({ object: "chat.completion" });
    };
    const { app, upstreams } = await gateway([{ id: "solo", respond }], logger, { sleep }, [
      aliasTo("smart", "solo", "gpt-x", { retry: { retries: 2, intervalMs: 0 } }),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("smart"));
    expect(response.status).toBe(200);
    expect(upstreams.get("solo")?.received).toHaveLength(2);
    expect(pauses).toEqual([]); // intervalMs 0 → the repeat pass starts immediately
  });

  test("a relayed 4xx is final — answered in a single pass even with a retry policy", async () => {
    const { logger, lines } = fakeLogger();
    const { sleep, pauses } = recordingSleep();
    const respond: Responder = () => jsonResponse({ error: { message: "the client's own fault" } }, 400);
    const { app, upstreams } = await gateway([{ id: "solo", respond }], logger, { sleep }, [
      aliasTo("smart", "solo", "gpt-x", { retry: { retries: 3, intervalMs: 9 } }),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("smart"));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toBe("the client's own fault");
    expect(upstreams.get("solo")?.received).toHaveLength(1); // one pass, answered immediately
    expect(pauses).toEqual([]);
    expect(lines.some((line) => line.msg === "retry routing pass starting")).toBe(false);
  });

  test("the 503 all-open answer is retried; while the route stays open the final pass still 503s", async () => {
    // ROUTE_FAILURE_THRESHOLD = 3 (src/gateway/balancer.ts): passes 1–3 contact
    // the upstream and each 500 poisons the route, the third opens it — the
    // same arithmetic as the failover tests above; passes 4–6 answer the
    // all-open 503 without any upstream contact, and the accumulated 503 is
    // the client's final answer.
    const { logger, lines } = fakeLogger();
    const { sleep, pauses } = recordingSleep();
    const respond: Responder = () => jsonResponse({ error: { message: "solo is down" } }, 500);
    const { app, upstreams } = await gateway([{ id: "solo", respond }], logger, { sleep }, [
      aliasTo("smart", "solo", "gpt-x", { retry: { retries: 5, intervalMs: 1 } }),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("smart"));
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: { code?: string } };
    expect(body.error.code).toBe("upstream_unavailable"); // the gateway envelope, not the relayed 500
    expect(upstreams.get("solo")?.received).toHaveLength(3); // only the pre-open passes contacted
    expect(pauses).toEqual([1, 1, 1, 1, 1]); // retries + 1 passes → five pauses
    // The answering pass contacted no upstream: the access line names none,
    // even though the pre-open passes resolved one (cleared at the 503).
    const handled = lines.find((line) => line.msg === "request handled");
    expect(handled?.obj).toMatchObject({ path: "/llm/v1/chat/completions", status: 503 });
    expect((handled?.obj as { upstreamId?: string })?.upstreamId).toBeUndefined();
  });

  test("a client gone between passes ends the schedule — no pause, no repeat pass", async () => {
    const { logger, lines } = fakeLogger();
    const { sleep, pauses } = recordingSleep();
    const upstreamBody = JSON.stringify({ error: { message: "solo is down" } });
    const controller = new AbortController();
    // The client hangs up while pass 1 is still in flight: the abort lands
    // before the schedule's pause decision.
    const respond: Responder = () => {
      controller.abort();
      return jsonResponse({ error: { message: "solo is down" } }, 500);
    };
    const { app, upstreams } = await gateway([{ id: "solo", respond }], logger, { sleep }, [
      aliasTo("smart", "solo", "gpt-x", { retry: { retries: 3, intervalMs: 25 } }),
    ]);

    const response = await app.request("/llm/v1/chat/completions", {
      ...completionRequest("smart"),
      signal: controller.signal,
    });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe(upstreamBody); // the accumulated error, relayed unchanged
    expect(upstreams.get("solo")?.received).toHaveLength(1); // exactly one pass contacted
    expect(pauses).toEqual([]); // no pause ran after the disconnect
    expect(lines.some((line) => line.msg === "retry routing pass starting")).toBe(false);
    const ended = lines.find((line) => line.msg.startsWith("client disconnected"));
    expect(ended?.level).toBe("info");
    expect(ended?.obj).toMatchObject({ alias: "smart", pass: 1, maxPasses: 4 });
  });

  test("a client aborting during the pause ends the schedule — the pending repeat pass never runs", async () => {
    const { logger, lines } = fakeLogger();
    const upstreamBody = JSON.stringify({ error: { message: "solo is down" } });
    const controller = new AbortController();
    const pauses: number[] = [];
    // This pause ends only when the client aborts — the abort lands while
    // the schedule is holding the interval between the passes.
    const aborted = new Promise<void>((resolve) =>
      controller.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    const sleep = async (ms: number) => {
      pauses.push(ms);
      await aborted;
    };
    const respond: Responder = () => {
      // The abort is queued as a macrotask: pass 1's synchronous wrap-up and
      // the schedule decision run first, the disconnect lands mid-pause.
      setTimeout(() => controller.abort(), 0);
      return jsonResponse({ error: { message: "solo is down" } }, 500);
    };
    const { app, upstreams } = await gateway([{ id: "solo", respond }], logger, { sleep }, [
      aliasTo("smart", "solo", "gpt-x", { retry: { retries: 3, intervalMs: 25 } }),
    ]);

    const response = await app.request("/llm/v1/chat/completions", {
      ...completionRequest("smart"),
      signal: controller.signal,
    });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe(upstreamBody); // relayed unchanged, body never cancelled
    expect(upstreams.get("solo")?.received).toHaveLength(1); // the pending repeat pass never ran
    expect(pauses).toEqual([25]); // the pause was held and cut short by the abort
    expect(lines.some((line) => line.msg === "retry routing pass starting")).toBe(false);
    expect(lines.some((line) => line.msg.startsWith("client disconnected"))).toBe(true);
  });

  test("a 200 stream is final — no repeat pass even when the stream truncates mid-flight", async () => {
    const { logger } = fakeLogger();
    const { sleep, pauses } = recordingSleep();
    const encoder = new TextEncoder();
    const streamer: Responder = () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("data: first\n\n"));
          controller.close(); // stream starts, then dies without [DONE]
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const { app, upstreams } = await gateway([{ id: "solo", respond: streamer }], logger, { sleep }, [
      aliasTo("smart", "solo", "gpt-x", { retry: { retries: 3, intervalMs: 5 } }),
    ]);

    const response = await app.request("/llm/v1/chat/completions", completionRequest("smart"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    expect(text).toContain("data: first");
    expect(text).not.toContain("[DONE]");
    expect(upstreams.get("solo")?.received).toHaveLength(1); // the 200 counted as the answer
    expect(pauses).toEqual([]);
  });

  test("hot-apply: a rebuild's changed retry policy governs the very next request", async () => {
    const { logger } = fakeLogger();
    const { sleep, pauses } = recordingSleep();
    const respond: Responder = () => jsonResponse({ error: { message: "solo is down" } }, 500);
    const entries: UpstreamConfig[] = [
      { type: "openai-compatible", id: "solo", baseUrl: "https://solo.example/v1", apiKey: "sk-test" },
    ];
    const solo = new FakeUpstream(entries[0] as UpstreamConfig, { respond });
    const registry = await UpstreamRegistry.create(entries, { "openai-compatible": () => solo }, logger);
    // The dispatch captures the rebuildable holder; a rebuild swaps the build
    // the next request's policy read sees (ADR-013 hot-apply).
    const holder = createRebuildableRoutingTable([aliasTo("smart", "solo", "gpt-x")], registry);
    const bare = new Hono<GatewayEnv>();
    bare.post("/llm/v1/chat/completions", handleChatCompletions(holder.table, logger, DEFAULT_MAX_REQUEST_BODY_BYTES, sleep));

    // no policy yet: one pass, the relayed failure answers immediately
    const first = await bare.request("/llm/v1/chat/completions", completionRequest("smart"));
    expect(first.status).toBe(500);
    expect(solo.received).toHaveLength(1);
    expect(pauses).toEqual([]);

    // the runtime mutation adds the retry block — visible to the next request
    holder.rebuild([aliasTo("smart", "solo", "gpt-x", { retry: { retries: 2, intervalMs: 4 } })]);
    const second = await bare.request("/llm/v1/chat/completions", completionRequest("smart"));
    expect(second.status).toBe(500); // still failing, but only after every pass
    expect(solo.received).toHaveLength(4); // 1 (first request) + retries + 1 passes
    expect(pauses).toEqual([4, 4]);
  });
});
