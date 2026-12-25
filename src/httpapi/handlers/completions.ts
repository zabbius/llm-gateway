/**
 * Dispatch handlers for the model-scoped methods of the canonical OpenAI
 * method table (`upstreams/methods.ts`, ADR-019) — today `POST
 * /llm/v1/chat/completions`, `/llm/v1/completions`, `/llm/v1/embeddings`,
 * `/llm/v1/moderations`, `/llm/v1/images/generations`, `/llm/v1/audio/speech`,
 * `/llm/v1/responses`, `/llm/v1/reasoning`, `/llm/v1/images/edits`, `/llm/v1/images/variations`,
 * `/llm/v1/audio/transcriptions` and `/llm/v1/audio/translations`
 * (specs/domains/routing.md, ADR-008, specs/domains/load-balancing.md): parse
 * the OpenAI request body, resolve its `model` field as a configured alias
 * against the routing table, enforce the per-client alias ACL, then forward
 * through the balance- and health-selected route, rewriting `model` to the
 * selected route's provider-native model — the single body transformation
 * routing makes (D3, unchanged principle) — and relay the upstream's response
 * unchanged (status, headers, body, including SSE streams). Every method
 * differs from every other only in the forwarded upstream `path` and the body
 * kind, both from the canonical table itself: a JSON body is re-serialized
 * with the rewritten `model`; a multipart form is buffered whole, its `model`
 * part rewritten per attempt and the form rebuilt at a fresh gateway boundary
 * with every other part preserved byte-for-byte (D6, `src/httpapi/body.ts`).
 *
 * Gateway-side failures are answered before any upstream contact:
 * an unparseable or wrong-kind body or a missing/empty `model` → 400
 * `invalid_request_error` (no code); a body over the size cap → 413
 * `request_too_large` (src/httpapi/body.ts); an alias that is not configured
 * → 404 `model_not_found`; a configured alias the authenticated client is not
 * allowed to address → 403 (`modelForbiddenResponse`); an alias whose every
 * route is currently unhealthy → 503 (`serviceUnavailableResponse`,
 * specs/domains/load-balancing.md). Whether the upstream knows the route's
 * model name is the upstream's verdict — the request is forwarded regardless.
 *
 * Failover (specs/domains/load-balancing.md): one upstream per attempt — a
 * pre-first-byte failure (the upstream's synthesized 502/504 envelopes, a
 * relayed 5xx or 429) advances to the next eligible route; when every
 * eligible route was tried in this request, the last upstream failure
 * response is relayed unchanged (upstream bodies pass through untouched).
 * The health semantics split the classes: a relayed 5xx poisons the route's
 * health (three consecutive open the cooldown), a relayed 429 is a
 * quota/rate refusal — the route is reachable, the refusal names the
 * session or budget — so it fails over without touching the health state.
 * Once a response streams, there is no failover — the relayed answer is
 * final. A `forward()` rejection stays a contract violation mapped by the
 * app's error middleware (502 envelope).
 *
 * Routing-pass retry (ADR-021): when the alias's config carries a `retry`
 * block, a routing pass that ends on an error — failover exhaustion (the
 * relayed last upstream failure) or the 503 all-open answer — is followed,
 * after the fixed `intervalMs` pause, by a full repeat pass that re-runs
 * routing exactly like a new request: the tried-set reset, the same
 * affinity key, the health state a new request would see (the policy is
 * read per request through the rebuildable table, so a hot-applied change
 * governs the very next request). A servable answer — a success or a
 * relayed 4xx — is final: no repeat pass follows it, and a streamed answer
 * stays final even when the stream later truncates. After `retries` repeat
 * passes the accumulated error is relayed unchanged — byte-for-byte the
 * answer the single-pass gateway would have given. A client that
 * disconnects between or during passes ends the schedule early: no further
 * pass runs, and the accumulated error is what the dead connection would
 * have received.
 *
 * Session affinity (ADR-009): every attempt of a request carries the same
 * affinity key — `X-Session-Id` header, else the `user` body field or
 * multipart form part — so a keyed request lands on its bound route whenever
 * that route is eligible; a pre-first-byte failure there releases the binding
 * and the request migrates with failover, re-binding wherever it lands.
 * Keyless requests are served by the pure strategy choice. On the JSON
 * methods a request without an explicit key is not keyless for long: when
 * neither header nor `user` is present, the key is derived from the chat
 * history — the rolling-chain conversation key of the `messages` array
 * (src/gateway/conversation-key.ts) plus its continuation prefixes, so a
 * grown conversation finds the binding its predecessor turn stored. The
 * multipart methods keep the explicit-only key.
 *
 * Header policy at this boundary (specs/contracts/client-gateway.md): the
 * client's `Authorization` is dropped at the edge and hop-by-hop headers are
 * never relayed; everything else is handed to the upstream best-effort, and
 * the upstream enforces the outbound whitelist and attaches its own
 * credentials.
 *
 */
