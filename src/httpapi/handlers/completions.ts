/**
 * Dispatch handlers for the canonical method table's completion pair
 * (`upstreams/methods.ts`, ADR-019): parse the JSON body, resolve `model` as
 * a configured alias, enforce the per-client ACL, forward through the
 * balance-selected route with `model` rewritten to the route's provider-native
 * name — the single body transformation — and relay the answer unchanged.
 *
/** The semantics this module implements are specified, not retold:
 *  specs/domains/load-balancing.md (failover, health classes, the 429
 *  quota carve-out), ADR-021 (the routing-pass retry), ADR-009 (the
 *  affinity keys), specs/contracts/client-gateway.md (the error table,
 *  the header policy, the size cap).
 */
import type pino from "pino";
import { createHash } from "node:crypto";
import type { Context, Handler } from "hono";
import type { ProxyRequest, ProxyResponse } from "../../upstreams/upstream.ts";
import { findOpenAiMethod } from "../../upstreams/methods.ts";
import type { CompletionRequestBody } from "../../types.ts";
import { type GatewayEnv, type RoutingTable, clientMayUse } from "../../gateway/router.ts";
import { isPreFirstByteFailure, isRoutePoisoningFailure } from "../../gateway/balancer.ts";
import { conversationAffinity, keyId } from "../../gateway/conversation-key.ts";
import type { SessionDirectory } from "../../gateway/session-directory.ts";
import {
  badRequestResponse,
  modelForbiddenResponse,
  modelNotFoundResponse,
  payloadTooLargeResponse,
  serviceUnavailableResponse,
} from "../errors.ts";
import { BodyLimitError, readRawBody } from "../body.ts";

/**
/** The canonical-table lookup behind every dispatch mount (ADR-019): the
 *  forwarded upstream `path` is the table's shared path; a foreign path
 *  here is a mount-time programming error.
 */
function jsonMethod(upstreamPath: string): string {
  const method = findOpenAiMethod(upstreamPath, "POST");
  if (method === undefined) {
    throw new Error(
      `"${upstreamPath}" is not a method of the canonical table (upstreams/methods.ts, ADR-019)`,
    );
  }
  return method.path;
}

/**
/** Client headers never handed to an upstream: the client credential and
 *  the hop-by-hop set (RFC 9110 §7.6.1) — the upstream whitelists the rest.
 */
const DROPPED_REQUEST_HEADERS: readonly string[] = [
  "authorization",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
];

/** Best-effort relay headers for the upstream (drop-list above applied). */
function relayedRequestHeaders(headers: Headers): Record<string, string> {
  const relayed: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    if (!DROPPED_REQUEST_HEADERS.includes(name.toLowerCase())) {
      relayed[name] = value;
    }
  }
  return relayed;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- Trace forensics (specs/domains/observability.md): shapes, sizes and
// hashes only — never payload content (SECURITY.md). ---

/** 12-hex-char sha256 identity of bytes — stable, log-safe, content-free. */
function sha12(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 12);
}

/** The provider's Retry-After hint, in whole seconds, when parseable. */
function retryAfterSecondsOf(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (raw === null) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) ? seconds : undefined;
}

/** Structural summary of a parsed JSON completion body — no field values. */
function jsonSummary(body: CompletionRequestBody): Record<string, unknown> {
  const messages = Array.isArray(body.messages) ? (body.messages as unknown[]) : [];
  const tools = Array.isArray(body.tools) ? (body.tools as unknown[]) : [];
  const toolNames = tools
    .map((tool) => {
      const fn = (tool ?? {}) as Record<string, unknown>;
      const inner = (fn.function ?? fn) as Record<string, unknown>;
      return typeof inner.name === "string" ? inner.name : "?";
    })
    .slice(0, 24);
  return {
    bodySha: sha12(JSON.stringify(body)),
    messages: messages.length,
    messageRoles: messages.map((m) => typeof (m as Record<string, unknown>)?.role === "string" ? (m as Record<string, unknown>).role : "?").join(","),
    messageBytes: messages.reduce<number>((n, m) => n + JSON.stringify(m ?? null).length, 0),
    tools: tools.length,
    toolNames,
    maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
    stream: body.stream === true,
  };
}

/** The affinity key's trace identity: which tier produced it, hashed. */
function affinityTrace(
  tier: "header" | "user" | "derived",
  key: string | undefined,
): Record<string, unknown> {
  if (key === undefined || key.length === 0) return { affinityTier: "none" };
  return { affinityTier: tier, affinityKey: keyId(key) };
}

/** A non-empty string, else undefined — the affinity key grammar for `user`. */
function affinityUser(user: unknown): string | undefined {
  return typeof user === "string" && user.length > 0 ? user : undefined;
}

