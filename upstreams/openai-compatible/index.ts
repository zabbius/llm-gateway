/**
 * The MVP provider upstream: a pure HTTP proxy in front of any upstream that
 * speaks the OpenAI API (base URL + API key), relaying requests and responses
 * — including SSE streams — unchanged
 * (specs/domains/upstreams/openai-compatible.md).
 *
 * Header policy (out): exactly one credential — the configured `apiKey` as a
 * `Bearer` token — plus the client's `Content-Type` and `Accept` relayed.
 * Nothing else from the client request is forwarded: the client's own
 * `Authorization` and hop-by-hop headers never reach upstream, and the apiKey
 * never appears in logs or in any response returned to the client.
 *
 * Failure mapping (never fabricates a success): an upstream 4xx/5xx with a
 * JSON body is relayed byte-for-byte with its original status; an upstream
 * error body that is not relayable JSON (HTML / empty / wrong type) becomes
 * a synthesized `502 upstream_error`; an unreachable upstream or a timeout
 * becomes a synthesized `504 upstream_timeout`; a TLS verification failure
 * on a pinned upstream becomes a synthesized `502 upstream_tls_error`
 * (ADR-004); a configured outbound proxy that refused or failed the
 * connection becomes a synthesized `502 upstream_proxy_error` (ADR-015).
 * One attempt per request handed to the upstream — the boundary never
 * re-dials; repeat attempts are only the ADR-021 dispatch-level repeat
 * passes above (specs/decisions/021-model-retry-policy.md).
 *
 * Outbound proxy (`config.proxy`, ADR-015): every outbound call — forwards,
 * both probe legs, listings, pinned or not — goes through the configured
 * `http://` or `socks5://` proxy. The transport resolves lazily on the
 * first call (`resolveProxyTransport`: an `http://` value is handed to
 * fetch as-is, a `socks5://` value starts its loopback HTTP→SOCKS5 bridge
 * then); the unpinned path is `fetch(url, { proxy })`, the pinned path
 * opens its TLS socket through a CONNECT tunnel (`tls-pinning.ts`);
 * `dispose()` stops a started bridge.
 *
 * The type's config grammar lives beside this implementation in
 * `./config.ts` (ADR-018); this file exports the complete upstream plugin —
 * `openaiCompatibleModule` (`{ type, descriptor, factory }`) — that the
 * entry point's bundle carries as-is.
 */
import type pino from "pino";
import type {
  Upstream,
  UpstreamConfig,
  ModelEntry,
  ProxyRequest,
  UpstreamStatus,
  UpstreamFactory,
} from "../upstream.ts";
import type { ErrorEnvelope } from "../../src/types.ts";
import type { GatewayUpstreamModule } from "../../src/config/schema.ts";
import { openaiCompatibleDescriptor } from "./config.ts";
import { PROXY_DIAL_FAILED_HEADER, PROXY_DIAL_FAILED_MARKER } from "../socks-bridge.ts";
import { parseProxyUrl, resolveProxyTransport, UpstreamProxyError, type ProxyTransport } from "../proxy.ts";
import { isTlsFailure, pinnedUpstreamRequest } from "../tls-pinning.ts";

/** The type key this module serves. */
export const OPENAI_COMPATIBLE_TYPE = "openai-compatible";

/**
 * The complete upstream plugin for this module (ADR-018): `type` +
 * descriptor + factory. The entry point's bundle carries it as-is; an
 * external submodule exporting the same shape is indistinguishable to the
 * grammar and to the registry.
 */
export const openaiCompatibleModule: GatewayUpstreamModule<UpstreamFactory> = {
  type: OPENAI_COMPATIBLE_TYPE,
  descriptor: openaiCompatibleDescriptor,
  factory: (entry, logger) => new OpenAICompatibleUpstream(entry, logger),
};

/** The `listModels()` probe inside `connect()` (startup; non-fatal on expiry). */
export const CONNECT_PROBE_TIMEOUT_MS = 10_000;
/** The pinned TLS handshake budget of one upstream connection (ADR-004). */
export const PIN_PROBE_TIMEOUT_MS = 10_000;
/** Non-streaming `forward()` end-to-end; for streams — until response headers arrive. */
export const FORWARD_TIMEOUT_MS = 120_000;
/** Once streaming: maximum silence between SSE chunks (no total cap). */
export const STREAM_IDLE_TIMEOUT_MS = 300_000;

/**
 * Test seam for the fixed MVP constants — never populated from config
 * (making the budgets configurable is a contract change,
 * specs/contracts/gateway-upstream.md, Breaking Change Checklist item 7).
 */
export interface OpenAICompatibleTimeouts {
  connectProbeMs?: number;
  pinProbeMs?: number;
  forwardMs?: number;
  streamIdleMs?: number;
}

/**
 * Request init for one upstream fetch (`upstreamFetch`'s contract): the
 * pinned path may add TLS options, nothing else is transformed. A
 * configured proxy adds Bun's `proxy` field (`fetch(url, { ...init, proxy })`)
 * — never a header, never a URL rewrite.
 */