import type pino from "pino";
import { createHash } from "node:crypto";
import type { Context, Handler } from "hono";
import type { ProxyRequest } from "../../upstreams/upstream.ts";
import { findOpenAiMethod } from "../../upstreams/methods.ts";
import type { CompletionRequestBody } from "../../types.ts";
import { type GatewayEnv, type RoutingTable, clientMayUse } from "../../gateway/router.ts";
import { isPreFirstByteFailure, isRoutePoisoningFailure } from "../../gateway/balancer.ts";
import { conversationAffinity, keyId } from "../../gateway/conversation-key.ts";
import {
  badRequestResponse,
  modelForbiddenResponse,
  modelNotFoundResponse,
  payloadTooLargeResponse,
  serviceUnavailableResponse,
} from "../errors.ts";
import {
  BodyLimitError,
  type MultipartPart,
  buildMultipartBody,
  findPart,
  newMultipartBoundary,
  partText,
  readMultipartBody,
  readRawBody,
  setPartValue,
} from "../body.ts";

/**
 * The canonical-table lookup behind every dispatch mount (ADR-019): the
 * forwarded upstream `path` is the table's shared path, and only a
 * model-scoped POST entry of the requested body kind dispatches here — the
 * wrong-kind method and the deferred group-C paths route nowhere in this
 * module. Anything else is a programming error at mount time, not a runtime
 * answer.
 */
function tableMethod(upstreamPath: string, bodyKind: "json" | "multipart"): string {
  const method = findOpenAiMethod(upstreamPath, "POST");
  if (method === undefined || method.bodyKind !== bodyKind || !method.modelScoped) {
    throw new Error(
      `"${upstreamPath}" is not a model-scoped ${bodyKind} method of the canonical table (upstreams/methods.ts, ADR-019)`,
    );
  }
  return method.path;
}

/** The JSON mount's table lookup — kept as the dispatch's named guard. */
function jsonMethod(upstreamPath: string): string {
  return tableMethod(upstreamPath, "json");
}

/** The multipart mount's table lookup (ADR-019 D6 methods). */
function multipartMethod(upstreamPath: string): string {
  return tableMethod(upstreamPath, "multipart");
}

/**
 * Client headers never handed to an upstream: the client credential (dropped
 * at the gateway edge — the upstream authenticates with its own config
 * apiKey) and hop-by-hop headers (RFC 9110 §7.6.1). The upstream additionally
 * whitelists what it actually forwards upstream.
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

// --- Trace forensics (specs/domains/observability.md) -----------------------
//
// Trace-level request forensics: shapes, sizes and hashes only — never
// payload content (SECURITY.md: the log stream never carries prompt or
// completion text). Every helper below reduces a request to counts, byte
// sizes, sha256-12 identities and structural metadata.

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
  prefixCount = 0,
): Record<string, unknown> {
  if (key === undefined || key.length === 0) return { affinityTier: "none" };
  return { affinityTier: tier, affinityKey: keyId(key), affinityPrefixes: prefixCount };
}

/** A non-empty string, else undefined — the affinity key grammar for `user`. */
function affinityUser(user: unknown): string | undefined {
  return typeof user === "string" && user.length > 0 ? user : undefined;
}