/**
/** The explicit session-affinity key (ADR-009): `X-Session-Id`, else the
 *  `user` field, else undefined — the `messages` derivation runs only when
 *  this is absent.
 */
function affinityKeyFor(headers: Headers, user: unknown): string | undefined {
  const session = headers.get("x-session-id");
  if (session !== null && session.length > 0) return session;
  return affinityUser(user);
}

/**
/** One parsed request body plus what the dispatch loop needs: the alias,
 *  the ADR-009 affinity key, the per-attempt upstream build (the
 *  re-serialized body with the rewritten model + relay headers), and the
 *  trace-only forensics.
 */
interface RequestBodyPlan {
  /** The client's alias — routing resolution and the per-client ACL read it. */
  readonly alias: string;
  /**
   * The affinity key (ADR-009): the explicit X-Session-Id, else the body's
   * user, else — keyless chat bodies with a history — the session id the
   * directory resolved (or minted) for this conversation turn. One dialog's
   * turns resolve to the same id, so the balancer binds once per session.
   */
  readonly affinityKey: string | undefined;
  /** Build one attempt's body bytes and relay headers for the selected route. */
  readonly attempt: (upstreamModel: string) => { body: Uint8Array; headers: Record<string, string> };
  /** Trace-only request forensics (shapes/sizes/hashes — no payload content). */
  readonly summary: Record<string, unknown>;
  /** The affinity key's tier identity for the trace line (none/header/user/derived). */
  readonly affinityTrace: Record<string, unknown>;
}

/**
 * The JSON body plan: read under the cap, parse, validate the object shape
 * and `model`, resolve the affinity key — a keyless chat turn resolves
 * through the session directory before any routing — and re-serialize per
 * attempt with the rewritten model (D3).
 */
async function jsonPlan(
  raw: Request,
  maxBodyBytes: number,
  sessionDirectory: SessionDirectory,
  continuationWindowMessages: number,
): Promise<RequestBodyPlan | Response> {
  let bytes: Buffer;
  let parsed: unknown;
  try {
    bytes = await readRawBody(raw, maxBodyBytes);
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof BodyLimitError) return payloadTooLargeResponse();
    return badRequestResponse("We could not parse the JSON body of your request.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return badRequestResponse("The request body must be a JSON object.");
  }
  const body = parsed as CompletionRequestBody;
  if (typeof body.model !== "string" || body.model.length === 0) {
    return badRequestResponse("you must provide a model parameter");
  }
  const headers = relayedRequestHeaders(raw.headers);
  // Session affinity (ADR-009): the explicit key always wins; only a
  // keyless request derives from `messages` — and resolves through the
  // session directory first, so every turn of one dialog carries the same
  // minted session id into the balancer's binding.
  const explicit = affinityKeyFor(raw.headers, body.user);
  const derived =
    explicit === undefined ? conversationAffinity(body.messages, continuationWindowMessages) : undefined;
  const sessionId = derived !== undefined ? sessionDirectory.resolve(derived) : undefined;
  return {
    alias: body.model,
    affinityKey: explicit ?? sessionId,
    attempt: (upstreamModel) => {
      body.model = upstreamModel;
      return { body: Buffer.from(JSON.stringify(body), "utf8"), headers };
    },
    summary: jsonSummary(body),
    affinityTrace:
      explicit !== undefined
        ? raw.headers.get("x-session-id") !== null
          ? affinityTrace("header", explicit)
          : affinityTrace("user", explicit)
        : affinityTrace("derived", sessionId),
  };
}

/**
 * The pause between repeat routing passes (ADR-021) as an injection point:
 * production sleeps on the default timer; tests substitute a recording
 * fake, so the fixed `intervalMs` pause is asserted rather than awaited.
 */
export type SleepFn = (ms: number) => Promise<void>;

/** The production sleep: the fixed pause on the default timer. */
const defaultSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
/** The fixed pause before a repeat pass (ADR-021), raced against the
 *  client's disconnect: false = the request aborted, the schedule ends.
 */
const pauseBeforeRepeatPass = async (
  signal: AbortSignal,
  intervalMs: number,
  sleep: SleepFn,
): Promise<boolean> => {
  if (signal.aborted) return false;
  if (intervalMs <= 0) return true;
  let abortReached = () => {};
  const aborted = new Promise<void>((resolve) => {
    abortReached = () => resolve();
  });
  signal.addEventListener("abort", abortReached, { once: true });
  try {
    await Promise.race([sleep(intervalMs), aborted]);
  } finally {
    signal.removeEventListener("abort", abortReached);
  }
  return !signal.aborted;
};

