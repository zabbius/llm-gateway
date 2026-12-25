/**
 * OpenAICompatibleUpstream against a mock upstream (Bun.serve).
 *
 * Covers the delegation acceptance criteria: header whitelist (client
 * Authorization and hop-by-hop never reach upstream), URL building,
 * SSE relayed chunk-by-chunk without buffering (cancel aborts upstream),
 * upstream 4xx JSON relayed as-is, 502/502-empty synthesis, 504 on timeout,
 * and connect() probe failures surfacing to the registry as a rejection with
 * a log-safe reason (the registry warns and retains the outcome).
 *
 * The outbound-proxy block (ADR-015) runs the same surface through the
 * test-only proxy doubles: an http:// proxy (absolute-form for http targets,
 * CONNECT for https), a socks5:// proxy through its in-process bridge, and
 * the failure mapping of each (upstream_proxy_error vs upstream_timeout).
 */
import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { gzipSync } from "node:zlib";
import type pino from "pino";
import type { ProxyRequest, ModelEntry, UpstreamConfig , ProxyResponse } from "../upstream.ts";
import {
  OpenAICompatibleUpstream,
  type OpenAICompatibleTimeouts,
} from "./index.ts";
import { MockHttpProxy } from "../testing/mock-http-proxy.ts";
import { httpResponse, MockRawTarget, MockSocks5Server, pairTo } from "../testing/mock-socks.ts";

/** The test's HTTP edge: a ProxyResponse becomes a client-facing Response —
 *  the same construction the dispatch performs at its relay points. */
function toEdge(r: ProxyResponse): Response {
  return new Response(r.body ?? null, { status: r.status, headers: r.headers });
}

/** Minimal capturing stand-in for the injected pino child logger. With
 *  `trace = true` the stand-in answers `isLevelEnabled("trace")` — the gate
 *  the upstream's trace forensics read (default off: existing suites stay
 *  trace-silent). */
function fakeLogger(
  bindings: Record<string, unknown> = {},
  trace = false,
): {
  logger: pino.Logger;
  lines: Array<{ level: string; bindings: Record<string, unknown>; obj: unknown; msg: string }>;
} {
  const lines: Array<{ level: string; bindings: Record<string, unknown>; obj: unknown; msg: string }> = [];
  const emit =
    (level: string) =>
    (obj: unknown, msg?: string): void => {
      lines.push({ level, bindings, obj, msg: typeof obj === "string" ? obj : (msg ?? "") });
    };
  const build = (bound: Record<string, unknown>): pino.Logger =>
    ({
      trace: emit("trace"),
      debug: emit("debug"),
      info: emit("info"),
      warn: emit("warn"),
      error: emit("error"),
      fatal: emit("fatal"),
      isLevelEnabled: (level: string) => trace && level === "trace",
      child: (next: Record<string, unknown>) => build({ ...bound, ...next }),
    }) as unknown as pino.Logger;
  return { logger: build(bindings), lines };
}

const API_KEY = "sk-upstream-secret";

interface CapturedRequest {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

const servers: Array<{ stop(force?: boolean): void }> = [];
const proxies: MockHttpProxy[] = [];
const socks: Array<{ stop(): void }> = [];

/** Start a mock OpenAI upstream; every request is captured (body read as text). */
function startUpstream(handler: (req: Request, url: URL) => Response | Promise<Response>): {
  requests: CapturedRequest[];
  baseUrl: string;
} {
  const requests: CapturedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const headers: Record<string, string> = {};
      req.headers.forEach((value, name) => {
        headers[name] = value;
      });
      const body = await req.text();
      requests.push({ path: new URL(req.url).pathname, method: req.method, headers, body });
      return handler(req, new URL(req.url));
    },
  });
  servers.push(server);
  return { requests, baseUrl: `http://127.0.0.1:${server.port}/v1` };
}

afterEach(() => {
  for (const server of servers) server.stop(true);
  servers.length = 0;
  for (const proxy of proxies) proxy.stop();
  proxies.length = 0;
  for (const server of socks) server.stop();
  socks.length = 0;
});

function makeUpstream(
  baseUrl: string,
  timeouts: OpenAICompatibleTimeouts = {},
  config: Pick<UpstreamConfig, "proxy"> = {},
  trace = false,
): {
  upstream: OpenAICompatibleUpstream;
  lines: ReturnType<typeof fakeLogger>["lines"];
} {
  const { logger, lines } = fakeLogger({}, trace);
  const upstream = new OpenAICompatibleUpstream(
    { type: "openai-compatible", id: "openai", baseUrl, apiKey: API_KEY, ...config },
    logger,
    timeouts,
  );
  return { upstream, lines };
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function proxyRequest(overrides: Partial<ProxyRequest> = {}): ProxyRequest {
  return {
    path: "chat/completions",
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: streamOf(JSON.stringify({ model: "gpt-4o", stream: true })),
    ...overrides,
  };
}

/** An SSE upstream response delivering the given chunks `gapMs` apart. */
function sseResponse(chunks: string[], gapMs: number, extraHeaders: Record<string, string> = {}): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (gapMs > 0) await Bun.sleep(gapMs);
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", ...extraHeaders },
  });
}