/**
 * The session-affinity key (ADR-009): the `X-Session-Id` request header when
 * present and non-empty, else the given `user` fallback (the OpenAI `user`
 * JSON field, or the multipart form part of the same name) when a non-empty
 * string, else undefined — no key, no binding, and selection is the pure
 * balancer choice. Extracted once before the failover loop: every attempt of
 * one request carries the same key.
 */
function affinityKeyFor(headers: Headers, user: unknown): string | undefined {
  const session = headers.get("x-session-id");
  if (session !== null && session.length > 0) return session;
  return affinityUser(user);
}

/**
 * One parsed, validated request body plus everything the shared dispatch
 * loop needs from it: the alias to resolve, the ADR-009 affinity key, and
 * the per-attempt upstream build — the rewritten body bytes plus the relay
 * headers for that attempt (the JSON re-serialization, or the multipart
 * rebuild with its rewritten boundary; ADR-019 D6). Built once per request;
 * `attempt` runs once per failover attempt.
 */
interface RequestBodyPlan {
  /** The client's alias — routing resolution and the per-client ACL read it. */
  readonly alias: string;
  /**
   * The affinity key (ADR-009): X-Session-Id, else the body's user, else —
   * JSON bodies with a chat history — the conversation-derived rolling-chain
   * key of `messages`.
   */
  readonly affinityKey: string | undefined;
  /**
   * The derived key's continuation candidates: carried only when the key
   * itself was derived (an explicit header/user key never consults them) and
   * handed to the routing table, which probes them when no canonical binding
   * serves — how a grown conversation finds its predecessor turn's binding.
   */
  readonly affinityPrefixes?: readonly string[];
  /** Build one attempt's body bytes and relay headers for the selected route. */
  readonly attempt: (upstreamModel: string) => { body: Uint8Array; headers: Record<string, string> };
  /** Trace-only request forensics (shapes/sizes/hashes — no payload content). */
  readonly summary: Record<string, unknown>;
  /** The affinity key's tier identity for the trace line (none/header/user/derived). */
  readonly affinityTrace: Record<string, unknown>;
}

/**
 * The JSON body plan: read the raw bytes under the cap, parse, validate the
 * OpenAI object shape and its `model`, then re-serialize per attempt with
 * the rewritten model — the only transformation routing makes (D3). Every
 * other field is forwarded as received.
 */
async function jsonPlan(raw: Request, maxBodyBytes: number): Promise<RequestBodyPlan | Response> {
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
  // Session affinity (ADR-009): the explicit key — X-Session-Id, else the
  // body's user — always wins. Only a request without one derives the key
  // from its chat history (read-only over the parsed body: a body without a
  // usable `messages` array derives nothing and stays keyless), and only the
  // derived key carries its continuation prefixes for the table to probe.
  const explicit = affinityKeyFor(raw.headers, body.user);
  const derived = explicit === undefined ? conversationAffinity(body.messages) : undefined;
  return {
    alias: body.model,
    affinityKey: explicit ?? derived?.canonical,
    affinityPrefixes: derived?.prefixes,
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
        : affinityTrace("derived", derived?.canonical, derived?.prefixes.length ?? 0),
  };
}

/**
 * The multipart body plan (ADR-019 D6): buffer the form under the cap, parse
 * it at its declared boundary, and require a non-empty `model` form part —
 * all before any upstream contact. Per attempt the `model` part is rewritten
 * and the form is rebuilt at a fresh gateway boundary with every other part's
 * bytes preserved verbatim; the relayed `Content-Type` is rewritten to the
 * rebuilt boundary. The binary payloads are never decoded, transformed or
 * logged.
 */