/**
/** One routing pass's outcome (ADR-021): the client-facing answer — the
 *  upstream's ProxyResponse relayed through the HTTP edge, or the
 *  gateway's own 503 — and whether the pass ended on a retryable failure.
 *  A servable answer is never retryable.
 */
interface PassOutcome {
  /**
   * The pass's answer: the upstream's `ProxyResponse` relayed through the
   * HTTP edge, or the gateway's own 503 envelope (the only answer the
   * gateway fabricates here — already a client-facing `Response`).
   */
  readonly response: Response | ProxyResponse;
  /** Whether the pass ended on an error the retry policy may repeat. */
  readonly retryable: boolean;
}

/**
/** The HTTP edge: a ProxyResponse becomes the client-facing Response here
 *  and nowhere else; a gateway-fabricated answer arrives already built.
 */
function edgeResponse(answer: Response | ProxyResponse): Response {
  return answer instanceof Response
    ? answer
    : new Response(answer.body ?? null, { status: answer.status, headers: answer.headers });
}

export function handleChatCompletions(
  table: RoutingTable,
  logger: pino.Logger,
  maxBodyBytes: number,
  sessionDirectory: SessionDirectory,
  continuationWindowMessages: number,
  sleep: SleepFn = defaultSleep,
): Handler<GatewayEnv> {
  return dispatch(
    table,
    logger,
    jsonMethod("chat/completions"),
    maxBodyBytes,
    sessionDirectory,
    continuationWindowMessages,
    sleep,
  );
}

export function handleCompletions(
  table: RoutingTable,
  logger: pino.Logger,
  maxBodyBytes: number,
  sessionDirectory: SessionDirectory,
  continuationWindowMessages: number,
  sleep: SleepFn = defaultSleep,
): Handler<GatewayEnv> {
  return dispatch(
    table,
    logger,
    jsonMethod("completions"),
    maxBodyBytes,
    sessionDirectory,
    continuationWindowMessages,
    sleep,
  );
}

/**
/** The shared resolution path — both table methods differ only in the
 *  forwarded upstream `path`.
 */
