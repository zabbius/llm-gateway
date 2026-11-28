/**
 * `POST /api/tls-fingerprint` — the management surface's TLS fingerprint
 * probe handler (ADR-017) against a REAL local TLS endpoint serving the
 * throwaway fixture certificates (the tls-pinning.test.ts pattern — mocking
 * would bypass the handshake the probe exists to perform).
 *
 * Covers the handler's acceptance criteria: the 200 answer carries the
 * openssl ground-truth pin of the served fixture certificate and NO HTTP
 * request ever reaches the endpoint (the probe is a bare handshake — no
 * credentials, nothing to relay); the wire grammar (one `url` key, https
 * only — everything else is the 400 envelope, unknown keys included); a
 * refused connection and an expired budget are the 502 `upstream_error`
 * envelope with a log-safe reason; an over-limit body is the 413 envelope.
 * The route rides the `/api/*` prefix session gate (ADR-007) by mount —
 * app.test.ts covers the gate itself.
 */
import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import type pino from "pino";
import type { GatewayEnv } from "../../gateway/router.ts";
import { DEFAULT_MAX_REQUEST_BODY_BYTES } from "../../config/schema.ts";
import { handleTlsFingerprint } from "./tls-fingerprint.ts";

/* ---------------------------------------------------------------------------
 * fixtures — the tls-pinning.test.ts fixture set (generated once with
 * openssl; PIN_CERT is the openssl ground truth of the served certificate)
 * ------------------------------------------------------------------------- */

const FIXTURES = join(import.meta.dir, "../../../upstreams/fixtures");
const PIN_CERT = "K4vmDE8v8SKXajayPc4yMc49GIvJEHyUF8mRo7bu/EM="; // openssl: x509 → pubkey → DER → sha256 → base64

/** One local TLS provider endpoint serving the fixture cert/key pair. */
function startTlsProvider(): { url: string; requests: string[]; stop: () => void } {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    tls: {
      key: readFileSync(join(FIXTURES, "pinned-test-key.pem"), "utf8"),
      cert: readFileSync(join(FIXTURES, "pinned-test-cert.pem"), "utf8"),
    },
    fetch: (req) => {
      requests.push(new URL(req.url).pathname);
      return Response.json({});
    },
  });
  return {
    url: `https://localhost:${server.port}/v1`,
    requests,
    stop: () => server.stop(true),
  };
}

/** A TCP endpoint that accepts and then never speaks — TLS hangs against it. */
function startHangingTcpEndpoint(): { url: string; stop: () => void } {
  const server: Server = createServer(() => {}); // accepts, never writes
  server.listen(0, "127.0.0.1");
  const port = (server.address() as { port: number }).port;
  return { url: `https://127.0.0.1:${port}/v1`, stop: () => server.close() };
}

/* ---------------------------------------------------------------------------
 * shared test helpers (mirroring tls-pinning.test.ts conventions)
 * ------------------------------------------------------------------------- */

function fakeLogger(bindings: Record<string, unknown> = {}): {
  logger: pino.Logger;
  lines: Array<{ level: string; obj: unknown; msg: string }>;
} {
  const lines: Array<{ level: string; obj: unknown; msg: string }> = [];
  const emit =
    (level: string) =>
    (obj: unknown, msg?: string): void => {
      lines.push({ level, obj, msg: typeof obj === "string" ? obj : (msg ?? "") });
    };
  const build = (bound: Record<string, unknown>): pino.Logger =>
    ({
      trace: emit("trace"),
      debug: emit("debug"),
      info: emit("info"),
      warn: emit("warn"),
      error: emit("error"),
      fatal: emit("fatal"),
      child: (next: Record<string, unknown>) => build({ ...bound, ...next }),
    }) as unknown as pino.Logger;
  return { logger: build(bindings), lines };
}

/** The handler mounted alone on a minimal app — the route's full behavior. */
function probeApp(
  maxBodyBytes: number = DEFAULT_MAX_REQUEST_BODY_BYTES,
  timeoutMs?: number,
): { app: Hono<GatewayEnv>; lines: Array<{ level: string; obj: unknown; msg: string }> } {
  const { logger, lines } = fakeLogger();
  const app = new Hono<GatewayEnv>();
  app.post("/api/tls-fingerprint", handleTlsFingerprint(logger, maxBodyBytes, timeoutMs ?? 10_000));
  return { app, lines };
}

interface Envelope {
  error: { message: string; type: string; param?: string; code?: string };
}

async function envelope(response: Response): Promise<Envelope> {
  expect(response.headers.get("content-type")).toContain("application/json");
  return (await response.json()) as Envelope;
}