async function multipartPlan(raw: Request, maxBodyBytes: number): Promise<RequestBodyPlan | Response> {
  let parts: MultipartPart[];
  try {
    parts = await readMultipartBody(raw, maxBodyBytes);
  } catch (error) {
    if (error instanceof BodyLimitError) return payloadTooLargeResponse();
    return badRequestResponse("We could not parse the multipart body of your request.");
  }
  const modelPart = findPart(parts, "model");
  if (modelPart === undefined) {
    return badRequestResponse("you must provide a model parameter");
  }
  const alias = partText(modelPart);
  if (alias.length === 0) {
    return badRequestResponse("you must provide a model parameter");
  }
  const userPart = findPart(parts, "user");
  const baseHeaders = relayedRequestHeaders(raw.headers);
  return {
    alias,
    affinityKey: affinityKeyFor(raw.headers, userPart === undefined ? undefined : partText(userPart)),
    attempt: (upstreamModel) => {
      setPartValue(modelPart, Buffer.from(upstreamModel, "utf8"));
      const boundary = newMultipartBoundary();
      return {
        body: buildMultipartBody(parts, boundary),
        headers: { ...baseHeaders, "content-type": `multipart/form-data; boundary=${boundary}` },
      };
    },
    summary: {
      parts: parts.map((part) => ({
        name: part.name,
        filename: part.filename,
        bytes: part.value?.byteLength ?? 0,
      })),
    },
    affinityTrace: affinityTrace(
      raw.headers.get("x-session-id") !== null ? "header" : "user",
      affinityKeyFor(raw.headers, userPart === undefined ? undefined : partText(userPart)),
    ),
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
 * The fixed pause before a repeat pass (ADR-021), raced against the client's
 * disconnect: resolves `true` when the interval elapsed — or none was due —
 * and the repeat pass may start, `false` when the request's signal aborted,
 * before or during the pause, so the caller ends the schedule instead of
 * contacting upstreams for a client no longer listening.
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
 * One routing pass's outcome (ADR-021): the response the client receives
 * when no repeat pass follows, and whether the pass ended on a retryable
 * failure — failover exhaustion (the retained last upstream failure) or the
 * 503 all-open answer. A servable answer — a success or a relayed 4xx — is
 * never retryable: once the dispatch can hand the response to the client,
 * it is final.
 */
interface PassOutcome {
  /** The pass's answer, relayed unchanged when no repeat pass follows. */
  readonly response: Response;
  /** Whether the pass ended on an error the retry policy may repeat. */
  readonly retryable: boolean;
}

export function handleChatCompletions(
  table: RoutingTable,
  logger: pino.Logger,
  maxBodyBytes: number,
  sleep: SleepFn = defaultSleep,
): Handler<GatewayEnv> {
  return dispatch(table, logger, jsonMethod("chat/completions"), maxBodyBytes, jsonPlan, sleep);
}

export function handleCompletions(
  table: RoutingTable,
  logger: pino.Logger,
  maxBodyBytes: number,
  sleep: SleepFn = defaultSleep,
): Handler<GatewayEnv> {
  return dispatch(table, logger, jsonMethod("completions"), maxBodyBytes, jsonPlan, sleep);
}

/**
 * The shared mount for the surface's other JSON model-scoped methods
 * (ADR-019): `embeddings`, `moderations`, `images/generations`,
 * `audio/speech`, `responses`, `reasoning`. Identical resolution, ACL, failover, affinity
 * and relay rules as the two completion endpoints — the forwarded upstream
 * `path` is the canonical table's and the client path mirrors it under
 * `/llm/v1` (specs/domains/routing.md endpoint map).
 */
export function handleModelScopedJsonMethod(
  upstreamPath: string,
  table: RoutingTable,
  logger: pino.Logger,
  maxBodyBytes: number,
  sleep: SleepFn = defaultSleep,
): Handler<GatewayEnv> {
  return dispatch(table, logger, jsonMethod(upstreamPath), maxBodyBytes, jsonPlan, sleep);
}

/**
 * The shared mount for the surface's multipart model-scoped methods
 * (ADR-019 D6): `images/edits`, `images/variations`, `audio/transcriptions`,
 * `audio/translations`. Identical resolution, ACL, failover, affinity and
 * relay rules as the JSON endpoints — the body is a multipart form read under
 * the same configured cap, its `model` part rewritten per attempt and the
 * form rebuilt with every other part preserved byte-for-byte.
 */
export function handleModelScopedMultipartMethod(
  upstreamPath: string,
  table: RoutingTable,
  logger: pino.Logger,
  maxBodyBytes: number,
  sleep: SleepFn = defaultSleep,
): Handler<GatewayEnv> {
  return dispatch(table, logger, multipartMethod(upstreamPath), maxBodyBytes, multipartPlan, sleep);
}

/**
 * The shared resolution path — every model-scoped method of the canonical
 * table differs only in the forwarded upstream `path` and the body plan
 * (specs/domains/routing.md invariants); both body kinds read under the same
 * configured cap (`server.maxRequestBodyBytes`) and share one failover loop.
 */
function dispatch(
  table: RoutingTable,
  parentLogger: pino.Logger,
  upstreamPath: string,
  maxBodyBytes: number,
  readPlan: (raw: Request, maxBodyBytes: number) => Promise<RequestBodyPlan | Response>,
  sleep: SleepFn,
): Handler<GatewayEnv> {
  const logger = parentLogger.child({ component: "router" });

  return async (c: Context<GatewayEnv>) => {
    // Per-request child logger: the request id bound once, so every line
    // this dispatch logs (resolved / attempt / failover) of one request
    // carries the same correlation id (specs/domains/observability.md).
    const log = logger.child({ requestId: c.get("requestId") });
    const plan = await readPlan(c.req.raw, maxBodyBytes);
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

    // The routing-pass retry policy (ADR-021): read per request through the
    // rebuildable table — a hot-applied policy change governs the very next
    // request — and only after the 404/403 gates above (an unconfigured
    // alias has no policy by definition). `retries` counts the repeat
    // passes AFTER the first; `intervalMs` is the fixed pause before each
    // repeat pass. Without the block the first pass is the only one —
    // byte-for-byte the pre-ADR-021 dispatch.
    const policy = table.retryPolicy(alias);
    const maxPasses = (policy?.retries ?? 0) + 1;
    const intervalMs = policy?.intervalMs ?? 0;

    const affinityKey = plan.affinityKey; // ADR-009: X-Session-Id, else user, else the derived conversation key
    const affinityPrefixes = plan.affinityPrefixes; // derived keys only: continuation candidates for the table

    // One failover pass (specs/domains/load-balancing.md): one upstream per
    // attempt, advancing through the eligible routes until one answers with
    // something that is not a pre-first-byte failure. `tried` carries the
    // route ids this pass already failed on — fresh per pass, so a repeat
    // pass re-runs selection exactly like a new request (ADR-021); the body
    // stream is rebuilt per attempt (a consumed ReadableStream cannot be
    // forwarded twice).
    const runPass = async (): Promise<PassOutcome> => {
      const tried = new Set<string>();
      let lastFailure: Response | undefined;

      for (;;) {
        const selection = table.select(alias, tried, affinityKey, affinityPrefixes);
        if (selection === null) {
          if (lastFailure !== undefined) {
            // Every eligible route failed within this pass: the last
            // upstream failure is the pass's answer — relayed unchanged
            // when no repeat pass follows (ADR-021), exactly as the
            // single-upstream mapping would have delivered it.
            log.debug(
              { alias, attempts: tried.size, upstreamId: c.get("upstreamId") },
              "every eligible route failed — the pass ends on the last upstream failure",
            );
            return { response: lastFailure, retryable: true };
          }
          // Nothing was eligible from the start: every route of the alias is
          // circuit-open (cooldown or half-open probe in flight) — answered
          // without any upstream contact. On a repeat pass (ADR-021) the
          // context still carries the previous pass's last resolved
          // upstream — cleared here so the request-handled line attributes
          // this no-contact answer to no upstream.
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
        // as received — re-serialized JSON, or the multipart form rebuilt at
        // a fresh boundary with its other parts byte-for-byte (ADR-019 D6).
        const { body, headers } = plan.attempt(selection.upstreamModel);
        const request: ProxyRequest = {
          path: upstreamPath,
          method: "POST",
          body: new Response(body).body ?? undefined,
          headers,
        };

        let response: Response;
        const attemptStarted = Date.now();
        try {
          // The upstream never rejects — it answers with a relayed upstream
          // response or a synthesized 502/504 envelope
          // (specs/domains/upstreams/upstream-contract.md). A rejection is a
          // contract violation: mark the route failed, then let the app's
          // error middleware map it (the single error-mapping place).
          response = await selection.upstream.forward(request);
        } catch (error) {
          table.report(selection, false, affinityKey, affinityPrefixes);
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
            status: response.status,
            contentType: response.headers.get("content-type") ?? undefined,
            retryAfterSeconds: retryAfterSecondsOf(response.headers),
            attemptMs,
          },
          "upstream attempt completed",
        );
        if (isPreFirstByteFailure(response)) {
          // Pre-first-byte failure: the attempt fails over to the next eligible
          // route. Whether it also poisons the route's health is the failure's
          // class — a relayed 429 is a quota refusal (the route is reachable;
          // the refusal names the session or budget), only a 5xx proves the
          // route broken (specs/domains/load-balancing.md). The failed response
          // is retained as the relay candidate for failover exhaustion; the
          // failure it supersedes is discarded (its body cancelled — the
          // client would never have seen it).
          table.report(selection, false, affinityKey, affinityPrefixes, {
            status: response.status,
            poisoning: isRoutePoisoningFailure(response),
          });
          tried.add(selection.routeId);
          if (lastFailure !== undefined) void lastFailure.body?.cancel();
          lastFailure = response;
          log.warn(
            {
              alias,
              upstreamId: selection.upstream.id,
              upstreamModel: selection.upstreamModel,
              status: response.status,
              retryAfterSeconds: retryAfterSecondsOf(response.headers),
              attempt: tried.size,
            },
            "pre-first-byte upstream failure — failing over to the next route",
          );
          continue;
        }

        // A servable answer — final at the pass level too (ADR-021): relay
        // unchanged; once this crosses to the client (or streams) there is
        // no failover and no repeat pass.
        table.report(selection, true, affinityKey, affinityPrefixes);
        if (lastFailure !== undefined) void lastFailure.body?.cancel();
        return { response, retryable: false };
      }
    };

    // The routing-pass loop (ADR-021): pass 1 runs exactly like the
    // pre-ADR-021 dispatch; a failed pass may be followed by up to
    // `retries` repeat passes, each after the fixed `intervalMs` pause —
    // the pass failure line and the repeat-pass line carry only log-safe
    // fields (alias, the relayed status, the pass counters — SECURITY.md:
    // never bodies, never credentials). The pause races the client's
    // signal: a request disconnected between or during passes ends the
    // schedule right there — no further pass contacts upstreams for a
    // connection nobody reads from — and the accumulated error is relayed
    // unchanged, exactly the answer the passes run out would have given.
    // A scheduled repeat pass discards the failed pass's unsent answer
    // (cancelled after the pause, before the next pass starts fresh).
    const signal = c.req.raw.signal;
    for (let pass = 1; ; pass++) {
      const outcome = await runPass();
      if (!outcome.retryable || pass >= maxPasses) {
        return outcome.response;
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
        return outcome.response;
      }
      void outcome.response.body?.cancel();
      log.info({ alias, pass: pass + 1, maxPasses, intervalMs }, "retry routing pass starting");
    }
  };
}
