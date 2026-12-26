/**
 * The upstream interface — the only upstream shape the gateway core and the
 * registry see (specs/domains/upstreams/upstream-contract.md, invariant 6 of
 * specs/architecture/layers.md: this module imports shared types only and
 * both the core and every upstream depend on it).
 *
 * UpstreamConfig / UpstreamType re-exported type-only from the config schema:
 * the grammar lives in exactly one place (src/config/schema.ts).
 */
import type pino from "pino";

export type { UpstreamConfig, UpstreamType } from "../src/config/schema.ts";
import type { UpstreamConfig, UpstreamType } from "../src/config/schema.ts";
import type { OpenAiHttpMethod } from "./methods.ts";

/**
 * One upstream model entry, as an upstream reports it — ids are UNPREFIXED
 * provider-native ids; the `{upstreamId}/` prefix and the `owned_by` rewrite
 * happen in the routing aggregation, not in upstreams. Provider-native extra
 * fields ride along unchanged (open index signature).
 */
export interface ModelEntry {
  /** Provider-native model id; aggregation adds the "{upstreamId}/" prefix. */
  id: string;
  object: "model";
  /** Passed through from upstream; defaults to 0 when absent. */
  created: number;
  /** Passed through from upstream; rewritten by the aggregation. */
  owned_by: string;
  [field: string]: unknown;
}

/**
 * One OpenAI-protocol request handed to `forward()` by the router. The body
 * is relayed as received — streamed, never buffered whole. The router has
 * already de-prefixed `body.model`; the upstream attaches its own credentials
 * (the client's `Authorization` never reaches an upstream's outbound request).
 */
export interface ProxyRequest {
  /**
   * Upstream path relative to baseUrl — one of the canonical method table's
   * shared paths (`upstreams/methods.ts`, ADR-018): "chat/completions",
   * "completions". The provider-native model travels inside the body, never
   * in this path.
   */
  path: string;
  /**
   * The canonical table's verb (ADR-018): POST — the surface the gateway
   * serves today. A future non-POST method extends the table's verb set, not
   * this contract again.
   */
  method: OpenAiHttpMethod;
  /** Client body relayed as received — streamed, never buffered whole. */
  body?: ReadableStream<Uint8Array>;
  /** Relay headers (Content-Type, Accept, …); the upstream attaches its own credentials. */
  headers: Record<string, string>;
}

/**
 * One upstream answer handed back from `forward()` — the domain's own type,
 * deliberately not the platform Response (ADR-022): status, the relayed
 * header bag, the bytes as a stream. SSE flows through unbuffered; the
 * synthesized failure envelopes are ProxyResponse objects too. The dispatch's
 * HTTP edge is the only place a client-facing Response is built.
 */
export interface ProxyResponse {
  /** The upstream's status code, relayed unchanged. */
  readonly status: number;
  /** The relayed response headers (hop-by-hop stripped by the upstream). */
  readonly headers: Headers;
  /** The body stream — SSE flows through unbuffered; `undefined` when empty. */
  readonly body?: ReadableStream<Uint8Array>;
}

/** Wrap fixed bytes as a one-chunk body stream — the synthesized envelopes' body. */
export function byteStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * Adapt a platform `Response` to the `ProxyResponse` boundary — the relay
 * seam for an upstream whose provider leg arrives as a `Response` (a fetch
 * answer): status, headers and the body stream cross explicitly, nothing
 * else is carried.
 */
export function toProxyResponse(response: Response): ProxyResponse {
  return { status: response.status, headers: response.headers, body: response.body ?? undefined };
}

/** The outcome of one upstream's one-shot startup probe (`connect()`). */
export type UpstreamProbe = "ok" | "failed";

/**
 * The one-shot startup-probe outcome — retained by the registry, folded in
 * exactly once (see UpstreamStatus).
 */
export interface UpstreamStatus {
  /** Config identity: unique routing namespace. */
  readonly id: string;
  /** Implementation discriminator; mirrors the config entry's `type`. */
  readonly type: UpstreamType;
  /** Whether the one-shot startup probe succeeded. */
  readonly probe: UpstreamProbe;
  /** Log-safe failure fact (why the probe failed); absent when `probe` is `"ok"`. */
  readonly reason?: string;
  /**
 * The frozen model catalog retained from the startup probe; present only
 * on a successful retaining probe.
 */
  readonly models?: readonly ModelEntry[];
}

/**
 * The uniform upstream surface (specs/domains/upstreams/upstream-contract.md).
 * connect → serve → dispose; a failed probe is retained data, never fatal.
 */
export interface Upstream {
  /** Config identity: unique routing namespace. */
  readonly id: string;
  /** Implementation discriminator; selects the constructor in the factory map. */
  readonly type: UpstreamType;

  /**
   * Startup phase. Called once; probes the upstream. Resolves when the probe
   * succeeded; rejects with a log-safe reason when it did not (the registry
   * retains the outcome and startup continues — never fatal).
   */
  connect(): Promise<void>;

  /** The startup snapshot this upstream retained, consulted exactly once by
   *  the registry right after connect() resolved. */
  status?(): UpstreamStatus | undefined;

  /** Optional on-demand re-probe: a fresh snapshot, never writing the startup
   *  one; rejects with a log-safe reason on failure. */
  discover?(): Promise<readonly ModelEntry[]>;

  /** Provider-native model list; ids unprefixed — aggregation adds "{id}/". */
  listModels(): Promise<ModelEntry[]>;

  /** Pure pass-through of one OpenAI-protocol request (incl. SSE streams). */
  forward(request: ProxyRequest): Promise<ProxyResponse>;

  /** Release what the instance owns beyond a request — the socks5:// bridge
   *  listener (ADR-014). Optional; idempotent; never throws. The registry calls
   *  it on a runtime replace/remove (ADR-012) and, in config order, at shutdown
   *  before the listener closes. */
  dispose?(): void;
}

/**
 * Constructor of one upstream implementation, selected by the config entry's
 * `type`. The `type` → factory map is injected by the entry point (the only
 * place concrete upstream classes are named — specs/architecture/layers.md,
 * invariant 2); the registry performs the dispatch.
 */
export type UpstreamFactory = (entry: UpstreamConfig, logger: pino.Logger) => Upstream;