function dispatch(
  table: RoutingTable,
  parentLogger: pino.Logger,
  upstreamPath: string,
  maxBodyBytes: number,
  sessionDirectory: SessionDirectory,
  continuationWindowMessages: number,
  sleep: SleepFn,
): Handler<GatewayEnv> {
  const logger = parentLogger.child({ component: "router" });

  return async (c: Context<GatewayEnv>) => {
    // Per-request child logger: the request id bound once, so every line
    // this dispatch logs (resolved / attempt / failover) of one request
    // carries the same correlation id (specs/domains/observability.md).
    const log = logger.child({ requestId: c.get("requestId") });
    const plan = await jsonPlan(c.req.raw, maxBodyBytes, sessionDirectory, continuationWindowMessages);
    if (plan instanceof Response) return plan;

    const alias = plan.alias;
    if (table.routes(alias) === null) {
      // Never any upstream contact for an unconfigured alias
      // (specs/domains/routing.md invariants).
      return modelNotFoundResponse(alias);
    }

    const client = c.get("client");
    if (!clientMayUse(client, alias)) {
      // Registered but not this client's (ADR-008 per-client ACL) — also
      // answered without any upstream contact.
      log.debug({ alias, client: client?.name }, "alias not allowed for the authenticated client — 403");
      return modelForbiddenResponse(alias);
    }

    // Trace forensics: the accepted request's shape — alias, client, body
    // identity (sha/counts), affinity tier. No payload content (SECURITY.md).
    log.trace(
      { alias, client: client?.name, method: upstreamPath, ...plan.summary, ...plan.affinityTrace },
      "dispatch — request accepted",
    );

    // The retry policy (ADR-021): read per request from the rebuildable
    // table, after the 404/403 gates. `retries` counts the repeat passes
    // after the first; without the block there is exactly one pass.
    const policy = table.retryPolicy(alias);
    const maxPasses = (policy?.retries ?? 0) + 1;
    const intervalMs = policy?.intervalMs ?? 0;

    const affinityKey = plan.affinityKey; // ADR-009: X-Session-Id, else user, else the resolved session id

    // One failover pass (specs/domains/load-balancing.md): one upstream per
    // attempt; `tried` is fresh per pass, so a repeat pass (ADR-021) re-runs
    // selection exactly like a new request.
    const runPass = async (): Promise<PassOutcome> => {
      const tried = new Set<string>();
      let lastFailure: ProxyResponse | undefined;

      for (;;) {
        const selection = table.select(alias, tried, affinityKey);
        if (selection === null) {
          if (lastFailure !== undefined) {
            // The pass ends on the last upstream failure (ADR-021).
            log.debug(
              { alias, attempts: tried.size, upstreamId: c.get("upstreamId") },
              "every eligible route failed — the pass ends on the last upstream failure",
            );
            return { response: lastFailure, retryable: true };
          }
          // Nothing was eligible from the start: every route circuit-open —
          // answered without any upstream contact; clear the context's
          // upstream so the request-handled line attributes this answer to
          // no upstream.
          c.set("upstreamId", undefined);
          log.warn({ alias }, "no healthy route for the alias — answering 503 without upstream contact");
          log.trace(
            { alias, ...plan.affinityTrace, routes: table.healthSnapshot(alias, affinityKey) },
            "503 forensics — per-route health and affinity state at selection time",
          );
          return { response: serviceUnavailableResponse(alias), retryable: true };
        }

        c.set("upstreamId", selection.upstream.id);
        log.debug(
          {
            alias,
            upstreamId: selection.upstream.id,
            upstreamModel: selection.upstreamModel,
            upstreamPath,
            attempt: tried.size + 1,
          },
          "alias resolved — forwarding",
        );

        // The only transformation: the body's model becomes the selected
        // route's provider-native model (D3); everything else is forwarded
        // as received — the re-serialized JSON.
        const { body, headers } = plan.attempt(selection.upstreamModel);
        const request: ProxyRequest = {
          path: upstreamPath,
          method: "POST",
          body: new Response(body).body ?? undefined,
          headers,
        };

        let answer: ProxyResponse;
        const attemptStarted = Date.now();
        try {
/**           // The upstream never rejects — it answers with a relayed or
 *           // synthesized envelope; a throw is a contract violation: mark the
 *           // route failed, then let the app's error middleware map it.
 */
          answer = await selection.upstream.forward(request);
        } catch (error) {
          table.report(selection, false, affinityKey);
          log.warn(
            { alias, upstreamId: selection.upstream.id, reason: describe(error) },
            "upstream forward rejected — route marked failed",
          );
          throw error;
        }
        const attemptMs = Date.now() - attemptStarted;
        log.trace(
          {
            alias,
            upstreamId: selection.upstream.id,
            routeId: selection.routeId,
            attempt: tried.size + 1,
            upstreamBodyBytes: body.byteLength,
            upstreamBodySha: sha12(body),
            status: answer.status,
            contentType: answer.headers.get("content-type") ?? undefined,
            retryAfterSeconds: retryAfterSecondsOf(answer.headers),
            attemptMs,
          },
          "upstream attempt completed",
        );
        if (isPreFirstByteFailure(answer)) {
          // Fails over; only a 5xx also poisons health — a 429 is a quota
          // refusal (specs/domains/load-balancing.md). The failed answer is
          // retained as the relay candidate; the one it supersedes is
          // discarded (its body cancelled — the client never saw it).
          table.report(selection, false, affinityKey, {
            status: answer.status,
            poisoning: isRoutePoisoningFailure(answer),
          });
          tried.add(selection.routeId);
          if (lastFailure !== undefined) void lastFailure.body?.cancel();
          lastFailure = answer;
          log.warn(
            {
              alias,
              upstreamId: selection.upstream.id,
              upstreamModel: selection.upstreamModel,
              status: answer.status,
              retryAfterSeconds: retryAfterSecondsOf(answer.headers),
              attempt: tried.size,
            },
            "pre-first-byte upstream failure — failing over to the next route",
          );
          continue;
        }

        // A servable answer — final at the pass level too (ADR-021).
        table.report(selection, true, affinityKey);
        if (lastFailure !== undefined) void lastFailure.body?.cancel();
        return { response: answer, retryable: false };
      }
    };

/**     // The routing-pass loop (ADR-021): a failed pass is followed by up to
 *     // `retries` repeat passes after the fixed pause; the pause races the
 *     // client's signal — a disconnect ends the schedule with the accumulated
 *     // error — and a scheduled repeat pass discards the failed pass's answer.
 */
    const signal = c.req.raw.signal;
    for (let pass = 1; ; pass++) {
      const outcome = await runPass();
      if (!outcome.retryable || pass >= maxPasses) {
        return edgeResponse(outcome.response);
      }
      log.warn(
        { alias, status: outcome.response.status, pass, maxPasses },
        "routing pass failed — repeat pass scheduled",
      );
      const elapsed = await pauseBeforeRepeatPass(signal, intervalMs, sleep);
      if (!elapsed) {
        log.info(
          { alias, pass, maxPasses },
          "client disconnected — the repeat pass schedule ends on the accumulated error",
        );
        return edgeResponse(outcome.response);
      }
      void outcome.response.body?.cancel();
      log.info({ alias, pass: pass + 1, maxPasses, intervalMs }, "retry routing pass starting");
    }
  };
}
