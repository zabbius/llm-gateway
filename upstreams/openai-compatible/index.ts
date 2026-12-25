/**
 * The MVP provider upstream: a pure HTTP proxy in front of any upstream that
 * speaks the OpenAI protocol at `baseUrl` (specs/domains/upstreams/openai-compatible.md).
 *
 * Header policy (out): exactly one credential — the configured `apiKey` — plus
 * a whitelisted set of relayed client headers; the client's own Authorization
 * never reaches an upstream.
 *
 * Failure mapping (never fabricates a success): a relayed 4xx/5xx passes through
 * as a ProxyResponse; connection/TLS/proxy failures synthesize the ADR-004/015
 * envelopes through synthesizedError.
 *
 * Outbound proxy (ADR-015): every outbound call rides the configured
 * http:/socks5: transport; a proxy failure is 502 upstream_proxy_error.
 *
 * The type's config grammar lives in config.ts (ADR-018 descriptor).
 */
import type pino from "pino";
import type {
  Upstream,
  UpstreamConfig,
  ModelEntry,
  ProxyRequest,
  ProxyResponse,
  UpstreamStatus,
  UpstreamFactory,
} from "../upstream.ts";
import { byteStream } from "../upstream.ts";
import type { ErrorEnvelope } from "../../src/types.ts";
import type { GatewayUpstreamModule } from "../../src/config/schema.ts";
import { openaiCompatibleDescriptor } from "./config.ts";
import { PROXY_DIAL_FAILED_HEADER, PROXY_DIAL_FAILED_MARKER } from "../socks-bridge.ts";
import { parseProxyUrl, resolveProxyTransport, UpstreamProxyError, type ProxyTransport } from "../proxy.ts";
import { isTlsFailure, pinnedUpstreamRequest } from "../tls-pinning.ts";

/** The type key this module serves. */
export const OPENAI_COMPATIBLE_TYPE = "openai-compatible";

/**
/** The complete upstream plugin for this module (ADR-018): `type` + descriptor +
 *  factory, registered by one entry-point bundle entry.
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
/** Test seam for the fixed MVP constants — never populated from config.
 */
export interface OpenAICompatibleTimeouts {
  connectProbeMs?: number;
  pinProbeMs?: number;
  forwardMs?: number;
  streamIdleMs?: number;
}

/**
/** Request init for one `upstreamFetch` call.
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
/** Wire-framing headers describing the pre-decode body — stripped after
 * Bun's transparent decompression (stripWireFramingHeaders below).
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
/** The resolved proxy transport — resolved lazily, on the first outbound call.
 *  An unparseable proxy URL rejects (ADR-015).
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
/** Startup probe: the two-leg listing (standard + LM Studio native) fetched in
 * parallel within the probe budget; the outcome is retained via status().
 */