/* -------------------------------------------------------------------------- */

describe("POST /api/tls-fingerprint — the handler", () => {
  test("a https endpoint answers the served certificate's openssl ground-truth pin — and no HTTP request reaches it", async () => {
    const provider = startTlsProvider();
    const { app, lines } = probeApp();
    try {
      const response = await app.request("/api/tls-fingerprint", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: provider.url }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { url: string; pin: string; fetchedAt: string };
      expect(body.url).toBe(provider.url);
      expect(body.pin).toBe(PIN_CERT); // the openssl ground truth
      expect(Number.isNaN(Date.parse(body.fetchedAt))).toBe(false); // a real ISO instant
      // The bare-handshake fact: the endpoint served TLS and NOT ONE http
      // request — nothing to leak credentials into, nothing to relay.
      expect(provider.requests).toEqual([]);
      // The success is a debug line (observability.md), pin included — the
      // pin is a public fact.
      expect(lines.some((line) => line.level === "debug" && typeof line.obj === "object" && (line.obj as { pin?: string }).pin === PIN_CERT)).toBe(true);
    } finally {
      provider.stop();
    }
  });

  test("the wire grammar: a missing, non-string, unparseable, or non-https url is the 400 envelope — never a contact", async () => {
    const { app } = probeApp();
    const refused: Array<{ body: string | null; fragment: string }> = [
      { body: null, fragment: "application/json" }, // no body at all
      { body: "{}", fragment: "requires a string `url`" }, // missing
      { body: JSON.stringify({ url: 42 }), fragment: "requires a string `url`" }, // wrong type
      { body: JSON.stringify({ url: "" }), fragment: "requires a string `url`" }, // empty
      { body: JSON.stringify({ url: "not a url at all" }), fragment: "absolute https URL" }, // unparseable
      { body: JSON.stringify({ url: "http://localhost:9/v1" }), fragment: "https URL" }, // plain-http
      { body: JSON.stringify({ url: "ftp://localhost:9/v1" }), fragment: "https URL" }, // foreign scheme
    ];
    for (const { body, fragment } of refused) {
      const response = await app.request("/api/tls-fingerprint", {
        method: "POST",
        headers: { "content-type": "application/json" },
        ...(body === null ? {} : { body }),
      });
      expect(response.status).toBe(400);
      const problem = await envelope(response);
      expect(problem.error.type).toBe("invalid_request_error");
      expect(problem.error.message).toContain(fragment);
    }
  });

  test("an unknown body key is refused by name — a `proxy` hop is not silently ignored (v1 is direct-only)", async () => {
    const { app } = probeApp();
    const response = await app.request("/api/tls-fingerprint", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://localhost:9/v1", proxy: "http://127.0.0.1:3128" }),
    });
    expect(response.status).toBe(400);
    const problem = await envelope(response);
    expect(problem.error.type).toBe("invalid_request_error");
    expect(problem.error.message).toContain("`proxy`");
  });

  test("a refused connection is the 502 upstream_error envelope with a log-safe reason — and a warn line", async () => {
    const { app, lines } = probeApp();
    // Port 1 on the loopback: nothing listens there — the handshake dies.
    const response = await app.request("/api/tls-fingerprint", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://127.0.0.1:1/v1" }),
    });
    expect(response.status).toBe(502);
    const problem = await envelope(response);
    expect(problem.error.type).toBe("api_error");
    expect(problem.error.code).toBe("upstream_error");
    expect(problem.error.message).toContain("TLS fingerprint probe failed");
    expect(lines.some((line) => line.level === "warn")).toBe(true);
  });

  test("an endpoint that accepts and never speaks is the 502 envelope within the probe budget", async () => {
    const hanging = startHangingTcpEndpoint();
    const { app } = probeApp(DEFAULT_MAX_REQUEST_BODY_BYTES, 300);
    try {
      const response = await app.request("/api/tls-fingerprint", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: hanging.url }),
      });
      expect(response.status).toBe(502);
      const problem = await envelope(response);
      expect(problem.error.code).toBe("upstream_error");
      expect(problem.error.message).toContain("timed out");
    } finally {
      hanging.stop();
    }
  }, 5_000);

  test("an over-limit body is the 413 envelope before any parse", async () => {
    const { app } = probeApp(8); // a body of 8 bytes cannot carry a url
    const response = await app.request("/api/tls-fingerprint", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/v1" }),
    });
    expect(response.status).toBe(413);
    const problem = await envelope(response);
    expect(problem.error.code).toBe("request_too_large");
  });
});