interface UpstreamRequestInit {
  method: string;
  headers: Record<string, string>;
  body?: ReadableStream<Uint8Array>;
  signal: AbortSignal;
  redirect: "manual";
}

/** Request headers relayed from the client call to upstream (whitelist). */
const RELAYED_REQUEST_HEADERS: readonly string[] = ["content-type", "accept"];

/** Hop-by-hop headers — never forwarded in either direction (RFC 9110 §7.6.1). */
const HOP_BY_HOP_HEADERS: readonly string[] = [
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

/**
 * Response-framing headers that describe the WIRE body, not the decoded one.
 * The plain-fetch transport (`upstreamFetch` without a pin) is Bun's `fetch`,
 * which decodes `gzip`/`deflate`/`br`/`zstd` transparently while keeping the
 * upstream's `content-encoding` header and the pre-decode `content-length` —
 * both become lies about the body this module then relays, so the boundary
 * strips them (`stripWireFramingHeaders`). The pinned transport is node's
 * `http.request` over the verified socket: it never advertises
 * `Accept-Encoding` and its body stays exactly as the upstream sent it, so
 * its `content-encoding` (when a server compresses unasked) stays accurate
 * and is relayed untouched by `relayedResponseHeaders`.
 */
const WIRE_FRAMING_HEADERS: readonly string[] = ["content-encoding", "content-length"];

export class OpenAICompatibleUpstream implements Upstream {
  readonly id: string;
  readonly type: UpstreamConfig["type"];

  private readonly baseUrl: string;
  private readonly apiKey: string;
  /** Non-empty config pin (ADR-004); undefined — and never enforced — when absent/empty. */
  private readonly tlsFingerprint: string | undefined;
  /** The configured outbound proxy URL (ADR-015); undefined → direct connections. */
  private readonly proxyUrl: string | undefined;
  /**
   * The resolved proxy transport — lazily, on the first outbound call: an
   * `http://` value resolves to itself, a `socks5://` value starts its
   * loopback bridge then (nothing listens before the first request).
   * `dispose()` stops a started bridge; the next call would re-resolve.
   */
  private transport: ProxyTransport | undefined;
  private readonly logger: pino.Logger;
  private readonly timeouts: Required<OpenAICompatibleTimeouts>;
  /** The frozen startup snapshot `connect()` retained; undefined before it ran or when the probe failed. */
  private snapshot: UpstreamStatus | undefined;

  /** Trace gate — defensive over capture-fake loggers without isLevelEnabled. */
  private get traceOn(): boolean {
    return typeof this.logger.isLevelEnabled === "function" && this.logger.isLevelEnabled("trace");
  }

  constructor(config: UpstreamConfig, logger: pino.Logger, timeouts: OpenAICompatibleTimeouts = {}) {
    this.id = config.id;
    this.type = config.type;
    this.baseUrl = config.baseUrl;
    this.apiKey = config.apiKey;
    this.tlsFingerprint =
      config.tlsFingerprint !== undefined && config.tlsFingerprint.length > 0
        ? config.tlsFingerprint
        : undefined;
    this.proxyUrl = config.proxy;
    this.logger = logger;
    this.timeouts = {
      connectProbeMs: timeouts.connectProbeMs ?? CONNECT_PROBE_TIMEOUT_MS,
      pinProbeMs: timeouts.pinProbeMs ?? PIN_PROBE_TIMEOUT_MS,
      forwardMs: timeouts.forwardMs ?? FORWARD_TIMEOUT_MS,
      streamIdleMs: timeouts.streamIdleMs ?? STREAM_IDLE_TIMEOUT_MS,
    };
  }

  /**
   * Startup probe: two legs fetched in parallel within the probe budget —
   * the standard OpenAI `GET {baseUrl}/models` and the LM Studio native
   * `GET {baseUrl-without-/v1}/api/v0/models`, merged native-first by exact
   * id (`fetchMergedModels`). The standard leg is the probe of record: when
   * it fails, the probe rejects with a log-safe reason — the registry
   * records the outcome (`UpstreamStatus`), logs the warning naming type
   * and id, and starts up regardless (specs/contracts/gateway-management.md;
   * every upstream call re-attempts the provider, so a degraded upstream
   * still serves requests). The native leg never fails the probe: any
   * 4xx/5xx, transport failure, over-bound body, or unparseable answer
   * silently skips it (debug log) — so a provider without the LM Studio
   * native REST API (plain OpenAI et al.) probes through the standard leg
   * alone.
   *
   * On success the fetched model list is retained as an immutable snapshot
   * (`status()`): the entries and the array are frozen at creation, so the
   * startup catalog cannot drift afterward. A failed probe retains no
   * snapshot at all.
   */
  async connect(): Promise<void> {
    const models = await this.fetchMergedModels(this.timeouts.connectProbeMs);
    this.snapshot = Object.freeze({
      id: this.id,
      type: this.type,
      probe: "ok",
      models: Object.freeze(models.map((model) => Object.freeze(model))),
    });
    this.logger.info({ models: models.length }, "startup probe ok — upstream reachable");
  }

  /**
   * The frozen startup snapshot retained by `connect()`: an ok probe carries
   * the model catalog; a failed probe — or any call before `connect()` ran —
   * retains nothing (`undefined`, no catalog).
   */
  status(): UpstreamStatus | undefined {
    return this.snapshot;
  }

  /**
   * Release what the instance owns that outlives a request: the loopback
   * listener of a `socks5://` proxy's bridge (nothing to release for a
   * direct or `http://` connection). The registry calls it when a runtime
   * CRUD write replaces or removes the instance (ADR-013); a request that
   * still arrives afterwards re-resolves the transport lazily.
   */
  dispose(): void {
    const transport = this.transport;
    this.transport = undefined;
    if (transport?.kind === "socks5") transport.bridge.stop();
  }

  /**
   * Fresh on-demand re-probe (`Upstream.discover`, optional contract
   * method): both probe legs again, in parallel, merged native-first — the
   * same fetch+merge helper `connect()` runs. Resolves with newly fetched
   * entries; it never writes the startup snapshot (`status()` keeps exactly
   * what `connect()` retained). Rejects with a log-safe reason when the
   * standard leg fails; a failing native leg alone is a silent skip, never
   * a rejection.
   */
  async discover(): Promise<readonly ModelEntry[]> {
    return this.fetchMergedModels(this.timeouts.connectProbeMs);
  }

  /**
   * Provider-native model list, ids unprefixed. Failures here degrade the
   * upstream's contribution to `GET /v1/models` (the aggregation catches and
   * logs; the rest of the list still returns 200).
   */
  listModels(): Promise<ModelEntry[]> {
    return this.fetchModels(this.timeouts.forwardMs);
  }

  /**
   * Pure pass-through of one OpenAI-protocol request, streamed end to end.
   * The forward budget covers the call until upstream response headers
   * arrive (for streams) or the whole non-streaming body; once SSE is
   * flowing, only the idle budget applies — a stall longer than it aborts
   * the upstream request and simply ends the client stream (no JSON error
   * after SSE started). A client disconnect cancels the upstream request.
   */
  async forward(request: ProxyRequest): Promise<Response> {
    const controller = new AbortController();
    let forwardTimedOut = false;
    const forwardTimer = setTimeout(() => {
      forwardTimedOut = true;
      controller.abort();
    }, this.timeouts.forwardMs);
    forwardTimer.unref();
    const forwardStarted = Date.now();
    const traceEnabled = this.traceOn;
    if (traceEnabled) {
      // Outbound forensics: header NAMES only (never values — the apiKey
      // rides here), body identity stays at the dispatcher's seam.
      this.logger.trace(
        { path: request.path, method: request.method, headerNames: Object.keys(this.outHeaders(request.headers)) },
        "outbound request to the upstream",
      );
    }

    let upstream: Response;
    try {
      upstream = await this.upstreamFetch(this.upstreamUrl(request.path), {
        method: request.method,
        headers: this.outHeaders(request.headers),
        body: request.body,
        signal: controller.signal,
        redirect: "manual",
        ...(request.body === undefined ? {} : { duplex: "half" as const }),
      });
    } catch (error) {
      clearTimeout(forwardTimer);
      if (traceEnabled) this.logger.trace({ path: request.path, ms: Date.now() - forwardStarted }, "outbound request failed before response headers");
      if (forwardTimedOut) return this.unreachableResponse(error, true, { path: request.path, elapsedMs: Date.now() - forwardStarted });
      // a proxy failure is its own fact (ADR-015): the upstream was never
      // reached because the configured proxy refused or failed the
      // connection — neither a timeout nor a relayable upstream body, and
      // never the upstream's verdict.
      if (isProxyFailure(error)) return this.proxyFailureResponse(error);
      // a TLS verification failure on a PINNED upstream is its own fact —
      // it is not a timeout and not a relayable upstream body (ADR-004).
      // Without a pin the pre-existing mapping stays: any TLS failure is
      // just "unreachable" (504 upstream_timeout).
      if (this.tlsFingerprint !== undefined && isTlsFailure(error)) return this.tlsFailureResponse(error);
      return this.unreachableResponse(error, false, { path: request.path, elapsedMs: Date.now() - forwardStarted });
    }

    const contentType = upstream.headers.get("content-type") ?? "";
    const isEventStream = contentType.includes("text/event-stream");
    const relayedHeaders = relayedResponseHeaders(upstream.headers);
    if (traceEnabled) {
      this.logger.trace(
        {
          status: upstream.status,
          contentType: contentType || undefined,
          sse: isEventStream,
          ms: Date.now() - forwardStarted,
        },
        "upstream response headers arrived",
      );
    }

    // Trace tap for a relayed upstream error body (status >= 400): the body
    // still relays untouched — one tee branch drains a capped copy so the
    // log carries the failure reason (code/message; SECURITY.md allows
    // failure reasons, never payload content).
    let relaySource = upstream.body;
    if (traceEnabled && upstream.status >= 400 && relaySource !== null) {
      const [relayBranch, tapBranch] = relaySource.tee();
      relaySource = relayBranch;
      void this.traceErrorBodyTap(tapBranch, upstream.status);
    }
    const relayUpstream =
      relaySource === upstream.body
        ? upstream
        : new Response(relaySource, {
            status: upstream.status,
            statusText: upstream.statusText,
            headers: upstream.headers,
          });

    // a socks5 bridge answers a failed SOCKS dial with a marked 502 — a
    // proxy failure fetch can only see as a response, since the proxy
    // exchange itself succeeded (only the absolute-URI path can carry it)
    const dialFailure = proxyDialFailure(upstream);
    if (dialFailure !== undefined) {
      clearTimeout(forwardTimer);
      void upstream.body?.cancel();
      return this.proxyFailureResponse(dialFailure);
    }

    if (upstream.status >= 400 && !isJsonContentType(contentType)) {
      clearTimeout(forwardTimer);
      void upstream.body?.cancel();
      this.logger.error(
        { upstreamStatus: upstream.status, code: "upstream_error" },
        "upstream error body is not relayable JSON — synthesizing 502",
      );
      return synthesizedError(
        502,
        "upstream_error",
        `upstream "${this.id}" returned a non-JSON error body (HTTP ${upstream.status})`,
      );
    }

    if (isEventStream) {
      // Streaming: the total budget stops at the headers; an idle watchdog
      // takes over — aborting the upstream request when no chunk arrives in
      // time and ending the client stream gracefully.
      clearTimeout(forwardTimer);
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const disarmIdle = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };
      const armIdle = () => {
        disarmIdle();
        idleTimer = setTimeout(() => {
          idleTimer = undefined;
          controller.abort();
        }, this.timeouts.streamIdleMs);
        idleTimer.unref();
      };

      const chunks = { count: 0, bytes: 0 };
      const body = relayBody(relayUpstream, {
        onChunk: (n) => {
          chunks.count += 1;
          chunks.bytes += n;
          armIdle();
        },
        onEnd: () => {
          disarmIdle();
          if (traceEnabled) {
            this.logger.trace({ status: upstream.status, sseChunks: chunks.count, sseBytes: chunks.bytes }, "sse relayed to the client");
          }
        },
        gracefulError: true,
        clientCancel: () => {
          disarmIdle();
          controller.abort();
        },
      });
      armIdle();
      return new Response(body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: relayedHeaders,
      });
    }

    // Non-streaming: the forward budget stays armed until the body is fully
    // relayed (end-to-end budget) and is cleared the moment the body ends.
    const relayed = { bytes: 0 };
    const body = relayBody(relayUpstream, {
      onChunk: (n) => {
        relayed.bytes += n;
      },
      onEnd: () => {
        clearTimeout(forwardTimer);
        if (traceEnabled) {
          this.logger.trace({ status: upstream.status, bodyBytes: relayed.bytes }, "body relayed to the client");
        }
      },
      gracefulError: false,
      clientCancel: () => {
        clearTimeout(forwardTimer);
        controller.abort();
      },
    });
    return new Response(body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: relayedHeaders,
    });
  }

  /**
   * The standard leg, `GET {baseUrl}/models` within `timeoutMs`: the probe
   * of record inside `fetchMergedModels()`, and the whole serve path of
   * `listModels()` (unchanged — one leg, provider-native entries).
   */
  private async fetchModels(timeoutMs: number): Promise<ModelEntry[]> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref();

    let upstream: Response;
    try {
      upstream = await this.upstreamFetch(this.upstreamUrl("models"), {
        method: "GET",
        headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json" },
        signal: controller.signal,
        redirect: "manual",
      });
    } catch (error) {
      clearTimeout(timer);
      throw new Error(`upstream "${this.id}" is unreachable: ${timedOut ? "timeout" : describeFailure(error)}`);
    }

    if (!upstream.ok) {
      clearTimeout(timer);
      void upstream.body?.cancel();
      const dialFailure = proxyDialFailure(upstream);
      if (dialFailure !== undefined) {
        throw new Error(`upstream "${this.id}" is unreachable: ${describeFailure(dialFailure)}`);
      }
      throw new Error(`model list request failed with HTTP ${upstream.status}`);
    }

    try {
      const parsed = (await upstream.json()) as { data?: unknown };
      const entries = parsed?.data;
      if (!Array.isArray(entries)) {
        throw new Error(`model list response has no "data" array`);
      }
      return entries.map(toModelEntry);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The probe fetch both `connect()` and `discover()` run: the standard
   * `GET {baseUrl}/models` leg and the LM Studio native leg start together
   * (the legs are parallel — the wait is the slower leg, not the sum) and
   * the answers merge native-first by exact id. Only the standard leg can
   * fail the call; the native leg degrades to a silent skip (debug log).
   */
  private async fetchMergedModels(timeoutMs: number): Promise<ModelEntry[]> {
    const standardLeg = this.fetchModels(timeoutMs);
    const nativeLeg = this.fetchNativeModels(timeoutMs).catch((error: unknown) => {
      // The LM Studio native REST API is absent or failing — a fact worth a
      // debug line, never a probe failure; the standard leg alone still
      // probes. The reason is log-safe (status fact / describe(error)).
      this.logger.debug(
        { reason: describe(error) },
        "native model leg skipped — LM Studio /api/v0/models unavailable",
      );
      return [];
    });
    const [standard, native] = await Promise.all([standardLeg, nativeLeg]);
    return mergeEntries(standard, native);
  }

  /**
   * The LM Studio native leg: `GET {nativeApiRoot}/api/v0/models` with the
   * configured `apiKey` as the Bearer credential and the probe budget as
   * the timeout. The answer is read bounded (`NATIVE_MODELS_MAX_BYTES`).
   * Anything else — 4xx/5xx, transport failure, timeout, over-bound or
   * unparseable body — rejects and the caller silently skips the leg.
   */
  private async fetchNativeModels(timeoutMs: number): Promise<ModelEntry[]> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref();

    let upstream: Response;
    try {
      upstream = await this.upstreamFetch(this.nativeModelsUrl(), {
        method: "GET",
        headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json" },
        signal: controller.signal,
        redirect: "manual",
      });
    } catch (error) {
      clearTimeout(timer);
      throw new Error(`native model list request failed: ${timedOut ? "timeout" : describeFailure(error)}`);
    }

    if (!upstream.ok) {
      clearTimeout(timer);
      void upstream.body?.cancel();
      const dialFailure = proxyDialFailure(upstream);
      if (dialFailure !== undefined) {
        throw new Error(`native model list request failed: ${describeFailure(dialFailure)}`);
      }
      throw new Error(`native model list request failed with HTTP ${upstream.status}`);
    }

    try {
      const text = await readBoundedText(upstream, NATIVE_MODELS_MAX_BYTES);
      const parsed = JSON.parse(text) as { data?: unknown };
      const entries = parsed?.data;
      if (!Array.isArray(entries)) {
        throw new Error(`native model list response has no "data" array`);
      }
      return entries.map(toModelEntry);
    } catch (error) {
      // a JSON syntax error is a body-shape fact — normalize it to the same
      // log-safe shape every other native-leg failure carries
      throw error instanceof SyntaxError ? new Error("native model list response is not valid JSON") : error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The LM Studio native REST root: the config `baseUrl` minus its trailing
   * `/v1` segment (LM Studio serves the OpenAI protocol under `/v1` and its
   * own REST API under `/api/v0` on the same port). A `baseUrl` without the
   * `/v1` suffix probes `{baseUrl}/api/v0/models` as-is.
   */
  private nativeModelsUrl(): string {
    const base = this.baseUrl.endsWith("/v1") ? this.baseUrl.slice(0, -"/v1".length) : this.baseUrl;
    return `${base}/api/v0/models`;
  }

  private upstreamUrl(path: string): string {
    return `${this.baseUrl}/${path}`;
  }

  /**
   * The upstream's only upstream fetch. Without a pin it is plain `fetch`
   * — through the configured proxy when there is one (`fetch(url, { proxy })`,
   * ADR-015); with a pin (ADR-004) the request runs over a connection the
   * pinning module verifies itself (`pinnedUpstreamRequest`): fetch's TLS
   * layer cannot express pin-only semantics, so the socket is opened there,
   * its certificate's SPKI pin is checked before any byte — hence any
   * credential — is written, and the verified socket carries the request.
   * With a proxy that socket comes from a CONNECT tunnel through it.
   *
   * A configured proxy is resolved here, lazily, on the first call: an
   * `http://` value is used as-is, a `socks5://` value starts its loopback
   * bridge (`resolveProxyTransport`). A proxy URL that fails its defensive
   * re-parse rejects with `UpstreamProxyError` — the caller maps it.
   *
   * The plain-fetch branch normalizes the response through
   * `stripWireFramingHeaders` (Bun decodes the body, the wire framing
   * headers must not survive); the pinned branch relays the response
   * headers as the upstream sent them (its body is the wire body).
   */
  private upstreamFetch(url: string, init: UpstreamRequestInit): Promise<Response> {
    let proxy: string | undefined;
    try {
      proxy = this.proxyFetchUrl();
    } catch (error) {
      return Promise.reject(error);
    }
    const pin = this.tlsFingerprint;
    // a pin on a plain-http baseUrl stays valid config but is inert (ADR-004)
    if (pin === undefined || !url.startsWith("https:")) {
      return fetch(url, proxy === undefined ? init : { ...init, proxy }).then(stripWireFramingHeaders);
    }
    return pinnedUpstreamRequest(url, init, pin, this.timeouts.pinProbeMs, proxy === undefined ? {} : { proxy });
  }

  /**
   * What `fetch({ proxy })` (and the pinned path's CONNECT) must be handed
   * for the configured proxy — the `fetchUrl` of the transport resolved on
   * first use: the proxy URL itself for `http://`, the loopback bridge's URL
   * for `socks5://`. Undefined without a configured proxy.
   */
  private proxyFetchUrl(): string | undefined {
    if (this.proxyUrl === undefined) return undefined;
    this.transport ??= resolveProxyTransport(this.proxyUrl, { logger: this.logger });
    return this.transport.fetchUrl;
  }

  /**
   * Proxy failure — the configured proxy refused the CONNECT, could not dial
   * through SOCKS, or is unusable → synthesized `502 upstream_proxy_error`.
   * The message states the fact for the client and names neither
   * credentials nor the target's bytes; the log line carries the proxy's
   * scheme/host:port (a proxy URL may not carry credentials — the config
   * grammar forbids them — so none can reach the log either).
   */
  private proxyFailureResponse(error: unknown): Response {
    const reason = describe(error);
    const proxy = this.proxyLogFields();
    this.logger.error(
      { code: "upstream_proxy_error", reason, ...(proxy === undefined ? {} : { proxy }) },
      "upstream proxy failed — synthesizing 502",
    );
    return synthesizedError(
      502,
      "upstream_proxy_error",
      `upstream "${this.id}" is unreachable through its configured proxy`,
    );
  }

  /** The proxy's scheme/host:port for log lines; undefined without a (parseable) proxy. */
  private proxyLogFields(): { scheme: string; host: string; port: number } | undefined {
    if (this.proxyUrl === undefined) return undefined;
    try {
      const parsed = parseProxyUrl(this.proxyUrl);
      return { scheme: parsed.protocol.slice(0, -1), host: parsed.host, port: parsed.port };
    } catch {
      return undefined;
    }
  }

  /** Upstream TLS verification failed → synthesized `502 upstream_tls_error`. */
  private tlsFailureResponse(error: unknown): Response {
    const reason = error instanceof Error ? error.message : String(error);
    this.logger.error({ code: "upstream_tls_error", reason }, "upstream TLS verification failed — synthesizing 502");
    return synthesizedError(
      502,
      "upstream_tls_error",
      `upstream "${this.id}" TLS certificate does not match the configured tlsFingerprint pin`,
    );
  }

  /**
   * Outbound headers: the configured `apiKey` as the only credential, plus
   * the whitelisted relayed headers. A client-supplied `Authorization` (or
   * any other header) is never forwarded.
   */
  private outHeaders(relayed: Record<string, string>): Record<string, string> {
    const lowerCased = new Map<string, string>();
    for (const [name, value] of Object.entries(relayed)) {
      lowerCased.set(name.toLowerCase(), value);
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${this.apiKey}` };
    for (const name of RELAYED_REQUEST_HEADERS) {
      const value = lowerCased.get(name);
      if (value !== undefined) {
        headers[name] = value;
      }
    }
    return headers;
  }

  /**
   * Upstream unreachable / timed out → synthesized `504 upstream_timeout`.
   * The error line stays the two-field fact (`{ code, reason }`); at trace
   * level the connection forensics line adds the error's identity and
   * bounded cause chain, the elapsed clock of the failed call, the upstream
   * host and the outbound path — payload-free throughout.
   */
  private unreachableResponse(
    error: unknown,
    timedOut: boolean,
    trace: { path: string; elapsedMs: number },
  ): Response {
    const reason = timedOut ? "timeout" : describe(error);
    this.logger.error({ code: "upstream_timeout", reason }, "upstream unreachable — synthesizing 504");
    if (this.traceOn) {
      const { errName, errMessage, errCause } = errorForensics(error);
      this.logger.trace(
        {
          code: "upstream_timeout",
          timedOut,
          errName,
          errMessage,
          errCause,
          elapsedMs: trace.elapsedMs,
          host: hostOf(this.baseUrl),
          path: trace.path,
        },
        "upstream unreachable — connection forensics",
      );
    }
    return synthesizedError(504, "upstream_timeout", `upstream "${this.id}" is unreachable: ${reason}`);
  }

  /**
   * Trace tap over a relayed upstream error body (tee branch): drain up to
   * 16 KiB, decode, and log the envelope's `code`/`message` — the failure
   * reason the trace exists for (payload content never leaves this path:
   * error envelopes are upstream verdicts, not client prompts).
   */
  private async traceErrorBodyTap(tap: ReadableStream<Uint8Array>, status: number): Promise<void> {
    const reader = tap.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        parts.push(next.value);
        total += next.value.byteLength;
        if (total >= 16384) {
          void reader.cancel();
          break;
        }
      }
    } catch {
      // the client may cancel the relayed branch — the tap dies with it
      return;
    }
    let code: string | undefined;
    let message: string | undefined;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(concatBytes(parts))) as {
        error?: { code?: unknown; message?: unknown };
        message?: unknown;
      };
      const envelope = (parsed.error ?? parsed) as { code?: unknown; message?: unknown };
      if (typeof envelope.code === "string") code = envelope.code;
      if (typeof envelope.message === "string") message = envelope.message.slice(0, 200);
    } catch {
      // not JSON — statuses and sizes still tell the story
    }
    this.logger.trace(
      { status, bodyBytes: total, upstreamError: { code, message } },
      "relayed upstream error body",
    );
  }
}

/** Concatenate byte chunks for a bounded trace tap (error-envelope decode). */
function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/**
 * Relay an upstream body chunk-by-chunk, unbuffered: one `reader.read()` per
 * consumer pull, no reordering, no parsing. `gracefulError` picks the
 * mid-stream failure semantics: SSE streams end cleanly (no JSON error after
 * SSE started); non-streaming bodies surface the error (never a silently
 * truncated 2xx). Client cancellation aborts the upstream request.
 */
function relayBody(
  upstream: Response,
  hooks: {
    /** Called per relayed chunk with the chunk's byte length (trace counters). */
    onChunk?: (bytes: number) => void;
    onEnd: () => void;
    gracefulError: boolean;
    clientCancel: () => void;
  },
): ReadableStream<Uint8Array> {
  if (upstream.body === null) {
    hooks.onEnd();
    return new ReadableStream<Uint8Array>({ start(controller) {
      controller.close();
    } });
  }
  const reader = upstream.body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          hooks.onEnd();
          controller.close();
          return;
        }
        hooks.onChunk?.(next.value?.byteLength ?? 0);
        controller.enqueue(next.value);
      } catch (error) {
        hooks.onEnd();
        if (hooks.gracefulError) {
          controller.close();
        } else {
          controller.error(error);
        }
        return;
      }
    },
    cancel() {
      hooks.onEnd();
      hooks.clientCancel();
    },
  });
}

/** Upstream response headers relayed unchanged, minus hop-by-hop headers.
 *  The body-framing headers (`content-encoding`/`content-length`) have been
 *  settled at the `upstreamFetch` boundary already: the plain-fetch transport
 *  strips them (its body arrives Bun-decoded), the pinned transport keeps
 *  them (its body arrives exactly as sent). */
function relayedResponseHeaders(upstream: Headers): Headers {
  const headers = new Headers();
  for (const [name, value] of upstream.entries()) {
    if (!HOP_BY_HOP_HEADERS.includes(name.toLowerCase())) {
      headers.append(name, value);
    }
  }
  return headers;
}

/**
 * The plain-fetch transport's response normalization: Bun's `fetch` decodes
 * `gzip`/`deflate`/`br`/`zstd` transparently yet keeps the upstream's
 * `content-encoding` header and the pre-decode `content-length` — headers of
 * a body the client will never see. Relaying them as-is makes a
 * decompressing client (Go's net/http, the OpenAI SDKs) read the decoded
 * bytes as gzip (`gzip: invalid header`) or truncate at the compressed byte
 * count, so the boundary rebuilds the response without them; every other
 * header, the status and the (already decoded) body pass through untouched.
 */
function stripWireFramingHeaders(upstream: Response): Response {
  // a response without a wire encoding carries accurate framing — pass it
  // through untouched (its content-length stays; nothing was ever decoded)
  if (upstream.headers.get("content-encoding") === null) return upstream;
  const headers = new Headers();
  for (const [name, value] of upstream.headers.entries()) {
    if (!WIRE_FRAMING_HEADERS.includes(name.toLowerCase())) {
      headers.append(name, value);
    }
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

/** True when the content-type names JSON (`application/json`, `…+json`). */
function isJsonContentType(contentType: string): boolean {
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

/**
 * A gateway-generated failure in the OpenAI error envelope
 * (the `ErrorEnvelope` shape of src/types.ts and
 * specs/contracts/client-gateway.md; type "api_error" per
 * specs/contracts/gateway-upstream.md error propagation table;
 * "upstream_tls_error" per ADR-004 for a pinned upstream whose TLS
 * verification failed; "upstream_proxy_error" per ADR-015 for a configured
 * outbound proxy that refused or failed the connection).
 */
function synthesizedError(
  status: 502 | 504,
  code: "upstream_error" | "upstream_timeout" | "upstream_tls_error" | "upstream_proxy_error",
  message: string,
): Response {
  const body = JSON.stringify({ error: { message, type: "api_error", code } } satisfies ErrorEnvelope);
  return new Response(body, { status, headers: { "content-type": "application/json" } });
}

/** The read bound of one LM Studio native model-list answer (1 MiB). */
const NATIVE_MODELS_MAX_BYTES = 1024 * 1024;

/**
 * Merge the two probe legs, native-first: entries the LM Studio native leg
 * reported come first, then the standard-leg entries whose exact ids the
 * native leg did not already provide — a native entry shadows the
 * standard-leg twin with the same exact id (first occurrence wins).
 */
function mergeEntries(standard: readonly ModelEntry[], native: readonly ModelEntry[]): ModelEntry[] {
  const seen = new Set<string>();
  const merged: ModelEntry[] = [];
  for (const entry of [...native, ...standard]) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    merged.push(entry);
  }
  return merged;
}

/**
 * Read a response body as text, refusing more than `maxBytes` bytes: the
 * reader is cancelled and an error thrown the moment the bound is crossed,
 * so an oversized answer never buffers unbounded.
 */
async function readBoundedText(upstream: Response, maxBytes: number): Promise<string> {
  const reader = upstream.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      void reader.cancel().catch(() => {});
      throw new Error(`response body exceeds the ${maxBytes}-byte read bound`);
    }
    chunks.push(value);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Normalize one provider-native model entry; extra fields ride along. */
function toModelEntry(value: unknown): ModelEntry {
  if (typeof value !== "object" || value === null) {
    throw new Error("model list contains a non-object entry");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string") {
    throw new Error("model list entry has no string id");
  }
  return {
    ...record,
    id: record.id,
    object: "model",
    created: typeof record.created === "number" ? record.created : 0,
    owned_by: typeof record.owned_by === "string" ? record.owned_by : "",
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The upstream host of one URL for the trace lines — config topology
 *  (coordinates, never credentials); undefined when it does not parse. */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/** Depth and per-hop length bounds of one `cause`-chain description — a
 *  deep or cyclic chain cannot grow a trace line without limit. */
const CAUSE_CHAIN_DEPTH = 5;
const CAUSE_CHAIN_HOP_MAX = 200;

/**
 * The bounded `cause` chain of one error: `Name: message` hops joined with
 * " <- ", depth-capped and length-capped per hop. Error messages are the
 * transport's own facts (the class the error line's `reason` already
 * carries — SECURITY.md allows failure reasons in the log); request bytes
 * never pass through here. `null` when the error carries no chain.
 */
function describeCauseChain(error: unknown): string | null {
  let cause: unknown = (error as { cause?: unknown } | null)?.cause;
  const hops: string[] = [];
  while (cause !== null && cause !== undefined && hops.length < CAUSE_CHAIN_DEPTH) {
    const record = cause as { name?: unknown; message?: unknown; cause?: unknown };
    const name = typeof record.name === "string" && record.name !== "" ? record.name : "Error";
    const message = typeof record.message === "string" ? record.message : String(record.message ?? "");
    hops.push(`${name}: ${message.slice(0, CAUSE_CHAIN_HOP_MAX)}`);
    cause = record.cause;
  }
  return hops.length === 0 ? null : hops.join(" <- ");
}

/**
 * The payload-free forensics of one error for the trace lines: its own
 * name and message plus the bounded `cause` chain (`null` when there is
 * none — the field stays present so every trace line carries the same
 * shape).
 */
function errorForensics(error: unknown): {
  errName: string;
  errMessage: string;
  errCause: string | null;
} {
  const name = (error as { name?: unknown } | null)?.name;
  return {
    errName: typeof name === "string" && name !== "" ? name : typeof error,
    errMessage: error instanceof Error ? error.message : String(error),
    errCause: describeCauseChain(error),
  };
}

/**
 * True when an upstream failure is the configured proxy's (ADR-015): this
 * module's own `UpstreamProxyError` (a refused CONNECT, an unusable proxy
 * URL), the codes Bun's fetch raises when a proxy refuses a tunnel or
 * speaks a protocol it cannot carry, and Bun's message form of the
 * refusal. An unreachable proxy, a timeout, and an abort stay plain
 * failures — the upstream is "unreachable", 504 upstream_timeout.
 */
function isProxyFailure(error: unknown): boolean {
  if (error instanceof UpstreamProxyError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ERR_PROXY_TUNNEL" || code === "UnsupportedProxyProtocol") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /proxy refused to open a tunnel/i.test(message);
}

/**
 * The socks5 bridge's marker on a non-2xx answer: a SOCKS dial that failed
 * behind an otherwise successful proxy exchange — a proxy failure the fetch
 * path can only see as a response (`PROXY_DIAL_FAILED_HEADER`). Undefined
 * for every other response.
 */
function proxyDialFailure(upstream: Response): UpstreamProxyError | undefined {
  if (upstream.ok || upstream.headers.get(PROXY_DIAL_FAILED_HEADER) !== PROXY_DIAL_FAILED_MARKER) return undefined;
  return new UpstreamProxyError(`the SOCKS proxy could not dial the upstream (HTTP ${upstream.status})`);
}

/**
 * A failure reason that names the proxy when the proxy is what failed — so
 * the probe's `reason` (and the registry's warning) stays honest about
 * where the request stopped.
 */
function describeFailure(error: unknown): string {
  return isProxyFailure(error) ? `proxy failure: ${describe(error)}` : describe(error);
}