/** On success the fetched model list is retained as an immutable snapshot; a
 *  failed probe retains none.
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
/** The frozen startup snapshot `status()` serves.
 */
  status(): UpstreamStatus | undefined {
    return this.snapshot;
  }

  /**
/** Release the socks5:// bridge listener, if any (ADR-015).
 */
  dispose(): void {
    const transport = this.transport;
    this.transport = undefined;
    if (transport?.kind === "socks5") transport.bridge.stop();
  }

  /**
/** Optional on-demand re-probe (ADR-010): fresh legs; never writes the
 * startup snapshot.
 */
  async discover(): Promise<readonly ModelEntry[]> {
    return this.fetchMergedModels(this.timeouts.connectProbeMs);
  }

  /**
/** Provider-native model list, ids unprefixed; failures degrade to warnings,
 *  never fatal.
 */
  listModels(): Promise<ModelEntry[]> {
    return this.fetchModels(this.timeouts.forwardMs);
  }

  /**
/** Pure pass-through of one table method, streamed end to end (ADR-019 D5:
 * SSE untouched, never parsed).
 */
  async forward(request: ProxyRequest): Promise<ProxyResponse> {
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
          // a proxy failure is its own fact (ADR-015)
      if (isProxyFailure(error)) return this.proxyFailureResponse(error);
      // a TLS verification failure on a PINNED upstream is its own fact (ADR-004);
      // unpinned, any TLS failure stays 504 upstream_timeout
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

    // Trace tap for a relayed upstream error body (status >= 400): one tee branch
    // drains a capped copy — the failure reason, never payload content.
    let relaySource = upstream.body;
    if (traceEnabled && upstream.status >= 400 && relaySource !== null) {
      const [relayBranch, tapBranch] = relaySource.tee();
      relaySource = relayBranch;
      void this.traceErrorBodyTap(tapBranch, upstream.status);
    }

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
      const body = relayBody(relaySource, {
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
      return { status: upstream.status, headers: relayedHeaders, body };
    }

    // Non-streaming: the forward budget stays armed until the body is fully
    // relayed (end-to-end budget) and is cleared the moment the body ends.
    const relayed = { bytes: 0 };
    const body = relayBody(relaySource, {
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
    return { status: upstream.status, headers: relayedHeaders, body };
  }

  /**
/** The standard leg, `GET {baseUrl}/models` within `timeoutMs`.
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
/** The standard leg both connect() and discover() share.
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
/** The LM Studio native leg: `GET {nativeApiRoot}/api/v0/models`.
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
/** The LM Studio native REST root: `baseUrl` minus its `/v1` suffix.
 */
  private nativeModelsUrl(): string {
    const base = this.baseUrl.endsWith("/v1") ? this.baseUrl.slice(0, -"/v1".length) : this.baseUrl;
    return `${base}/api/v0/models`;
  }

  private upstreamUrl(path: string): string {
    return `${this.baseUrl}/${path}`;
  }

  /**
/** The only upstream fetch: proxy resolution, pinning, the forward-timeout
 * signal, redirect-manual.
 */
  /** A configured proxy is resolved lazily, on the first outbound call. */
/** The plain-fetch branch normalizes the response through
 *  stripWireFramingHeaders; the pinned branch relays headers as sent.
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
/** What `fetch({ proxy })` — and the pinned path's CONNECT — must be handed.
 */
  private proxyFetchUrl(): string | undefined {
    if (this.proxyUrl === undefined) return undefined;
    this.transport ??= resolveProxyTransport(this.proxyUrl, { logger: this.logger });
    return this.transport.fetchUrl;
  }

  /**
/** Proxy failure → synthesized `502 upstream_proxy_error` (ADR-015).
 */
  private proxyFailureResponse(error: unknown): ProxyResponse {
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
  private tlsFailureResponse(error: unknown): ProxyResponse {
    const reason = error instanceof Error ? error.message : String(error);
    this.logger.error({ code: "upstream_tls_error", reason }, "upstream TLS verification failed — synthesizing 502");
    return synthesizedError(
      502,
      "upstream_tls_error",
      `upstream "${this.id}" TLS certificate does not match the configured tlsFingerprint pin`,
    );
  }

  /**
/** Outbound headers: the configured `apiKey` as the only credential, plus the
 *  whitelisted relayed client headers.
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
/** Unreachable / timed out → synthesized `504 upstream_timeout`.
 */
  private unreachableResponse(
    error: unknown,
    timedOut: boolean,
    trace: { path: string; elapsedMs: number },
  ): ProxyResponse {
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
/** Trace tap over a relayed upstream error body (tee branch): drain up to a cap,
 *  log the envelope's own message — never payload content.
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
/** Relay the body chunk-by-chunk, unbuffered, driving the idle hooks.
 */
function relayBody(
  upstreamBody: ReadableStream<Uint8Array> | null,
  hooks: {
    /** Called per relayed chunk with the chunk's byte length (trace counters). */
    onChunk?: (bytes: number) => void;
    onEnd: () => void;
    gracefulError: boolean;
    clientCancel: () => void;
  },
): ReadableStream<Uint8Array> {
  if (upstreamBody === null) {
    hooks.onEnd();
    return new ReadableStream<Uint8Array>({ start(controller) {
      controller.close();
    } });
  }
  const reader = upstreamBody.getReader();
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
/** The framing headers are settled at the upstreamFetch boundary: plain fetch
 *  strips them (Bun-decoded body), the pinned transport keeps them.
 */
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
/** Bun's fetch decodes gzip/deflate/br/zstd yet keeps the wire framing
 * headers — strip them, or a decompressing client misreads the decoded bytes.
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
/** A gateway-generated failure in the OpenAI error envelope
 * (specs/contracts/gateway-upstream.md error propagation).
 */
function synthesizedError(
  status: 502 | 504,
  code: "upstream_error" | "upstream_timeout" | "upstream_tls_error" | "upstream_proxy_error",
  message: string,
): ProxyResponse {
  const body = JSON.stringify({ error: { message, type: "api_error", code } } satisfies ErrorEnvelope);
  const headers = new Headers({ "content-type": "application/json" });
  return { status, headers, body: byteStream(new TextEncoder().encode(body)) };
}

/** The read bound of one LM Studio native model-list answer (1 MiB). */
const NATIVE_MODELS_MAX_BYTES = 1024 * 1024;

/**
/** Merge the two probe legs, native-first: a native entry shadows the standard
 *  twin with the same exact id (first occurrence wins).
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
/** Read a response body as text, refusing more than `maxBytes` bytes — the
 *  reader is cancelled the moment the bound is crossed.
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
/** The bounded cause chain of one error for trace forensics.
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
/** The payload-free forensics of one error for the trace lines.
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
/** True when the failure is the configured proxy's (ADR-015): an
 * UpstreamProxyError or the bridge's dial-failure marker header.
 */
function isProxyFailure(error: unknown): boolean {
  if (error instanceof UpstreamProxyError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ERR_PROXY_TUNNEL" || code === "UnsupportedProxyProtocol") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /proxy refused to open a tunnel/i.test(message);
}

/**
/** The socks5 bridge's marker on a non-2xx answer: a SOCKS dial that failed
 *  after the proxy exchange succeeded (ADR-015).
 */
function proxyDialFailure(upstream: Response): UpstreamProxyError | undefined {
  if (upstream.ok || upstream.headers.get(PROXY_DIAL_FAILED_HEADER) !== PROXY_DIAL_FAILED_MARKER) return undefined;
  return new UpstreamProxyError(`the SOCKS proxy could not dial the upstream (HTTP ${upstream.status})`);
}

/**
/** A failure reason that names the proxy when the proxy is what failed.
 */
function describeFailure(error: unknown): string {
  return isProxyFailure(error) ? `proxy failure: ${describe(error)}` : describe(error);
}