/** A wire-gzipped SSE upstream response: each event compressed as its own
 *  gzip member, enqueued `gapMs` apart — a provider compressing the stream
 *  on the wire (the incident shape, streaming variant). */
function gzippedSseResponse(chunks: string[], gapMs: number): Response {
  const members = chunks.map((chunk) => gzipSync(Buffer.from(chunk, "utf8")));
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const member of members) {
        if (gapMs > 0) await Bun.sleep(gapMs);
        controller.enqueue(member);
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", "content-encoding": "gzip" },
  });
}

const OPENAI_ERROR_BODY = JSON.stringify({
  error: { message: "invalid api key", type: "invalid_request_error", code: "invalid_api_key" },
});

describe("OpenAICompatibleUpstream", () => {
  test("builds the upstream URL as baseUrl + '/' + path", async () => {
    const { requests, baseUrl } = startUpstream(() => Response.json({ ok: true }));
    const { upstream } = makeUpstream(baseUrl);

    const response = toEdge(await upstream.forward(proxyRequest()));
    await response.text();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe("/v1/chat/completions");
    expect(requests[0]?.method).toBe("POST");
  });

  test("sends exactly one credential — config apiKey Bearer; client Authorization never forwarded; only Content-Type/Accept relayed", async () => {
    const { requests, baseUrl } = startUpstream(() => Response.json({ ok: true }));
    const { upstream } = makeUpstream(baseUrl);

    toEdge(await upstream.forward(
      proxyRequest({
        headers: {
          authorization: "Bearer client-secret",
          "content-type": "application/json",
          accept: "text/event-stream",
          "x-custom": "must-not-relay",
          te: "trailers",
        },
      }),
    ));

    const headers = requests[0]?.headers ?? {};
    expect(headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(headers.authorization).not.toBe("Bearer client-secret");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.accept).toBe("text/event-stream");
    expect(headers["x-custom"]).toBeUndefined();
    expect(headers.te).toBeUndefined(); // hop-by-hop — never relayed
  });

  test("relays upstream response headers minus hop-by-hop", async () => {
    const { baseUrl } = startUpstream(() =>
      Response.json({ ok: true }, { headers: { "x-request-id": "req-1" } }),
    );
    const { upstream } = makeUpstream(baseUrl);

    const response = toEdge(await upstream.forward(proxyRequest()));
    await response.text();

    expect(response.headers.get("x-request-id")).toBe("req-1");
    expect(response.headers.get("connection")).toBeNull();
    expect(response.headers.get("transfer-encoding")).toBeNull();
  });

  test("a wire-gzipped answer relays decoded — no content-encoding, no stale content-length", async () => {
    // Bun's fetch decodes gzip transparently yet keeps the upstream's framing
    // headers — the exact production incident: a decompressing client (Go
    // net/http, the OpenAI SDKs) told `content-encoding: gzip` over plain
    // JSON dies with `gzip: invalid header`. The relay must drop both wire
    // framing headers; the body stays the decoded bytes the client reads.
    const payload = JSON.stringify({ choices: [{ message: { content: "hi" } }] });
    const compressed = gzipSync(Buffer.from(payload, "utf8"));
    const { baseUrl } = startUpstream(() =>
      new Response(compressed, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "content-length": String(compressed.byteLength),
        },
      }),
    );
    const { upstream } = makeUpstream(baseUrl);

    const response = toEdge(await upstream.forward(proxyRequest()));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toBe(payload);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("content-type")).toBe("application/json");
  });

  test("a wire-gzipped SSE stream relays decoded chunk-by-chunk — no content-encoding reaches the client", async () => {
    // The incident generalized to streaming: the boundary strip runs on every
    // upstreamFetch response BEFORE the event-stream branch, so a provider
    // compressing the SSE wire body still relays decoded events unlabeled —
    // and Bun inflates incrementally, so events keep arriving as they are
    // compressed, not end-loaded after the full body.
    const { baseUrl } = startUpstream(() => gzippedSseResponse(["data: a\n\n", "data: b\n\n", "data: c\n\n"], 90));
    const { upstream } = makeUpstream(baseUrl);

    const response = toEdge(await upstream.forward(proxyRequest()));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const arrivals: Array<{ at: number; text: string }> = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arrivals.push({ at: Date.now(), text: decoder.decode(value) });
    }

    expect(arrivals.map((a) => a.text)).toEqual(["data: a\n\n", "data: b\n\n", "data: c\n\n"]);
    const gap = (arrivals[1]?.at ?? 0) - (arrivals[0]?.at ?? 0);
    expect(gap).toBeGreaterThanOrEqual(50); // decoded incrementally, not end-loaded
  });

  test("relays a non-streaming 2xx response byte-for-byte, request body included", async () => {
    const payload = JSON.stringify({ choices: [{ message: { content: "hi" } }] });
    const { requests, baseUrl } = startUpstream(() =>
      new Response(payload, { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { upstream } = makeUpstream(baseUrl);

    const sent = JSON.stringify({ model: "gpt-4o", stream: false });
    const response = toEdge(await upstream.forward(proxyRequest({ body: streamOf(sent) })));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toBe(payload);
    expect(requests[0]?.body).toBe(sent);
  });

  test("relays an upstream 4xx JSON error as-is — status and body untouched", async () => {
    const { baseUrl } = startUpstream(() =>
      new Response(OPENAI_ERROR_BODY, { status: 401, headers: { "content-type": "application/json" } }),
    );
    const { upstream } = makeUpstream(baseUrl);

    const response = toEdge(await upstream.forward(proxyRequest()));
    const body = await response.text();

    expect(response.status).toBe(401);
    expect(body).toBe(OPENAI_ERROR_BODY);
    expect(response.headers.get("content-type")).toBe("application/json");
  });

  test("synthesizes 502 upstream_error for a non-JSON error body (HTML)", async () => {
    const { baseUrl } = startUpstream(() =>
      new Response("<html>gateway error</html>", { status: 500, headers: { "content-type": "text/html" } }),
    );
    const { upstream, lines } = makeUpstream(baseUrl);

    const response = toEdge(await upstream.forward(proxyRequest()));
    const parsed = (await response.json()) as { error: { type: string; code: string; message: string } };

    expect(response.status).toBe(502);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(parsed.error.type).toBe("api_error");
    expect(parsed.error.code).toBe("upstream_error");
    expect(parsed.error.message).toContain("openai");
    expect(lines.some((line) => line.level === "error")).toBe(true);
  });

  test("synthesizes 502 upstream_error for an empty error body", async () => {
    const { baseUrl } = startUpstream(() => new Response("", { status: 503 }));
    const { upstream } = makeUpstream(baseUrl);

    const response = toEdge(await upstream.forward(proxyRequest()));
    const parsed = (await response.json()) as { error: { code: string } };

    expect(response.status).toBe(502);
    expect(parsed.error.code).toBe("upstream_error");
  });

  test("synthesizes 504 upstream_timeout when the upstream stalls past the forward budget", async () => {
    const { baseUrl } = startUpstream(async () => {
      await Bun.sleep(400);
      return Response.json({ late: true });
    });
    const { upstream } = makeUpstream(baseUrl, { forwardMs: 80 });

    const response = toEdge(await upstream.forward(proxyRequest()));
    const parsed = (await response.json()) as { error: { type: string; code: string; message: string } };

    expect(response.status).toBe(504);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(parsed.error.type).toBe("api_error");
    expect(parsed.error.code).toBe("upstream_timeout");
    expect(parsed.error.message).toBe(`upstream "openai" is unreachable: timeout`);
  });

  test("an unreachable upstream traces the connection forensics; the error line stays { code, reason }", async () => {
    // A dead port refuses the connection instantly — the socket-death class.
    const { upstream, lines } = makeUpstream("http://127.0.0.1:1/v1", { forwardMs: 500 }, {}, true);

    const response = toEdge(await upstream.forward(proxyRequest()));
    expect(response.status).toBe(504);

    const errorLine = lines.find((line) => line.msg === "upstream unreachable — synthesizing 504");
    expect(errorLine?.level).toBe("error");
    expect(errorLine?.obj).toMatchObject({ code: "upstream_timeout", reason: expect.any(String) });

    const traceLine = lines.find((line) => line.msg === "upstream unreachable — connection forensics");
    expect(traceLine?.level).toBe("trace");
    const obj = traceLine?.obj as Record<string, unknown>;
    expect(obj).toMatchObject({
      code: "upstream_timeout",
      timedOut: false,
      host: "127.0.0.1:1",
      path: "chat/completions",
      errCause: null, // a refused connection carries no cause chain — the field stays
    });
    expect(typeof obj.errName).toBe("string");
    expect((obj.errMessage as string).length).toBeGreaterThan(0);
    expect(typeof obj.elapsedMs).toBe("number");
    expect(obj.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  test("a stalled upstream traces the timeout forensics", async () => {
    const { baseUrl } = startUpstream(async () => {
      await Bun.sleep(400);
      return Response.json({ late: true });
    });
    const { upstream, lines } = makeUpstream(baseUrl, { forwardMs: 80 }, {}, true);

    const response = toEdge(await upstream.forward(proxyRequest()));
    expect(response.status).toBe(504);

    const obj = (lines.find((line) => line.msg === "upstream unreachable — connection forensics"))?.obj as Record<string, unknown>;
    expect(obj).toMatchObject({
      code: "upstream_timeout",
      timedOut: true,
      path: "chat/completions",
    });
    // the abort's own identity rides along — name/message are runtime facts,
    // only their presence is asserted
    expect(typeof obj.errName).toBe("string");
    expect((obj.errMessage as string).length).toBeGreaterThan(0);
    expect(obj.host).toBe(new URL(baseUrl).host);
    expect(typeof obj.elapsedMs).toBe("number");
    expect(obj.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  test("without the trace level the forensics stay silent (the error line alone)", async () => {
    const { upstream, lines } = makeUpstream("http://127.0.0.1:1/v1", { forwardMs: 500 });

    const response = toEdge(await upstream.forward(proxyRequest()));
    expect(response.status).toBe(504);
    expect(lines.some((line) => line.level === "trace")).toBe(false);
    expect(lines.find((line) => line.msg === "upstream unreachable — synthesizing 504")).toBeDefined();
  });

  test("streams SSE chunk-by-chunk without buffering — chunks arrive as the upstream sends them", async () => {
    const { baseUrl } = startUpstream(() => sseResponse(["data: a\n\n", "data: b\n\n", "data: c\n\n"], 90));
    const { upstream } = makeUpstream(baseUrl);

    const response = toEdge(await upstream.forward(proxyRequest()));
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.status).toBe(200);

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const arrivals: Array<{ at: number; text: string }> = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arrivals.push({ at: Date.now(), text: decoder.decode(value) });
    }

    expect(arrivals.map((a) => a.text)).toEqual(["data: a\n\n", "data: b\n\n", "data: c\n\n"]);
    const gap = (arrivals[1]?.at ?? 0) - (arrivals[0]?.at ?? 0);
    expect(gap).toBeGreaterThanOrEqual(50); // chunks did NOT arrive together
    const total = (arrivals[2]?.at ?? 0) - (arrivals[0]?.at ?? 0);
    expect(total).toBeLessThan(2 * 90 + 120); // incremental, not end-loaded
  });

  test("ends the SSE stream cleanly after the idle budget — no error, no later chunks", async () => {
    const { baseUrl } = startUpstream(() => sseResponse(["data: a\n\n", "data: b-never-seen\n\n"], 600));
    const { upstream } = makeUpstream(baseUrl, { streamIdleMs: 100 });

    const response = toEdge(await upstream.forward(proxyRequest()));
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe("data: a\n\n");

    const started = Date.now();
    const second = await reader.read();
    const elapsed = Date.now() - started;

    expect(second.done).toBe(true); // ended, not errored — no JSON after SSE started
    expect(elapsed).toBeLessThan(450);
  });

  test("client disconnect aborts the upstream request", async () => {
    let upstreamAborted = false;
    const chunks: string[] = Array.from({ length: 40 }, (_, i) => `data: chunk-${i}\n\n`);
    const { baseUrl } = startUpstream((req) => {
      req.signal.addEventListener("abort", () => {
        upstreamAborted = true;
      });
      return sseResponse(chunks, 50);
    });
    const { upstream } = makeUpstream(baseUrl);

    const response = toEdge(await upstream.forward(proxyRequest()));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();

    const deadline = Date.now() + 1500;
    while (!upstreamAborted && Date.now() < deadline) {
      await Bun.sleep(25);
    }
    expect(upstreamAborted).toBe(true);
  });

  test("connect() rejects with a log-safe reason when the probe fails — the registry logs the warning and retains the outcome", async () => {
    const { baseUrl } = startUpstream(() =>
      new Response("<html>boom</html>", { status: 500, headers: { "content-type": "text/html" } }),
    );
    const { upstream, lines } = makeUpstream(baseUrl);

    await expect(upstream.connect()).rejects.toThrow("500");

    // the warning belongs to the registry (it retains the probe outcome for
    // GET /api/status) — the upstream itself stays silent on failure
    expect(lines.some((line) => line.level === "warn")).toBe(false);
  });

  test("connect() applies the probe budget — a stalled probe times out into a rejection", async () => {
    const { baseUrl } = startUpstream(async () => {
      await Bun.sleep(400);
      return Response.json({ data: [] });
    });
    const { upstream, lines } = makeUpstream(baseUrl, { connectProbeMs: 80 });

    const started = Date.now();
    await expect(upstream.connect()).rejects.toThrow("timeout");
    expect(Date.now() - started).toBeLessThan(350);

    expect(lines.some((line) => line.level === "warn")).toBe(false);
  });

  test("connect() logs info on a successful probe", async () => {
    const { baseUrl } = startUpstream(() =>
      Response.json({ object: "list", data: [{ id: "gpt-4o", object: "model", created: 1, owned_by: "system" }] }),
    );
    const { upstream, lines } = makeUpstream(baseUrl);

    await expect(upstream.connect()).resolves.toBeUndefined();

    const info = lines.find((line) => line.level === "info");
    expect(info).toBeDefined();
    expect((info?.obj as { models: number }).models).toBe(1);
    expect(lines.some((line) => line.level === "warn" || line.level === "error")).toBe(false);
  });

  test("connect() retains the model catalog as an immutable snapshot in status()", async () => {
    const { baseUrl } = startUpstream(() =>
      Response.json({
        object: "list",
        data: [
          { id: "gpt-4o", object: "model", created: 1700000000, owned_by: "system" },
          { id: "text-embedding-3", object: "model", created: 1700000001, owned_by: "system" },
        ],
      }),
    );
    const { upstream } = makeUpstream(baseUrl);

    // before the one-shot probe ran, nothing is retained
    expect(upstream.status()).toBeUndefined();

    await expect(upstream.connect()).resolves.toBeUndefined();

    const status = upstream.status();
    expect(status?.id).toBe("openai");
    expect(status?.type).toBe("openai-compatible");
    expect(status?.probe).toBe("ok");
    expect(status?.reason).toBeUndefined();
    expect(status?.models).toEqual([
      { id: "gpt-4o", object: "model", created: 1700000000, owned_by: "system" },
      { id: "text-embedding-3", object: "model", created: 1700000001, owned_by: "system" },
    ]);
    // the snapshot is frozen — status, array, and every entry — and stable:
    // status() hands back the exact same frozen objects on every call
    expect(Object.isFrozen(status)).toBe(true);
    expect(Object.isFrozen(status?.models)).toBe(true);
    expect(status?.models?.every((model) => Object.isFrozen(model))).toBe(true);
    expect(upstream.status()).toBe(status);
    expect(upstream.status()?.models).toBe(status?.models);
    // no mutation can drift the retained startup snapshot
    expect(() =>
      (status?.models as ModelEntry[]).push({ id: "late", object: "model", created: 0, owned_by: "" }),
    ).toThrow();
  });

  test("a failed connect() retains no snapshot — status() carries no catalog", async () => {
    const { baseUrl } = startUpstream(() =>
      new Response("<html>boom</html>", { status: 500, headers: { "content-type": "text/html" } }),
    );
    const { upstream } = makeUpstream(baseUrl);

    await expect(upstream.connect()).rejects.toThrow("500");

    // no catalog, no ok fact: the probe outcome belongs to the registry
    expect(upstream.status()).toBeUndefined();
  });

  test("listModels() returns provider-native unprefixed entries with Authorization from config", async () => {
    const upstreamList = {
      object: "list",
      data: [{ id: "gpt-4o", object: "model", created: 1700000000, owned_by: "system", scope: "chat" }],
    };
    const { requests, baseUrl } = startUpstream(() => Response.json(upstreamList));
    const { upstream } = makeUpstream(baseUrl);

    const models = await upstream.listModels();

    expect(models).toHaveLength(1);
    expect(models[0]?.id).toBe("gpt-4o"); // unprefixed — no "openai/" prefix here
    expect(models[0]?.object).toBe("model");
    expect(models[0]?.created).toBe(1700000000);
    expect(models[0]?.owned_by).toBe("system");
    expect(models[0]?.scope).toBe("chat"); // provider extras pass through

    const request = requests[0];
    expect(request?.method).toBe("GET");
    expect(request?.path).toBe("/v1/models");
    expect(request?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(request?.headers.accept).toBe("application/json");
  });

  test("connect() probes both legs in parallel and merges native-first by exact id", async () => {
    const { requests, baseUrl } = startUpstream((_req, url) => {
      if (url.pathname === "/api/v0/models") {
        return Response.json({
          object: "list",
          data: [
            { id: "b", object: "model", created: 222, owned_by: "lmstudio" }, // shadows the standard twin
            { id: "c", object: "model", created: 333, owned_by: "lmstudio" }, // native-only entry
          ],
        });
      }
      return Response.json({
        object: "list",
        data: [
          { id: "a", object: "model", created: 111, owned_by: "system" },
          { id: "b", object: "model", created: 999, owned_by: "standard" }, // shadowed by the native "b"
        ],
      });
    });
    const { upstream } = makeUpstream(baseUrl);

    await expect(upstream.connect()).resolves.toBeUndefined();

    const models = upstream.status()?.models ?? [];
    // native entries lead; standard entries whose exact id the native leg
    // already provided are shadowed by the native twin
    expect(models.map((model) => model.id)).toEqual(["b", "c", "a"]);
    expect(models.find((model) => model.id === "b")?.owned_by).toBe("lmstudio");

    // both legs fired, both authenticated with the config apiKey only
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => request.path).sort()).toEqual(["/api/v0/models", "/v1/models"]);
    for (const request of requests) {
      expect(request.method).toBe("GET");
      expect(request.headers.authorization).toBe(`Bearer ${API_KEY}`);
      expect(request.headers.accept).toBe("application/json");
    }
  });

  test("the probe legs run in parallel — connect() waits the slower leg, not the sum", async () => {
    const { baseUrl } = startUpstream(async (_req, url) => {
      await Bun.sleep(150);
      if (url.pathname === "/api/v0/models") return Response.json({ object: "list", data: [] });
      return Response.json({ object: "list", data: [{ id: "gpt-4o", object: "model", created: 1, owned_by: "system" }] });
    });
    const { upstream } = makeUpstream(baseUrl);

    const started = Date.now();
    await expect(upstream.connect()).resolves.toBeUndefined();
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(140); // the slower leg did elapse
    expect(elapsed).toBeLessThan(280); // ≈ max(150, 150) — sequential legs would need ≥ 300
  });

  test("a native-leg 4xx is a silent skip — the probe succeeds on the standard leg alone", async () => {
    const { baseUrl } = startUpstream((_req, url) => {
      if (url.pathname === "/api/v0/models") {
        return Response.json({ error: { message: "not found" } }, { status: 404 });
      }
      return Response.json({ object: "list", data: [{ id: "gpt-4o", object: "model", created: 1, owned_by: "system" }] });
    });
    const { upstream, lines } = makeUpstream(baseUrl);

    await expect(upstream.connect()).resolves.toBeUndefined();

    expect(upstream.status()?.models?.map((model) => model.id)).toEqual(["gpt-4o"]);
    expect(lines.some((line) => line.level === "debug")).toBe(true); // the skip is a debug fact
    expect(lines.some((line) => line.level === "warn" || line.level === "error")).toBe(false);
    // the skip reason is log-safe: no credential material in any line
    for (const line of lines) {
      expect(JSON.stringify(line)).not.toContain(API_KEY);
    }
  });

  test("a native-leg 5xx is a silent skip too", async () => {
    const { baseUrl } = startUpstream((_req, url) => {
      if (url.pathname === "/api/v0/models") {
        return new Response("<html>boom</html>", { status: 500, headers: { "content-type": "text/html" } });
      }
      return Response.json({ object: "list", data: [{ id: "gpt-4o", object: "model", created: 1, owned_by: "system" }] });
    });
    const { upstream } = makeUpstream(baseUrl);

    await expect(upstream.connect()).resolves.toBeUndefined();
    expect(upstream.status()?.models?.map((model) => model.id)).toEqual(["gpt-4o"]);
  });

  test("a native 200 without a usable data array silently skips the leg", async () => {
    const { baseUrl } = startUpstream((_req, url) => {
      if (url.pathname === "/api/v0/models") return Response.json({ models: ["not-the-openai-shape"] });
      return Response.json({ object: "list", data: [{ id: "gpt-4o", object: "model", created: 1, owned_by: "system" }] });
    });
    const { upstream } = makeUpstream(baseUrl);

    await expect(upstream.connect()).resolves.toBeUndefined();
    expect(upstream.status()?.models?.map((model) => model.id)).toEqual(["gpt-4o"]);
  });

  test("an over-bound native answer (> 1 MiB) silently skips the leg", async () => {
    const oversized = "y".repeat(1200 * 1024); // > NATIVE_MODELS_MAX_BYTES (1 MiB)
    const { baseUrl } = startUpstream((_req, url) => {
      if (url.pathname === "/api/v0/models") {
        return Response.json({
          object: "list",
          data: [{ id: "lm-big", object: "model", created: 0, owned_by: "lmstudio", padding: oversized }],
        });
      }
      return Response.json({ object: "list", data: [{ id: "gpt-4o", object: "model", created: 1, owned_by: "system" }] });
    });
    const { upstream } = makeUpstream(baseUrl);

    await expect(upstream.connect()).resolves.toBeUndefined();
    expect(upstream.status()?.models?.map((model) => model.id)).toEqual(["gpt-4o"]);
  });

  test("a baseUrl without the /v1 suffix probes the native leg as {baseUrl}/api/v0/models", async () => {
    const { requests, baseUrl } = startUpstream((_req, url) => {
      if (url.pathname === "/api/v0/models") {
        return Response.json({ object: "list", data: [{ id: "n", object: "model", created: 1, owned_by: "lmstudio" }] });
      }
      return Response.json({ object: "list", data: [] });
    });
    const { upstream } = makeUpstream(baseUrl.slice(0, -"/v1".length));

    await expect(upstream.connect()).resolves.toBeUndefined();

    expect(requests.map((request) => request.path).sort()).toEqual(["/api/v0/models", "/models"]);
    expect(upstream.status()?.models?.map((model) => model.id)).toEqual(["n"]);
  });

  test("discover() returns a fresh merged snapshot and never touches the startup snapshot", async () => {
    let standardData: Array<Record<string, unknown>> = [
      { id: "a", object: "model", created: 1, owned_by: "system" },
    ];
    let nativeData: Array<Record<string, unknown>> = [
      { id: "n1", object: "model", created: 2, owned_by: "lmstudio" },
    ];
    const { baseUrl } = startUpstream((_req, url) => {
      if (url.pathname === "/api/v0/models") return Response.json({ object: "list", data: nativeData });
      return Response.json({ object: "list", data: standardData });
    });
    const { upstream } = makeUpstream(baseUrl);

    await expect(upstream.connect()).resolves.toBeUndefined();
    const startup = upstream.status();
    expect(startup?.models?.map((model) => model.id)).toEqual(["n1", "a"]); // native-first at startup too

    // the provider's catalog changes after startup
    standardData = [{ id: "a2", object: "model", created: 3, owned_by: "system" }];
    nativeData = [{ id: "n2", object: "model", created: 4, owned_by: "lmstudio" }];

    const fresh = await upstream.discover();
    expect(fresh.map((model) => model.id)).toEqual(["n2", "a2"]); // freshly fetched, re-merged native-first

    // the startup snapshot is untouched — same frozen object, same catalog
    expect(upstream.status()).toBe(startup);
    expect(upstream.status()?.models?.map((model) => model.id)).toEqual(["n1", "a"]);
    expect(fresh).not.toEqual(startup?.models);
  });

  test("a failing native leg never fails discover()", async () => {
    const { baseUrl } = startUpstream((_req, url) => {
      if (url.pathname === "/api/v0/models") return new Response("", { status: 503 });
      return Response.json({ object: "list", data: [{ id: "a", object: "model", created: 1, owned_by: "system" }] });
    });
    const { upstream } = makeUpstream(baseUrl);

    const fresh = await upstream.discover();
    expect(fresh.map((model) => model.id)).toEqual(["a"]);
    expect(upstream.status()).toBeUndefined(); // discover() never writes the startup snapshot
  });

  test("discover() rejects with a log-safe reason when the standard leg fails — both legs failing included", async () => {
    const { baseUrl } = startUpstream((_req, url) => {
      if (url.pathname === "/api/v0/models") {
        return new Response("<html>boom</html>", { status: 500, headers: { "content-type": "text/html" } });
      }
      return Response.json({ error: { message: "down" } }, { status: 503 });
    });
    const { upstream, lines } = makeUpstream(baseUrl);

    await expect(upstream.discover()).rejects.toThrow("503");
    // the rejection itself is the log-safe fact; nothing warn/error-level here
    expect(lines.some((line) => line.level === "warn" || line.level === "error")).toBe(false);
    for (const line of lines) {
      expect(JSON.stringify(line)).not.toContain(API_KEY);
    }
  });

  test("listModels() stays single-leg — no native request, no native merge", async () => {
    const { requests, baseUrl } = startUpstream((_req, url) => {
      if (url.pathname === "/api/v0/models") {
        return Response.json({ object: "list", data: [{ id: "n", object: "model", created: 1, owned_by: "lmstudio" }] });
      }
      return Response.json({ object: "list", data: [{ id: "a", object: "model", created: 1, owned_by: "system" }] });
    });
    const { upstream } = makeUpstream(baseUrl);

    const models = await upstream.listModels();

    expect(models.map((model) => model.id)).toEqual(["a"]); // standard answer only — never merged
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe("/v1/models");
  });
});

// ---------------------------------------------------------------------------
// outbound proxy (ADR-015): every outbound call honors config.proxy
// ---------------------------------------------------------------------------

/** A loopback port nothing listens on — bound, read, released. */
function closedPort(): number {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, error() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

/** Resolve when a loopback port accepts a TCP connection; reject when it refuses one. */
function portAccepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** The `error` object of a gateway-synthesized envelope. */
async function errorOf(response: Response): Promise<{ type: string; code: string; message: string }> {
  return ((await response.json()) as { error: { type: string; code: string; message: string } }).error;
}

/**
 * A raw origin behind the SOCKS double that speaks just enough HTTP for the
 * requests the bridge forwards: the model list for the probe legs, a chat
 * completion otherwise. Only a request head is answered — a body chunk that
 * trails its head never produces a second response.
 */
function startRawOrigin(): MockRawTarget {
  return new MockRawTarget((data, respond) => {
    const text = data.toString("latin1");
    if (!/^(GET|POST) \S+ HTTP\/1\.[01]\r\n/.test(text)) return;
    const path = text.split(" ")[1] ?? "/";
    const body = path.startsWith("/v1/models")
      ? JSON.stringify({ data: [{ id: "socks-model", object: "model", created: 1, owned_by: "system" }] })
      : JSON.stringify({ choices: [{ message: { content: "via socks" } }] });
    respond.write(httpResponse(body));
    respond.end();
  }).start();
}

describe("OpenAICompatibleUpstream outbound proxy (http://)", () => {
  test("an http:// upstream is reached in absolute-form and the answer relayed", async () => {
    const target = startUpstream(() => Response.json({ choices: [{ message: { content: "proxied" } }] }));
    const proxy = new MockHttpProxy().start();
    proxies.push(proxy);
    const { upstream } = makeUpstream(target.baseUrl, {}, { proxy: proxy.url });

    const response = toEdge(await upstream.forward(proxyRequest({ body: streamOf(JSON.stringify({ model: "m", stream: false })) })));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ choices: [{ message: { content: "proxied" } }] });

    // absolute-form on the wire to the proxy, origin-form at the target
    expect(proxy.requests).toHaveLength(1);
    expect(proxy.requests[0]?.method).toBe("POST");
    expect(proxy.requests[0]?.url).toBe(`${target.baseUrl}/chat/completions`);
    expect(proxy.requests[0]?.headers.join("\n")).toMatch(/transfer-encoding:\s*chunked/i); // a streaming body
    expect(proxy.connects).toHaveLength(0); // a plain-http target never needs a tunnel
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0]?.path).toBe("/v1/chat/completions");
    expect(target.requests[0]?.body).toBe(JSON.stringify({ model: "m", stream: false })); // decoded by the target
    expect(target.requests[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`); // the one credential, unchanged
  });

  test("both legs of the startup probe go through the proxy — merged native-first", async () => {
    const target = startUpstream((_req, url) =>
      url.pathname === "/api/v0/models"
        ? Response.json({ data: [{ id: "native", object: "model", created: 1, owned_by: "lmstudio" }] })
        : Response.json({ data: [{ id: "standard", object: "model", created: 1, owned_by: "system" }] }),
    );
    const proxy = new MockHttpProxy().start();
    proxies.push(proxy);
    const { upstream } = makeUpstream(target.baseUrl, {}, { proxy: proxy.url });

    await upstream.connect();
    expect(upstream.status()?.probe).toBe("ok");
    expect(upstream.status()?.models?.map((model) => model.id)).toEqual(["native", "standard"]);
    expect(proxy.requests.map((request) => request.url).sort()).toEqual(
      [`${target.baseUrl}/models`, `${target.baseUrl.slice(0, -"/v1".length)}/api/v0/models`].sort(),
    );
  });

  test("a proxy that is down leaves the upstream unreachable — 504 upstream_timeout, not a proxy error", async () => {
    const { upstream, lines } = makeUpstream("http://127.0.0.1:9/v1", {}, { proxy: `http://127.0.0.1:${closedPort()}` });

    const response = toEdge(await upstream.forward(proxyRequest()));
    expect(response.status).toBe(504);
    expect(await errorOf(response)).toEqual({
      type: "api_error",
      code: "upstream_timeout",
      message: expect.stringContaining("unreachable"),
    });
    expect(lines.some((line) => (line.obj as { code?: string } | undefined)?.code === "upstream_proxy_error")).toBe(
      false,
    );
  });

  test("a failed probe names the proxy in its reason", async () => {
    const { upstream } = makeUpstream("http://127.0.0.1:9/v1", {}, { proxy: `socks5://127.0.0.1:${closedPort()}` });

    await expect(upstream.connect()).rejects.toThrow(/proxy failure: .*dial/i);
  });
});

describe("OpenAICompatibleUpstream outbound proxy (socks5://)", () => {
  test("the probe and forward() both travel through the bridge and the SOCKS server", async () => {
    const origin = startRawOrigin();
    socks.push(origin);
    const socksServer = new MockSocks5Server("accept", pairTo(origin)).start();
    socks.push(socksServer);
    const proxyUrl = `socks5://127.0.0.1:${socksServer.port}`;
    const { upstream, lines } = makeUpstream(`http://${origin.hostPort}/v1`, {}, { proxy: proxyUrl });

    await upstream.connect();
    expect(upstream.status()?.models?.map((model) => model.id)).toEqual(["socks-model"]);
    expect(socksServer.connects.length).toBeGreaterThanOrEqual(2); // both probe legs
    expect(socksServer.connects.every((connect) => connect.port === origin.port)).toBe(true);

    const before = socksServer.connects.length;
    const response = toEdge(await upstream.forward(proxyRequest({ body: streamOf(JSON.stringify({ model: "m", stream: false })) })));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ choices: [{ message: { content: "via socks" } }] });
    expect(socksServer.connects.length).toBeGreaterThan(before);

    // the bridge lifecycle is logged with the proxy it serves
    const listening = lines.find((line) => line.msg === "socks bridge listening");
    expect(listening?.level).toBe("info");
    expect((listening?.obj as { proxy?: string }).proxy).toBe(proxyUrl);
  });

  test("a SOCKS dial failure surfaces as 502 upstream_proxy_error", async () => {
    const socksServer = new MockSocks5Server("refuse_connect").start();
    socks.push(socksServer);
    const proxyUrl = `socks5://127.0.0.1:${socksServer.port}`;
    const { upstream, lines } = makeUpstream("http://127.0.0.1:9/v1", {}, { proxy: proxyUrl });

    const response = toEdge(await upstream.forward(proxyRequest()));
    expect(response.status).toBe(502);
    expect(await errorOf(response)).toEqual({
      type: "api_error",
      code: "upstream_proxy_error",
      message: 'upstream "openai" is unreachable through its configured proxy',
    });
    // the log line carries the code and the proxy's scheme/host:port — nothing else to carry
    const failure = lines.find((line) => line.msg === "upstream proxy failed — synthesizing 502");
    expect(failure?.level).toBe("error");
    expect((failure?.obj as { code?: string }).code).toBe("upstream_proxy_error");
    expect((failure?.obj as { proxy?: unknown }).proxy).toEqual({
      scheme: "socks5",
      host: "127.0.0.1",
      port: socksServer.port,
    });
  });

  test("the transport is lazy and dispose() stops the bridge — its loopback port closes", async () => {
    const origin = startRawOrigin();
    socks.push(origin);
    const socksServer = new MockSocks5Server("accept", pairTo(origin)).start();
    socks.push(socksServer);
    const { upstream, lines } = makeUpstream(`http://${origin.hostPort}/v1`, {}, {
      proxy: `socks5://127.0.0.1:${socksServer.port}`,
    });
    // nothing listens before the first outbound call
    expect(lines.some((line) => line.msg === "socks bridge listening")).toBe(false);

    const response = toEdge(await upstream.forward(proxyRequest()));
    expect(response.status).toBe(200);
    const listen = (lines.find((line) => line.msg === "socks bridge listening")?.obj as { listen?: string })
      .listen;
    const bridgePort = Number(/:(\d+)$/.exec(listen ?? "")?.[1]);
    expect(Number.isInteger(bridgePort)).toBe(true);
    expect(await portAccepts(bridgePort)).toBe(true);

    upstream.dispose();
    expect(await portAccepts(bridgePort)).toBe(false);
    expect(lines.some((line) => line.msg === "socks bridge stopped")).toBe(true);
  });

  test("without a proxy nothing starts and dispose() is a no-op", async () => {
    const target = startUpstream(() => Response.json({ choices: [{ message: { content: "direct" } }] }));
    const { upstream, lines } = makeUpstream(target.baseUrl);
    const response = toEdge(await upstream.forward(proxyRequest()));
    expect(response.status).toBe(200);
    expect(() => upstream.dispose()).not.toThrow();
    expect(lines.some((line) => line.msg.startsWith("socks bridge"))).toBe(false);
  });
});

