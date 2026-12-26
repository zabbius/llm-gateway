/**
 * The gateway config file's schema and validation rules
 * (specs/domains/configuration.md).
 *
 * Validation and normalization live in exactly one place — here. This module
 * is the config side of the plugin edge (ADR-018): it owns the COMMON engine
 * — the upstream shell (`type` + `id`), the strict-key pass, the null rule,
 * totality, and the cross-block references — while every upstream `type`
 * describes its own fields in an `UpstreamTypeDescriptor` carried by a
 * `GatewayUpstreamModule`. The module bundle is injected by the entry point
 * (`src/index.ts`); `validateGatewayConfig(raw, modules)` never names a
 * concrete upstream and this module imports nothing from `src/upstreams/` —
 * an in-tree upstream and one mounted from an external submodule are
 * indistinguishable to the grammar.
 *
 * The schema is strict: unknown keys are rejected at every level — root,
 * `server`, `server.tls`, `auth`, per-client, per-model (including the nested
 * `routes`, `balance`, `limits` and `retry` blocks), per-upstream — so typos fail
 * loudly at startup. Validation is total — every problem of one config is
 * collected and reported together, never the first one only. Cross-block
 * references
 * (`clients[].models` → `models[].alias`, `models[].routes[].upstream` →
 * `upstreams[].id`) are validated in the same pass and fail startup like any
 * other config error.
 */
import type { LogLevel } from "../types.ts";

/**
 * The open set of registered upstream types: exactly the `type` keys the
 * injected module bundle carries (ADR-018) — a plain string, because the
 * config grammar must stay upstream-free and is extended by descriptors,
 * never by editing this module.
 */
export type UpstreamType = string;

/**
 * The grammar class of one per-type upstream field — how the FILE grammar
 * (`validateGatewayConfig`, the startup loader) and the WIRE grammar (the
 * runtime store's upstream writes, ADR-013/018) read it:
 *
 * - `required-credential` — required on both paths; the value is never
 *   echoed into a problem line and is masked `[Configured]` in the
 *   management view; on the wire an absent field keeps the stored value on
 *   an update, and the clear signal (`null` / `""`) is refused — there is
 *   no credential-less upstream (ADR-016).
 * - `optional-pin-like` — optional on both paths with apiKey-grade output
 *   care: absent / `null` / `""` is "no value", whitespace-only is a
 *   problem, never a clear (ADR-016); on the wire absent keeps the stored
 *   value on an update and the clear signal clears (the stored entry never
 *   carries the field as `""`).
 * - `verbatim` — required plain data: the management view serves it
 *   verbatim and problem lines may echo the value; on the wire it is
 *   required on every write (never inherited) and read under the null rule.
 * - `plain` — optional plain data: on the wire absent means "not set"
 *   (an update replaces it wholesale, like a route `weight` — ADR-016 D5),
 *   never keep.
 */
export type UpstreamFieldClass =
  | "required-credential"
  | "optional-pin-like"
  | "verbatim"
  | "plain";

/**
 * The masking class of one per-type field — how the redacted management
 * view (`src/config/redact.ts`) serves it: `masked` → the fixed
 * `[Configured]` mask (presence visible, value never), `verbatim` → the
 * configured value copied verbatim, `null` when absent.
 */
export type UpstreamFieldMasking = "masked" | "verbatim";

/**
 * The problem formulations of one per-type field. The engine composes every
 * line as ``${label}: ${key} ${text}`` — the FILE grammar labels the entry
 * `upstreams[i]`, the WIRE grammar labels it `upstream` — so these texts
 * carry only the rule; a non-secret field echoes the rejected value via
 * `shownValue`, credential- and pin-grade formulations stay value-free
 * (specs/architecture/security-model.md).
 */
export interface UpstreamFieldProblems {
  /**
   * A present value failed the field grammar — shared by both paths (only
   * the engine's label differs). Echoing is the formulation's own decision.
   */
  invalid(value: unknown): string;
  /** The not-a-string refusal (optional-pin-like fields, both paths). */
  notString?(): string;
  /** FILE grammar only: the whitespace-only refusal (optional-pin-like fields — ADR-016). */
  whitespaceOnly?(): string;
  /** WIRE grammar only: the whitespace-only refusal (optional-pin-like and required-credential fields — ADR-016). */
  blank?(): string;
  /**
   * WIRE grammar only: the `[Configured]` mask-literal refusal. Absent →
   * the mask literal flows into the field grammar and fails there (the
   * proxy's URL verdict, ADR-016 D4).
   */
  mask?(): string;
  /** WIRE grammar only: the clear-signal refusal on an update (required-credential fields — a credential is never cleared). */
  cannotClear?(): string;
}

/** One per-type field of an upstream entry, as its descriptor declares it. */
export interface UpstreamFieldDescriptor {
  /** The config key inside the entry; never `type` / `id` — the engine's shell. */
  readonly key: string;
  /** How the FILE and WIRE grammars read the field (see {@link UpstreamFieldClass}). */
  readonly class: UpstreamFieldClass;
  /** How the management view masks the field (see {@link UpstreamFieldMasking}). */
  readonly masking: UpstreamFieldMasking;
  /** The field's value grammar, checked after `normalize`. */
  readonly validate: (value: unknown) => boolean;
  /** Raw string → stored string, or `undefined` for "not set" (the pin-like empty normalization); omitted → identity. */
  readonly normalize?: (value: string) => string | undefined;
  /** The problem formulations (see {@link UpstreamFieldProblems}). */
  readonly problems: UpstreamFieldProblems;
}

/**
 * One upstream type's config grammar (ADR-018): the fields an entry of this
 * `type` may carry beyond the engine's shell. Declaration order is the
 * management view's key order for the type's entries.
 */
export interface UpstreamTypeDescriptor {
  readonly fields: readonly UpstreamFieldDescriptor[];
}

/**
 * One upstream plugin as the entry point's bundle carries it (ADR-018):
 * the `type` key, the config grammar its entries obey, and the factory the
 * registry constructs instances through. The factory slot is GENERIC — the
 * config domain declares the contract and consumes only `type` +
 * `descriptor`; `src/upstreams/upstream.ts` instantiates it as
 * `GatewayUpstreamModule<UpstreamFactory>`. An in-tree module and one
 * mounted from an external submodule are indistinguishable.
 */
export interface GatewayUpstreamModule<F = unknown> {
  readonly type: string;
  readonly descriptor: UpstreamTypeDescriptor;
  readonly factory: F;
}

/**
 * Index the module bundle by `type`. A duplicate type is a wiring bug and
 * throws — the grammar cannot silently pick a winner (the entry point owns
 * the bundle; every consumer — startup loader, runtime store, redaction —
 * indexes through this one helper).
 */
export function upstreamModuleIndex(
  modules: readonly GatewayUpstreamModule[],
): ReadonlyMap<string, GatewayUpstreamModule> {
  const byType = new Map<string, GatewayUpstreamModule>();
  for (const module of modules) {
    if (byType.has(module.type)) {
      throw new Error(`duplicate upstream module type "${module.type}"`);
    }
    byType.set(module.type, module);
  }
  return byType;
}

/**
 * Upstream id grammar: lowercase letters, digits and hyphens, starting with a
 * letter or digit. The grammar excludes "/" (an id names URL path segments on
 * the management surface — `/api/upstreams/:id/…`), "_" and uppercase, keeping
 * ids conservative and log-safe.
 */
export const UPSTREAM_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Model alias grammar: any non-empty string without whitespace and without
 * "/" — an alias is the client-facing model id, and "/" is reserved so the
 * id stays a single URL path segment (ADR-008).
 */
export const MODEL_ALIAS_PATTERN = /^[^\s/]+$/;

/** The gateway log-level vocabulary (also `LogLevel` in src/types.ts). */
export const LOG_LEVELS = ["trace", "debug", "info", "warning", "error", "none"] as const;

/**
 * Load-balancing strategies a `models` entry's `balance` block may select
 * between. `"round-robin"` rotates routes in config order and rejects route
 * weights; `"weighted-round-robin"` requires a positive integer `weight` on
 * every route and repeats routes proportionally to their weight;
 * `"priority"` always serves the highest-priority route first (equal
 * priorities — any of them: the schedule keeps config order within a tier)
 * and fails over down the tiers (specs/domains/load-balancing.md).
 */
export const BALANCE_STRATEGIES = ["round-robin", "weighted-round-robin", "priority"] as const;

export type BalanceStrategy = (typeof BALANCE_STRATEGIES)[number];

export const DEFAULT_LISTEN = "127.0.0.1:8080";
export const DEFAULT_LOG_LEVEL: LogLevel = "info";

/**
 * The `affinity` defaults (the pre-config derivation — ADR-009, carried
 * forward by ADR-024): a derived
 * session id is deleted after one hour of inactivity (3600 s), and the
 * continuation candidates look 4 messages back — minus-2/-3/-4, the keys a
 * plain (+2), agent-style (+3) or longer (+4) turn would have stored its
 * predecessor under.
 */
export const DEFAULT_SESSION_IDLE_SECONDS = 3600;
export const DEFAULT_CONTINUATION_WINDOW_MESSAGES = 4;

/** The inclusive lower bound the schema accepts for `affinity.sessionIdleSeconds` (at least one second). */
export const MIN_SESSION_IDLE_SECONDS = 1;

/**
 * The inclusive upper bound the schema accepts for
 * `affinity.sessionIdleSeconds` (7 days): a larger idle window fails startup
 * instead of silently retaining derived sessions for an unbounded span.
 */
export const MAX_SESSION_IDLE_SECONDS = 604800;

/**
 * The inclusive bounds the schema accepts for
 * `affinity.continuationWindowMessages`: 2 is the smallest derivation with a
 * continuation candidate (minus-2), 16 caps the per-request lookback probes.
 */
export const MIN_CONTINUATION_WINDOW_MESSAGES = 2;
export const MAX_CONTINUATION_WINDOW_MESSAGES = 16;

/**
 * The request-body cap when the config carries no `server.maxRequestBodyBytes`
 * (4 MiB): generous for LLM payloads, bounded for the process. Enforced by the
 * body reader (src/httpapi/body.ts) — an over-limit body is answered 413
 * before `JSON.parse` ever sees it (specs/contracts/client-gateway.md).
 */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The inclusive upper bound the schema accepts for `server.maxRequestBodyBytes`
 * (the former hard-coded 64 MiB cap): a config above it fails startup instead
 * of silently reopening the per-request buffering surface.
 */
export const MAX_REQUEST_BODY_BYTES_LIMIT = 64 * 1024 * 1024;

/**
 * One provider connection entry of the `upstreams` array. The shell
 * (`type` + `id`) is the engine's; the remaining documented keys are the
 * fields the shipped `openai-compatible` descriptor declares (ADR-018) —
 * the typed accessors its implementation reads. A future upstream type's
 * extra fields ride the index signature and are read (narrowed) by that
 * type's own implementation; the engine validates them from the type's
 * descriptor, never from this interface.
 */
export interface UpstreamConfig {
  /** selects the upstream module through the injected bundle (ADR-018) */
  type: UpstreamType;
  /** ^[a-z0-9][a-z0-9-]*$ — unique across the config; never contains "/" */
  id: string;
  /** absolute http(s) URL including the API root with /v1 (e.g. https://api.openai.com/v1) */
  baseUrl: string;
  /** non-empty; sent upstream as the Bearer credential only */
  apiKey: string;
  /**
 * Optional TLS SPKI pin: base64 (standard alphabet) of the SHA-256 digest
 * of the upstream certificate's SubjectPublicKeyInfo DER — exactly 32 bytes
 * decoded. Absent, `null` or `""` → the system CA pool verifies the
 * upstream certificate (the null rule and the empty-string normalization
 * leave the entry without the key, never with `null` or `""`); a
 * whitespace-only value is NOT "no pin" — it fails validation, so a
 * half-deleted entry never silently widens trust; otherwise → ONLY the
 * pinned key is accepted (ADR-004). Whitespace inside a non-empty pin is
 * stripped before validation (a pin pasted with line wraps still matches).
 * Inert on a plain-http baseUrl. Compute with `tools/tls-fingerprint.ts`.
 */
  tlsFingerprint?: string;
  /**
   * Optional outbound proxy this upstream's requests go through (ADR-015):
   * an `http:` or `socks5:` URL with a non-empty host, an explicit port in
   * 1..65535, no username/password (proxy credentials never enter the
   * config) and no path (beyond `/`), query or fragment. Absent, `null` or
   * `""` → a direct connection (normalized to `undefined`); a
   * whitespace-only value is NOT "direct" — it fails validation, so a
   * half-deleted entry never silently changes the egress topology;
   * otherwise stored trimmed. The value is never echoed into a problem line
   * — a pasted `user:pass@host` URL must not reach stderr.
   */
  proxy?: string;
  /** per-type fields of other registered upstreams, validated from their descriptors (ADR-018) */
  [field: string]: unknown;
}

/** TLS options of the gateway's own listener (`server.tls` in the config file). */
export interface TlsConfig {
  /**
   * Required whenever the `tls` block is present: TLS is either explicitly
   * on or explicitly off — the block without `enabled` never validates.
   */
  enabled: boolean;
  /** PEM certificate-chain path; required when `enabled` is true */
  cert?: string;
  /** PEM private-key path; required when `enabled` is true */
  key?: string;
}

/**
 * Management-surface auth options (`auth` in the config file, ADR-007):
 * a single config-backed operator identity. The block mirrors the `tls`
 * precedent — `enabled` is required whenever the block is present; the
 * credential fields are required only while `enabled` is true but may stay
 * configured (staged) while `enabled` is false. An absent block means no
 * auth gate: the gateway behaves exactly as before ADR-007.
 */
export interface AuthConfig {
  /**
   * Required whenever the `auth` block is present: the auth gate is either
   * explicitly on or explicitly off — the block without `enabled` never
   * validates.
   */
  enabled: boolean;
  /** operator login; required (non-empty string) when `enabled` is true */
  user?: string;
  /**
   * argon2id PHC hash of the operator password, generated with
   * `tools/hash-password.ts`; required when `enabled` is true. Verified with
   * `Bun.password.verify` — the plain password never enters the config.
   */
  passwordHash?: string;
}

/** The gateway listener block (`server` in the config file). */
export interface ServerConfig {
  /** "host:port"; omitted → "127.0.0.1:8080" (loopback until gateway-auth lands) */
  listen?: string;
  /**
   * The request-body cap in bytes — an integer in 1..MAX_REQUEST_BODY_BYTES_LIMIT:
   * every parsed JSON body (completions dispatch and `POST /api/login` alike)
   * is read under it, and an over-limit body is answered 413 before parse.
   * Omitted → DEFAULT_MAX_REQUEST_BODY_BYTES (4 MiB).
   */
  maxRequestBodyBytes?: number;
  /** omitted → the listener serves plain HTTP */
  tls?: TlsConfig;
}

/** One client credential entry of the `clients` array. */
export interface ClientConfig {
  /** non-empty; unique across the config; names the entry in the management view and in problem lines */
  name: string;
  /** non-empty; the credential the gateway expects from this client; never logged, masked in the management view */
  apiKey: string;
  /** at least one model alias this client may address; every entry must reference an existing `models[].alias` */
  models: string[];
}

/** One concrete upstream target inside a `models` entry's `routes` array. */
export interface ModelRouteConfig {
  /** non-empty; must reference an existing `upstreams[].id` (validated at startup) */
  upstream: string;
  /** non-empty; the provider-native model name sent upstream in `body.model` */
  model: string;
  /**
   * Positive integer weight: required on every route when the entry's balance
   * strategy is "weighted-round-robin", rejected when it is "round-robin".
   */
  weight?: number;
  /**
   * Non-negative integer priority (default 0): the route's tier under the
   * "priority" balance strategy — the higher serves first, equal priorities
   * keep config order. Valid only under that strategy; rejected under the
   * rotation strategies (specs/domains/load-balancing.md).
   */
  priority?: number;
  /**
   * Non-negative integer seconds (default 0): when > 0, the route is closed
   * for exactly this long on the FIRST failed attempt of any pre-first-byte
   * class (a thrown forward, a synthesized 502/504 envelope, a relayed 5xx
   * or 429) — valid under every strategy. 0 keeps the built-in threshold
   * health unchanged (specs/domains/load-balancing.md).
   */
  errorCooldownSeconds?: number;
}

/** Load-balancing options of a `models` entry (`balance` in the config file). */
export interface ModelBalanceConfig {
  /**
   * Required whenever the block is present: the strategy is stated explicitly
   * — the block without `strategy` never validates.
   */
  strategy: BalanceStrategy;
}

/**
 * Optional token-budget limits of a `models` entry (`limits` in the config
 * file). Both keys are optional, but a present block always carries at least
 * one — an empty `limits` block is a config error, never silently ignored.
 * The values are recorded with the entry and surfaced by the management view
 * verbatim (not secret); the config layer only validates and freezes them.
 */
export interface ModelLimitsConfig {
  /** positive integer: the model's context window in tokens */
  context?: number;
  /** positive integer: the model's maximum output in tokens */
  output?: number;
}

/**
 * Optional routing-retry policy of a `models` entry (`retry` in the config
 * file, ADR-021). A present block always states `retries` explicitly — like
 * `balance.strategy`, the block without it never validates — while
 * `intervalMs` is optional. The block governs the whole routing pass, not one
 * HTTP attempt: every pass re-runs balancer selection, health checks and
 * failover exactly like the first. The config layer only validates and
 * freezes the values.
 */
export interface ModelRetryConfig {
  /** integer 1..MAX_MODEL_RETRIES: repeat routing passes AFTER the first (up to retries + 1 passes for one request) */
  retries: number;
  /** integer 0..MAX_RETRY_INTERVAL_MS: the fixed pause in milliseconds before EACH repeat pass; omitted or 0 → immediately */
  intervalMs?: number;
}

/** One aliased, balanced model entry of the `models` array. */
export interface ModelConfig {
  /** client-facing model id; matches MODEL_ALIAS_PATTERN (no "/", no whitespace); unique across the array */
  alias: string;
  /** at least one route; duplicate `upstream`/`model` pairs within one entry are rejected */
  routes: ModelRouteConfig[];
  /** required: how the gateway rotates the routes when this alias is addressed */
  balance: ModelBalanceConfig;
  /** optional limits block; a present block always carries at least one of `context`/`output` */
  limits?: ModelLimitsConfig;
  /** optional retry block; a present block always carries the required `retries` */
  retry?: ModelRetryConfig;
}

/**
 * Optional session-affinity policy (`affinity` in the config file, ADR-024):
 * the root block tuning the derived-conversation key behavior — how long an
 * idle derived session survives and how far back its continuation candidates
 * look. Both keys are optional, but a present block always carries at least
 * one — an empty `affinity` block is a config error, never silently ignored
 * (the `limits` rule). The config layer only validates and freezes the
 * values; the routing layer reads them from the normalized config.
 */
export interface AffinityConfig {
  /**
   * Positive integer: inactivity in seconds after which a derived session id
   * is deleted. Omitted → DEFAULT_SESSION_IDLE_SECONDS (3600 s = one hour).
   */
  sessionIdleSeconds?: number;
  /**
   * Integer in 2..16: how far back continuation candidates look — a value of
   * N yields the minus-2..N candidate keys (the default 4 → minus-2/3/4, the
   * pre-config derivation). Omitted → DEFAULT_CONTINUATION_WINDOW_MESSAGES.
   */
  continuationWindowMessages?: number;
}

/** The `affinity` block after normalization: both values are always set. */
export interface NormalizedAffinityConfig extends AffinityConfig {
  sessionIdleSeconds: number;
  continuationWindowMessages: number;
}

/** The config file shape as parsed from JSON. */
export interface GatewayConfig {
  /** listener options; an omitted `server` block means every default */
  server?: ServerConfig;
  /** omitted → "info" */
  logLevel?: LogLevel;
  /** omitted → the management surface is ungated (ADR-007) */
  auth?: AuthConfig;
  /** omitted → the derived-session defaults (3600 s idle, 4-message window) */
  affinity?: AffinityConfig;
  /** omitted → no client credentials are configured; present → at least one entry, names unique */
  clients?: ClientConfig[];
  /** omitted → no model aliases are configured; present → at least one entry, aliases unique */
  models?: ModelConfig[];
  /** at least one entry; ids unique across the array */
  upstreams: UpstreamConfig[];
}

/** The `server` block after normalization: `listen` and the body cap are always set. */
export interface NormalizedServerConfig extends ServerConfig {
  listen: string;
  maxRequestBodyBytes: number;
}

/** A validated config with every optional field defaulted and baseUrl normalized; the `clients`/`models` blocks are copied entry by entry when present. */
export interface NormalizedGatewayConfig extends GatewayConfig {
  server: NormalizedServerConfig;
  logLevel: LogLevel;
  affinity: NormalizedAffinityConfig;
  upstreams: UpstreamConfig[];
}

export type ValidatedConfig =
  | { ok: true; config: NormalizedGatewayConfig }
  | { ok: false; problems: string[] };

/**
 * `listen` grammar: `host:port` — a hostname label/IPv4 address (no colons,
 * no whitespace) or a bracketed IPv6 literal, plus a decimal port. The port
 * range is checked numerically by `isListen`.
 */
const LISTEN_PATTERN =
  /^(\[[0-9A-Fa-f:.]+\]|[0-9A-Za-z]([0-9A-Za-z-]*[0-9A-Za-z])?(\.[0-9A-Za-z]([0-9A-Za-z-]*[0-9A-Za-z])?)*):(?<port>[0-9]{1,5})$/;

/**
 * The exact key sets accepted at each level. Exported for
 * `src/config/example.test.ts`, which keeps `config.example.json` in sync
 * with the schema (specs/domains/configuration.md "Example file"): when a
 * key is added or removed here, the example must follow in the same change.
 */
export const TOP_LEVEL_KEYS: readonly string[] = ["server", "logLevel", "auth", "affinity", "clients", "models", "upstreams"];
export const SERVER_KEYS: readonly string[] = ["listen", "maxRequestBodyBytes", "tls"];
export const TLS_KEYS: readonly string[] = ["enabled", "cert", "key"];
export const AUTH_KEYS: readonly string[] = ["enabled", "user", "passwordHash"];
export const AFFINITY_KEYS: readonly string[] = ["sessionIdleSeconds", "continuationWindowMessages"];
export const CLIENT_KEYS: readonly string[] = ["name", "apiKey", "models"];
export const MODEL_KEYS: readonly string[] = ["alias", "routes", "balance", "limits", "retry"];
export const MODEL_ROUTE_KEYS: readonly string[] = ["upstream", "model", "weight", "priority", "errorCooldownSeconds"];
export const BALANCE_KEYS: readonly string[] = ["strategy"];
export const LIMITS_KEYS: readonly string[] = ["context", "output"];
export const RETRY_KEYS: readonly string[] = ["retries", "intervalMs"];

/**
 * The inclusive upper bound the schema accepts for `models[].retry.retries`
 * (repeat routing passes after the first — at most MAX_MODEL_RETRIES + 1
 * passes for one request): a block above it fails startup instead of silently
 * multiplying the per-request fan-out.
 */
export const MAX_MODEL_RETRIES = 10;

/**
 * The inclusive upper bound the schema accepts for `models[].retry.intervalMs`
 * (the fixed pause in milliseconds before each repeat routing pass): a larger
 * pause fails startup instead of silently stretching one request's latency.
 */
export const MAX_RETRY_INTERVAL_MS = 60000;

/**
 * A PHC-format password hash prefix (ADR-007): `$argon2id$…` / `$argon2i$…` /
 * `$argon2d$…` (Bun's default) or `$2a$…` / `$2b$…` / `$2y$…` (bcrypt). The
 * startup check is prefix-level only — the deep check happens at the first
 * verify; the tools/hash-password.ts generator always produces a matching
 * string.
 */
const PASSWORD_HASH_PATTERN = /^\$(?:argon2(?:id|i|d)|2[aby])\$/;

/**
 * True when `value` looks like a PHC-format password hash the runtime can
 * verify (`Bun.password.verify` auto-detects the format). A syntactically
 * wrong hash fails config validation — typos fail loudly at startup, never
 * at the first login attempt (specs/domains/configuration.md).
 */
export function isValidPasswordHash(value: string): boolean {
  return value.length > 0 && PASSWORD_HASH_PATTERN.test(value);
}

/**
 * A TLS fingerprint pin: base64 (standard alphabet, optional padding) whose
 * decoding is exactly 32 bytes — the SHA-256 digest of the upstream
 * certificate's SPKI DER (ADR-004). Comparison is whitespace-tolerant: the
 * normalized form strips every whitespace character before validation.
 */
const TLS_FINGERPRINT_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * True when `value` is a string that is not empty yet trims to nothing —
 * spaces, tabs, newlines and no other character. The FILE grammar has
 * exactly one way to say "no value" for an optional credential-like field
 * (`tlsFingerprint`, `proxy`): absent, `null` or `""`; a required credential
 * (`apiKey`) has no "no value" form at all. A whitespace-only string is
 * therefore a validation problem at startup — a half-deleted entry or a
 * placeholder must fail loudly, never read as "unset". Checked BEFORE
 * normalization in `validateGatewayConfig`: `normalizeTlsFingerprint` /
 * `normalizeProxy` still map whitespace-only to `undefined` because the
 * management surface's clear-on-write path relies on that reading
 * (ADR-013 D7) — it never reaches them from the file path.
 */
function isWhitespaceOnly(value: unknown): boolean {
  return typeof value === "string" && value !== "" && value.trim() === "";
}

/**
 * Normalize an upstream `tlsFingerprint` value: a non-string (absent /
 * `null`), `""` — and, so the management surface's clear-on-write path keeps
 * working (ADR-013 D7), a whitespace-only string — → `undefined` (no pin,
 * never an empty string on the entry); any other string → stripped of every
 * whitespace character (a pin pasted with line wraps still matches). In the
 * FILE grammar a whitespace-only value is a validation problem:
 * `validateGatewayConfig` checks it BEFORE calling this, so only the
 * management surface ever reaches the whitespace-only branch here. Exported
 * so `src/config/store.ts` applies the same normalization to its runtime
 * writes as the startup loader does.
 */
export function normalizeTlsFingerprint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const pin = value.replace(/\s+/g, "");
  return pin.length > 0 ? pin : undefined;
}

/**
 * True when `value` is an acceptable `tlsFingerprint` pin input: the empty
 * string (no pin), or a base64 (standard alphabet) string decoding to
 * exactly 32 bytes. A whitespace-only string also reads as true here (it
 * normalizes to "no pin"), but the file validator rejects it before this
 * predicate runs (`isWhitespaceOnly`), so the FILE grammar never accepts it;
 * the management surface's clear path relies on the lenient reading. A
 * syntactically wrong pin fails config validation — typos fail loudly at
 * startup, never at the first request (specs/domains/configuration.md).
 */
export function isValidTlsFingerprint(value: string): boolean {
  const normalized = normalizeTlsFingerprint(value);
  if (normalized === undefined) return true;
  if (!TLS_FINGERPRINT_PATTERN.test(normalized)) return false;
  return Buffer.from(normalized, "base64").length === 32;
}

/** True when `value` is one of the six config log levels. */
export function isValidLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && (LOG_LEVELS as readonly string[]).includes(value);
}

/** True when `value` is a usable model alias: non-empty, no "/", no whitespace. */
export function isValidModelAlias(value: string): boolean {
  return value.length > 0 && MODEL_ALIAS_PATTERN.test(value);
}

/** True when `value` is a positive integer (route weights, limits values). */
export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** True when `value` is a positive integer route weight (weighted round-robin). */
export function isPositiveWeight(value: unknown): value is number {
  return isPositiveInteger(value);
}

/** True when `value` is a non-negative integer (route `priority`, `errorCooldownSeconds`). */
export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** True when `value` is a `"host:port"` string with a port in 1–65535. */
export function isListen(value: string): boolean {
  const match = LISTEN_PATTERN.exec(value);
  if (!match) return false;
  const port = Number(match.groups?.port ?? Number.NaN);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * True when `value` is a usable request-body cap: an integer in
 * 1..MAX_REQUEST_BODY_BYTES_LIMIT (bytes). A syntactically wrong cap fails
 * config validation — typos fail loudly at startup, never at the first
 * oversized request (specs/domains/configuration.md).
 */
export function isValidMaxRequestBodyBytes(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_REQUEST_BODY_BYTES_LIMIT
  );
}

/**
 * True when `value` is a usable retry count: an integer in
 * 1..MAX_MODEL_RETRIES (repeat routing passes after the first). A
 * syntactically wrong count fails config validation — typos fail loudly at
 * startup, never at the first retried request (specs/domains/configuration.md).
 */
export function isValidRetryCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_MODEL_RETRIES;
}

/**
 * True when `value` is a usable retry interval: an integer in
 * 0..MAX_RETRY_INTERVAL_MS (milliseconds; 0 → the next routing pass starts
 * immediately).
 */
export function isValidRetryIntervalMs(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_RETRY_INTERVAL_MS;
}

/**
 * True when `value` is a usable idle-session window: an integer in
 * MIN_SESSION_IDLE_SECONDS..MAX_SESSION_IDLE_SECONDS (seconds).
 */
export function isValidSessionIdleSeconds(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_SESSION_IDLE_SECONDS &&
    value <= MAX_SESSION_IDLE_SECONDS
  );
}

/**
 * True when `value` is a usable continuation window: an integer in
 * MIN_CONTINUATION_WINDOW_MESSAGES..MAX_CONTINUATION_WINDOW_MESSAGES.
 */
export function isValidContinuationWindowMessages(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_CONTINUATION_WINDOW_MESSAGES &&
    value <= MAX_CONTINUATION_WINDOW_MESSAGES
  );
}

/** True when `value` parses as an absolute http(s) URL. */
export function isHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "http:" || url.protocol === "https:";
}

/**
 * Strip a single trailing slash from a baseUrl (a spec-level normalization:
 * upstream URLs are built as `baseUrl + "/" + path`, and one trailing slash
 * would produce a double slash). `"…/v1/"` → `"…/v1"`; `"…/v1//"` → `"…/v1/"`.
 */
export function normalizeBaseUrl(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

/** The proxy schemes an upstream `proxy` may name (ADR-015). */
export const PROXY_SCHEMES = ["http:", "socks5:"] as const;

/**
 * Normalize an upstream `proxy` value: a non-string (absent / `null`), `""`
 * — and, so the management surface's clear-on-write path keeps working
 * (ADR-013 D7), a whitespace-only string — → `undefined` (a direct
 * connection); any other string → trimmed. In the FILE grammar a
 * whitespace-only value is a validation problem: `validateGatewayConfig`
 * checks it BEFORE calling this, so only the management surface ever reaches
 * the whitespace-only branch here. Exported so `src/config/store.ts` can
 * apply the same normalization to its runtime writes as the startup loader
 * does.
 */
export function normalizeProxy(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * The port written in a proxy URL's authority, or `undefined` when none was.
 * Read from the string rather than `URL.port`: the parser drops a port that
 * equals the scheme's default (`http://proxy:80` → `port === ""`), and the
 * grammar requires the port to be stated explicitly.
 */
function explicitPort(value: string): string | undefined {
  const schemeEnd = value.indexOf("://");
  if (schemeEnd === -1) return undefined;
  const authority = value.slice(schemeEnd + 3).split(/[/?#]/, 1)[0] ?? "";
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  return /^(.*):([0-9]+)$/.exec(hostPort)?.[2];
}

/**
 * True when `value` is a usable outbound proxy URL (ADR-015): it parses with
 * `new URL`, its scheme is `http:` or `socks5:`, its host is non-empty, it
 * carries an explicit port in 1..65535, and it carries no username/password,
 * no path (beyond `/`), no query and no fragment. A syntactically wrong
 * proxy fails config validation — typos fail loudly at startup, never at
 * the first request.
 */
export function isValidProxyUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!(PROXY_SCHEMES as readonly string[]).includes(url.protocol)) return false;
  if (url.hostname === "") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.pathname !== "" && url.pathname !== "/") return false;
  if (url.search !== "" || url.hash !== "") return false;
  const port = Number(explicitPort(value));
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Validate and normalize a parsed config value against the injected
 * upstream module bundle (ADR-018). Collects every problem — unknown keys,
 * grammar violations, missing keys, duplicate ids/aliases, broken
 * cross-block references — into one `problems` list in a stable order
 * (top level first, then the `server` block, then the `auth` block, then
 * client entries, model entries (with their nested `routes`, `balance` and
 * `limits` blocks) by index, then upstream entries by index, then the
 * cross-block reference problems); returns the normalized config only when
 * the list stays empty. A key written as JSON `null` is not set at any level
 * (`withoutNulls`): an optional key takes its default, a required key is
 * reported missing — while the strict-key pass runs over the raw object, so
 * an unknown key is reported even when its value is `null`. The returned
 * config is deep-frozen: the validated shape is immutable for the process
 * lifetime — the config is read exactly once per start and never reloaded.
 *
 * `modules` is the entry point's bundle (`GatewayUpstreamModule[]`): the
 * registered `type` keys, each type's field descriptors, and nothing else —
 * a duplicate type in the bundle is a wiring bug and throws. An empty bundle
 * is honest: every upstream entry fails its `type` check.
 */
export function validateGatewayConfig(
  value: unknown,
  modules: readonly GatewayUpstreamModule[],
): ValidatedConfig {
  const problems: string[] = [];

  if (!isPlainObject(value)) {
    return { ok: false, problems: ["config root must be a JSON object"] };
  }

  for (const key of Object.keys(value)) {
    if (!TOP_LEVEL_KEYS.includes(key)) {
      problems.push(`unknown top-level key "${key}" (valid keys: ${TOP_LEVEL_KEYS.join(", ")})`);
    }
  }

  // Every field read below works on the null-stripped root — a `null` key
  // is as if it had never been written (the docstring's rule).
  const root = withoutNulls(value);

  const rawServer = root.server;
  if (rawServer !== undefined && !isPlainObject(rawServer)) {
    problems.push("server must be a JSON object");
  }

  if (isPlainObject(rawServer)) {
    for (const key of Object.keys(rawServer)) {
      if (!SERVER_KEYS.includes(key)) {
        problems.push(`server: unknown key "${key}" (valid keys: ${SERVER_KEYS.join(", ")})`);
      }
    }

    const server = withoutNulls(rawServer);

    const listen = server.listen;
    if (listen !== undefined && (typeof listen !== "string" || !isListen(listen))) {
      problems.push(`server.listen must be a "host:port" string with a port in 1-65535 (got ${shown(listen)})`);
    }

    const maxRequestBodyBytes = server.maxRequestBodyBytes;
    if (maxRequestBodyBytes !== undefined && !isValidMaxRequestBodyBytes(maxRequestBodyBytes)) {
      problems.push(
        `server.maxRequestBodyBytes must be an integer between 1 and ${MAX_REQUEST_BODY_BYTES_LIMIT} (bytes) (got ${shown(maxRequestBodyBytes)})`,
      );
    }

    const rawTls = server.tls;
    if (isPlainObject(rawTls)) {
      for (const key of Object.keys(rawTls)) {
        if (!TLS_KEYS.includes(key)) {
          problems.push(`server.tls: unknown key "${key}" (valid keys: ${TLS_KEYS.join(", ")})`);
        }
      }

      const tls = withoutNulls(rawTls);

      const enabled = tls.enabled;
      if (enabled === undefined) {
        problems.push('server.tls: missing required key "enabled"');
      } else if (typeof enabled !== "boolean") {
        problems.push(`server.tls: enabled must be a boolean (got ${shown(enabled)})`);
      }

      // cert/key are PEM file paths, not file contents — a problem line names
      // the key and the rule and never echoes the configured path value.
      for (const field of ["cert", "key"] as const) {
        const given = tls[field];
        if (given === undefined) {
          if (enabled === true) {
            problems.push(`server.tls: ${field} is required when tls is enabled`);
          }
        } else if (typeof given !== "string" || given.length === 0) {
          problems.push(`server.tls: ${field} must be a non-empty string path`);
        }
      }
    } else if (rawTls !== undefined) {
      problems.push("server.tls must be a JSON object");
    }
  }

  const rawAuth = root.auth;
  if (rawAuth !== undefined && !isPlainObject(rawAuth)) {
    problems.push("auth must be a JSON object");
  }

  if (isPlainObject(rawAuth)) {
    for (const key of Object.keys(rawAuth)) {
      if (!AUTH_KEYS.includes(key)) {
        problems.push(`auth: unknown key "${key}" (valid keys: ${AUTH_KEYS.join(", ")})`);
      }
    }

    const auth = withoutNulls(rawAuth);

    const enabled = auth.enabled;
    if (enabled === undefined) {
      problems.push('auth: missing required key "enabled"');
    } else if (typeof enabled !== "boolean") {
      problems.push(`auth: enabled must be a boolean (got ${shown(enabled)})`);
    }

    // user/passwordHash are required only while auth is enabled — a staged
    // block (enabled: false) may carry them for later. The passwordHash value
    // is never echoed into a problem line — it must never reach stderr or any
    // log (specs/architecture/security-model.md, ADR-007).
    const user = auth.user;
    if (enabled === true && (user === undefined || typeof user !== "string" || user.length === 0)) {
      problems.push("auth: user must be a non-empty string when auth is enabled");
    }

    const passwordHash = auth.passwordHash;
    if (enabled === true) {
      if (passwordHash === undefined) {
        problems.push("auth: passwordHash is required when auth is enabled");
      } else if (typeof passwordHash !== "string" || !isValidPasswordHash(passwordHash)) {
        problems.push(
          "auth: passwordHash must be a PHC-format hash (argon2id/bcrypt) — generate it with tools/hash-password.ts",
        );
      }
    } else if (passwordHash !== undefined && (typeof passwordHash !== "string" || !isValidPasswordHash(passwordHash))) {
      problems.push(
        "auth: passwordHash must be a PHC-format hash (argon2id/bcrypt) — generate it with tools/hash-password.ts",
      );
    }
  }

  const rawAffinity = root.affinity;
  if (rawAffinity !== undefined && !isPlainObject(rawAffinity)) {
    problems.push("affinity must be a JSON object");
  }

  if (isPlainObject(rawAffinity)) {
    for (const key of Object.keys(rawAffinity)) {
      if (!AFFINITY_KEYS.includes(key)) {
        problems.push(`affinity: unknown key "${key}" (valid keys: ${AFFINITY_KEYS.join(", ")})`);
      }
    }

    const affinity = withoutNulls(rawAffinity);

    if (Object.keys(affinity).length === 0) {
      problems.push(`affinity must carry at least one of ${AFFINITY_KEYS.map((key) => `"${key}"`).join(", ")}`);
    }

    const sessionIdleSeconds = affinity.sessionIdleSeconds;
    if (sessionIdleSeconds !== undefined && !isValidSessionIdleSeconds(sessionIdleSeconds)) {
      problems.push(
        `affinity: sessionIdleSeconds must be an integer in ${MIN_SESSION_IDLE_SECONDS}..${MAX_SESSION_IDLE_SECONDS}`,
      );
    }

    const continuationWindowMessages = affinity.continuationWindowMessages;
    if (continuationWindowMessages !== undefined && !isValidContinuationWindowMessages(continuationWindowMessages)) {
      problems.push(
        `affinity: continuationWindowMessages must be an integer in ${MIN_CONTINUATION_WINDOW_MESSAGES}..${MAX_CONTINUATION_WINDOW_MESSAGES}`,
      );
    }
  }

  const logLevel = root.logLevel;
  if (logLevel !== undefined && !isValidLogLevel(logLevel)) {
    problems.push(`logLevel must be one of: ${LOG_LEVELS.join(", ")} (got ${shown(logLevel)})`);
  }

  const clients = root.clients;
  if (clients !== undefined && !Array.isArray(clients)) {
    problems.push("clients must be an array of client entries");
  }

  const seenClientNames = new Map<string, number[]>();

  if (Array.isArray(clients)) {
    if (clients.length === 0) {
      problems.push("clients must be an array with at least one client entry");
    }

    clients.forEach((rawEntry, index) => {
      if (!isPlainObject(rawEntry)) {
        problems.push(`clients[${index}] must be a JSON object`);
        return;
      }

      for (const key of Object.keys(rawEntry)) {
        if (!CLIENT_KEYS.includes(key)) {
          problems.push(`clients[${index}]: unknown key "${key}" (valid keys: ${CLIENT_KEYS.join(", ")})`);
        }
      }

      const entry = withoutNulls(rawEntry);

      const name = entry.name;
      if (name === undefined) {
        problems.push(`clients[${index}]: missing required key "name"`);
      } else if (typeof name !== "string" || name.length === 0) {
        problems.push(`clients[${index}]: name must be a non-empty string`);
      } else {
        const indexes = seenClientNames.get(name);
        if (indexes === undefined) {
          seenClientNames.set(name, [index]);
        } else {
          indexes.push(index);
        }
      }

      // The client apiKey value is never echoed into a problem line — it must
      // never reach stderr or any log, exactly like an upstream apiKey
      // (specs/architecture/security-model.md). A whitespace-only value is
      // not a credential either: it fails exactly like the empty string.
      const clientKey = entry.apiKey;
      if (clientKey === undefined) {
        problems.push(`clients[${index}]: missing required key "apiKey"`);
      } else if (typeof clientKey !== "string" || clientKey.trim().length === 0) {
        problems.push(`clients[${index}]: apiKey must be a non-empty string`);
      }

      const clientModels = entry.models;
      if (!Array.isArray(clientModels) || clientModels.length === 0) {
        problems.push(`clients[${index}]: models must be an array with at least one model alias`);
      } else {
        const seenRefs = new Set<string>();
        clientModels.forEach((ref, refIndex) => {
          if (typeof ref !== "string" || ref.length === 0) {
            problems.push(`clients[${index}]: models[${refIndex}] must be a non-empty string naming a models[].alias`);
          } else if (seenRefs.has(ref)) {
            problems.push(`clients[${index}]: duplicate model alias "${ref}" in the models array`);
          } else {
            seenRefs.add(ref);
          }
        });
      }
    });

    for (const [name, indexes] of seenClientNames) {
      if (indexes.length > 1) {
        problems.push(`duplicate client name "${name}" (entries ${indexes.join(", ")})`);
      }
    }
  }

  const models = root.models;
  if (models !== undefined && !Array.isArray(models)) {
    problems.push("models must be an array of model entries");
  }

  const seenAliases = new Map<string, number[]>();

  if (Array.isArray(models)) {
    if (models.length === 0) {
      problems.push("models must be an array with at least one model entry");
    }

    models.forEach((rawEntry, index) => {
      if (!isPlainObject(rawEntry)) {
        problems.push(`models[${index}] must be a JSON object`);
        return;
      }

      for (const key of Object.keys(rawEntry)) {
        if (!MODEL_KEYS.includes(key)) {
          problems.push(`models[${index}]: unknown key "${key}" (valid keys: ${MODEL_KEYS.join(", ")})`);
        }
      }

      const entry = withoutNulls(rawEntry);

      const alias = entry.alias;
      if (alias === undefined) {
        problems.push(`models[${index}]: missing required key "alias"`);
      } else if (typeof alias !== "string" || !isValidModelAlias(alias)) {
        problems.push(
          `models[${index}]: model alias ${shown(alias)} must be a non-empty string without "/" or whitespace ("/" is the upstream-prefix separator)`,
        );
      } else {
        const indexes = seenAliases.get(alias);
        if (indexes === undefined) {
          seenAliases.set(alias, [index]);
        } else {
          indexes.push(index);
        }
      }

      const routes = entry.routes;
      if (!Array.isArray(routes) || routes.length === 0) {
        problems.push(`models[${index}]: routes must be an array with at least one route entry`);
      } else {
        const seenPairs = new Set<string>();
        routes.forEach((rawRoute, routeIndex) => {
          if (!isPlainObject(rawRoute)) {
            problems.push(`models[${index}]: routes[${routeIndex}] must be a JSON object`);
            return;
          }

          for (const key of Object.keys(rawRoute)) {
            if (!MODEL_ROUTE_KEYS.includes(key)) {
              problems.push(
                `models[${index}]: routes[${routeIndex}]: unknown key "${key}" (valid keys: ${MODEL_ROUTE_KEYS.join(", ")})`,
              );
            }
          }

          const route = withoutNulls(rawRoute);

          const routeUpstream = route.upstream;
          if (routeUpstream === undefined) {
            problems.push(`models[${index}]: routes[${routeIndex}]: missing required key "upstream"`);
          } else if (typeof routeUpstream !== "string" || routeUpstream.length === 0) {
            problems.push(
              `models[${index}]: routes[${routeIndex}]: upstream must be a non-empty string naming an upstreams[].id`,
            );
          }

          const routeModel = route.model;
          if (routeModel === undefined) {
            problems.push(`models[${index}]: routes[${routeIndex}]: missing required key "model"`);
          } else if (typeof routeModel !== "string" || routeModel.length === 0) {
            problems.push(
              `models[${index}]: routes[${routeIndex}]: model must be a non-empty string (the provider-native model name)`,
            );
          }

          const weight = route.weight;
          if (weight !== undefined && !isPositiveWeight(weight)) {
            problems.push(`models[${index}]: routes[${routeIndex}]: weight must be a positive integer`);
          }

          const priority = route.priority;
          if (priority !== undefined && !isNonNegativeInteger(priority)) {
            problems.push(`models[${index}]: routes[${routeIndex}]: priority must be a non-negative integer`);
          }

          const errorCooldownSeconds = route.errorCooldownSeconds;
          if (errorCooldownSeconds !== undefined && !isNonNegativeInteger(errorCooldownSeconds)) {
            problems.push(
              `models[${index}]: routes[${routeIndex}]: errorCooldownSeconds must be a non-negative integer`,
            );
          }

          if (
            typeof routeUpstream === "string" &&
            routeUpstream.length > 0 &&
            typeof routeModel === "string" &&
            routeModel.length > 0
          ) {
            const pair = `${routeUpstream}/${routeModel}`;
            if (seenPairs.has(pair)) {
              problems.push(`models[${index}]: duplicate route "${pair}" in the routes array`);
            } else {
              seenPairs.add(pair);
            }
          }
        });
      }

      const rawBalance = entry.balance;
      if (rawBalance === undefined) {
        problems.push(`models[${index}]: missing required key "balance"`);
      } else if (!isPlainObject(rawBalance)) {
        problems.push(`models[${index}]: balance must be a JSON object`);
      } else {
        for (const key of Object.keys(rawBalance)) {
          if (!BALANCE_KEYS.includes(key)) {
            problems.push(`models[${index}]: balance: unknown key "${key}" (valid keys: ${BALANCE_KEYS.join(", ")})`);
          }
        }

        const balance = withoutNulls(rawBalance);

        const strategy = balance.strategy;
        if (strategy === undefined) {
          problems.push(`models[${index}]: balance: missing required key "strategy"`);
        } else if (!(BALANCE_STRATEGIES as readonly unknown[]).includes(strategy)) {
          problems.push(
            `models[${index}]: balance: strategy must be one of: ${BALANCE_STRATEGIES.join(", ")} (got ${shown(strategy)})`,
          );
        } else if (Array.isArray(routes)) {
          // Strategy/route-weight consistency: a weighted strategy needs a
          // weight on every route; plain round-robin ignores weights, so a
          // configured weight is a config error, never silently ignored.
          const weighted = strategy === "weighted-round-robin";
          routes.forEach((rawRoute, routeIndex) => {
            // the null-stripped view: a `null` weight is an unweighted route
            const route = isPlainObject(rawRoute) ? withoutNulls(rawRoute) : rawRoute;
            if (!isPlainObject(route)) return;
            if (weighted && route.weight === undefined) {
              problems.push(
                `models[${index}]: routes[${routeIndex}]: weight is required when the balance strategy is "weighted-round-robin"`,
              );
            } else if (!weighted && route.weight !== undefined) {
              problems.push(
                `models[${index}]: routes[${routeIndex}]: weight is only valid when the balance strategy is "weighted-round-robin" (strategy is ${shown(strategy)})`,
              );
            }
            // Strategy/priority consistency: the priority tiers belong to the
            // "priority" strategy alone — a configured priority under a
            // rotation strategy is a config error, never silently ignored.
            if (strategy !== "priority" && route.priority !== undefined) {
              problems.push(
                `models[${index}]: routes[${routeIndex}]: priority is only valid when the balance strategy is "priority" (strategy is ${shown(strategy)})`,
              );
            }
          });
        }
      }

      const rawLimits = entry.limits;
      if (rawLimits !== undefined) {
        if (!isPlainObject(rawLimits)) {
          problems.push(`models[${index}]: limits must be a JSON object`);
        } else {
          for (const key of Object.keys(rawLimits)) {
            if (!LIMITS_KEYS.includes(key)) {
              problems.push(`models[${index}]: limits: unknown key "${key}" (valid keys: ${LIMITS_KEYS.join(", ")})`);
            }
          }

          const limits = withoutNulls(rawLimits);

          if (Object.keys(limits).length === 0) {
            problems.push(`models[${index}]: limits must carry at least one of "context", "output"`);
          }

          const context = limits.context;
          if (context !== undefined && !isPositiveInteger(context)) {
            problems.push(`models[${index}]: limits: context must be a positive integer`);
          }

          const output = limits.output;
          if (output !== undefined && !isPositiveInteger(output)) {
            problems.push(`models[${index}]: limits: output must be a positive integer`);
          }
        }
      }

      const rawRetry = entry.retry;
      if (rawRetry !== undefined) {
        if (!isPlainObject(rawRetry)) {
          problems.push(`models[${index}]: retry must be a JSON object`);
        } else {
          for (const key of Object.keys(rawRetry)) {
            if (!RETRY_KEYS.includes(key)) {
              problems.push(`models[${index}]: retry: unknown key "${key}" (valid keys: ${RETRY_KEYS.join(", ")})`);
            }
          }

          const retry = withoutNulls(rawRetry);

          const retries = retry.retries;
          if (retries === undefined) {
            problems.push(`models[${index}]: retry: missing required key "retries"`);
          } else if (!isValidRetryCount(retries)) {
            problems.push(`models[${index}]: retry: retries must be an integer in 1..${MAX_MODEL_RETRIES}`);
          }

          const intervalMs = retry.intervalMs;
          if (intervalMs !== undefined && !isValidRetryIntervalMs(intervalMs)) {
            problems.push(`models[${index}]: retry: intervalMs must be an integer in 0..${MAX_RETRY_INTERVAL_MS}`);
          }
        }
      }
    });

    for (const [alias, indexes] of seenAliases) {
      if (indexes.length > 1) {
        problems.push(`duplicate model alias "${alias}" (entries ${indexes.join(", ")})`);
      }
    }
  }

  // Cross-block reference, clients → models: every alias a client lists must
  // be defined in the models block. Checked only against aliases that
  // validated (a broken models block already fails the config on its own).
  if (Array.isArray(clients) && Array.isArray(models)) {
    const aliases = new Set(seenAliases.keys());
    clients.forEach((entry, index) => {
      if (!isPlainObject(entry) || !Array.isArray(entry.models)) return;
      entry.models.forEach((ref, refIndex) => {
        if (typeof ref === "string" && ref.length > 0 && !aliases.has(ref)) {
          problems.push(`clients[${index}]: models[${refIndex}]: unknown model alias "${ref}" — no models[] entry defines it`);
        }
      });
    });
  }

  const upstreams = root.upstreams;
  if (!Array.isArray(upstreams) || upstreams.length === 0) {
    problems.push("upstreams must be an array with at least one upstream entry");
    return { ok: false, problems };
  }

  const moduleByType = upstreamModuleIndex(modules);
  const seenIds = new Map<string, number[]>();
  const normalizedUpstreams: Record<string, unknown>[] = [];

  upstreams.forEach((rawEntry, index) => {
    const checked = validateUpstreamEntryFile(rawEntry, index, moduleByType);
    problems.push(...checked.problems);
    if (checked.normalized !== undefined) {
      normalizedUpstreams.push(checked.normalized);
    }
    if (checked.id !== undefined) {
      const indexes = seenIds.get(checked.id);
      if (indexes === undefined) {
        seenIds.set(checked.id, [index]);
      } else {
        indexes.push(index);
      }
    }
  });

  for (const [id, indexes] of seenIds) {
    if (indexes.length > 1) {
      problems.push(`duplicate upstream id "${id}" (entries ${indexes.join(", ")})`);
    }
  }

  // Cross-block reference, models → upstreams: every route must name a
  // registered upstream id. Checked only when the upstreams array parsed —
  // otherwise the config already fails on the upstreams problems.
  if (Array.isArray(models)) {
    const upstreamIds = new Set(seenIds.keys());
    models.forEach((entry, index) => {
      if (!isPlainObject(entry) || !Array.isArray(entry.routes)) return;
      entry.routes.forEach((route, routeIndex) => {
        if (!isPlainObject(route)) return;
        const routeUpstream = route.upstream;
        if (typeof routeUpstream === "string" && routeUpstream.length > 0 && !upstreamIds.has(routeUpstream)) {
          problems.push(
            `models[${index}]: routes[${routeIndex}]: unknown upstream "${routeUpstream}" — no upstreams[] entry declares this id`,
          );
        }
      });
    });
  }

  if (problems.length > 0) {
    return { ok: false, problems };
  }

  // The null-stripped views of the two optional blocks — their raw forms
  // served only the strict-key passes above.
  const server = isPlainObject(rawServer) ? withoutNulls(rawServer) : undefined;
  const serverBlock: NormalizedServerConfig = {
    listen: server !== undefined && typeof server.listen === "string" ? server.listen : DEFAULT_LISTEN,
    maxRequestBodyBytes:
      server !== undefined && isValidMaxRequestBodyBytes(server.maxRequestBodyBytes)
        ? server.maxRequestBodyBytes
        : DEFAULT_MAX_REQUEST_BODY_BYTES,
  };
  if (server !== undefined && isPlainObject(server.tls)) {
    serverBlock.tls = {
      enabled: server.tls.enabled as boolean,
      ...(typeof server.tls.cert === "string" ? { cert: server.tls.cert } : {}),
      ...(typeof server.tls.key === "string" ? { key: server.tls.key } : {}),
    };
  }

  const auth = isPlainObject(rawAuth) ? withoutNulls(rawAuth) : undefined;
  const authBlock: AuthConfig | undefined =
    auth !== undefined
      ? {
          enabled: auth.enabled as boolean,
          ...(typeof auth.user === "string" ? { user: auth.user } : {}),
          ...(typeof auth.passwordHash === "string" ? { passwordHash: auth.passwordHash } : {}),
        }
      : undefined;

  const affinity = isPlainObject(rawAffinity) ? withoutNulls(rawAffinity) : undefined;
  const affinityBlock: NormalizedAffinityConfig = {
    sessionIdleSeconds:
      affinity !== undefined && isValidSessionIdleSeconds(affinity.sessionIdleSeconds)
        ? affinity.sessionIdleSeconds
        : DEFAULT_SESSION_IDLE_SECONDS,
    continuationWindowMessages:
      affinity !== undefined && isValidContinuationWindowMessages(affinity.continuationWindowMessages)
        ? affinity.continuationWindowMessages
        : DEFAULT_CONTINUATION_WINDOW_MESSAGES,
  };

  const clientsBlock: ClientConfig[] | undefined = Array.isArray(clients)
    ? (clients as Record<string, unknown>[]).map((entry) => ({
        name: entry.name as string,
        apiKey: entry.apiKey as string,
        models: [...(entry.models as string[])],
      }))
    : undefined;

  const modelsBlock: ModelConfig[] | undefined = Array.isArray(models)
    ? (models as Record<string, unknown>[]).map((entry) => ({
        alias: entry.alias as string,
        routes: (entry.routes as Record<string, unknown>[]).map((route) => ({
          upstream: route.upstream as string,
          model: route.model as string,
          ...(typeof route.weight === "number" ? { weight: route.weight } : {}),
          ...(typeof route.priority === "number" ? { priority: route.priority } : {}),
          ...(typeof route.errorCooldownSeconds === "number"
            ? { errorCooldownSeconds: route.errorCooldownSeconds }
            : {}),
        })),
        balance: { strategy: (entry.balance as Record<string, unknown>).strategy as BalanceStrategy },
        ...normalizedLimits(entry.limits),
        ...normalizedRetry(entry.retry),
      }))
    : undefined;

  return {
    ok: true,
    config: deepFreeze({
      server: serverBlock,
      logLevel: isValidLogLevel(logLevel) ? logLevel : DEFAULT_LOG_LEVEL,
      affinity: affinityBlock,
      ...(authBlock !== undefined ? { auth: authBlock } : {}),
      ...(clientsBlock !== undefined ? { clients: clientsBlock } : {}),
      ...(modelsBlock !== undefined ? { models: modelsBlock } : {}),
      upstreams: normalizedUpstreams as UpstreamConfig[],
    }),
  };
}

/**
 * True when `value` is a JSON object (not an array, not null). Exported for
 * `src/config/store.ts`, whose per-entry write validators apply the same
 * plain-object gate the startup validator applies.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A shallow copy of a plain object without its `null`-valued keys — the
 * grammar's "null means not set" rule, applied one object at a time: a key
 * written as JSON `null` reads exactly like an omitted key (an optional field
 * takes its default or is cleared, a required one is reported missing) at
 * every level of the config. Keys named in `keep` keep their `null` — the
 * store's optional fields whose explicit clear must not read as "absent from
 * the patch" (an absent pin or proxy on update keeps the stored value, D7).
 * The strict-key pass always runs over the raw object, so an unknown key is
 * reported even when its value is `null`. Exported for `src/config/store.ts`.
 */
export function withoutNulls<T extends Record<string, unknown>>(
  value: T,
  keep: readonly string[] = [],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== null || keep.includes(key)) result[key] = item;
  }
  return result;
}

/**
 * Copy a validated `limits` block into a normalized model entry — only the
 * known keys, and the block only when it carries at least one of them (an
 * empty block never validates, so the normalized shape stays honest even for
 * a value that failed and is never handed out).
 */
function normalizedLimits(value: unknown): { limits: ModelLimitsConfig } | {} {
  if (!isPlainObject(value)) return {};
  const limits: ModelLimitsConfig = {
    ...(typeof value.context === "number" ? { context: value.context } : {}),
    ...(typeof value.output === "number" ? { output: value.output } : {}),
  };
  return Object.keys(limits).length > 0 ? { limits } : {};
}

/**
 * Copy a validated `retry` block into a normalized model entry — only the
 * known keys, and the block only when the required `retries` is present (the
 * same honesty rule as `normalizedLimits`: an empty block never validates, so
 * the normalized shape stays honest even for a value that failed and is never
 * handed out).
 */
function normalizedRetry(value: unknown): { retry: ModelRetryConfig } | {} {
  if (!isPlainObject(value) || typeof value.retries !== "number") return {};
  const retry: ModelRetryConfig = {
    retries: value.retries,
    ...(typeof value.intervalMs === "number" ? { intervalMs: value.intervalMs } : {}),
  };
  return { retry };
}

/**
 * Freeze `value` and every nested object/array it holds, in place. The
 * validated config is handed out frozen: nothing downstream mutates the
 * startup-derived shape (specs/domains/configuration.md "Invariants").
 * Plain values pass through unchanged. Exported for `src/config/store.ts`,
 * which re-freezes the rebuilt config after every applied runtime mutation
 * so the store hands out the same immutable shape the startup loader does.
 */
export function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
    return Object.freeze(value) as T;
  }
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value as Record<string, unknown>)) {
      deepFreeze(item);
    }
    return Object.freeze(value) as T;
  }
  return value;
}

// ---------------------------------------------------------------------------
// the upstream engine — descriptor-driven entry validation (ADR-018)
// ---------------------------------------------------------------------------

/**
 * The fixed mask replacing every credential in the management view — and
 * the literal the WIRE grammar refuses as a credential value (ADR-013 D7,
 * ADR-016 D4). Declared here because the wire grammar needs the literal;
 * `src/config/redact.ts` re-exports it.
 */
export const CONFIGURED_MASK = "[Configured]";

/** A per-entry WIRE-grammar result: the normalized entry or its value-free problems. */
export type ValidatedUpstreamEntry =
  | { ok: true; value: UpstreamConfig }
  | { ok: false; problems: string[] };

/** The engine's per-entry FILE-grammar result. */
interface UpstreamEntryFileCheck {
  problems: string[];
  /** the id when it validated — feeds the whole-array uniqueness map */
  id?: string;
  /** the normalized entry when the type resolved and every field held */
  normalized?: Record<string, unknown>;
}

/** A per-field result shared by both grammars. */
interface UpstreamFieldCheck {
  problems: string[];
  value?: unknown;
}

/** The entry's full key set for one resolved descriptor: the shell, then the descriptor's fields. */
function upstreamEntryKeys(module: GatewayUpstreamModule): string[] {
  return ["type", "id", ...module.descriptor.fields.map((field) => field.key)];
}

/**
 * The entry's key set when no descriptor resolves (the `type` key is itself
 * missing or unknown): the shell plus every registered type's fields, so an
 * unknown key is still reported — totality survives the unresolvable type.
 */
function upstreamEntryKeysUnion(moduleByType: ReadonlyMap<string, GatewayUpstreamModule>): string[] {
  return [
    "type",
    "id",
    ...new Set(
      [...moduleByType.values()].flatMap((module) => module.descriptor.fields.map((field) => field.key)),
    ),
  ];
}

/**
 * The FILE grammar for one upstream entry (ADR-018): the engine owns the
 * shell — `type` resolves against the bundle, `id` obeys
 * `UPSTREAM_ID_PATTERN` — and hands every remaining key to the resolved
 * descriptor's fields. When the type does not resolve, the entry already
 * fails on the type problem and its per-type fields are skipped: their
 * grammar is the missing descriptor's, and inventing one would fabricate
 * problems. The `null` rule ran before this function; the strict-key pass
 * sees the raw entry.
 */
function validateUpstreamEntryFile(
  rawEntry: unknown,
  index: number,
  moduleByType: ReadonlyMap<string, GatewayUpstreamModule>,
): UpstreamEntryFileCheck {
  const label = `upstreams[${index}]`;
  if (!isPlainObject(rawEntry)) {
    return { problems: [`${label} must be a JSON object`] };
  }

  const problems: string[] = [];
  const entry = withoutNulls(rawEntry);
  const registered = [...moduleByType.keys()];

  const module = typeof entry.type === "string" ? moduleByType.get(entry.type) : undefined;
  const validKeys = module !== undefined ? upstreamEntryKeys(module) : upstreamEntryKeysUnion(moduleByType);
  for (const key of Object.keys(rawEntry)) {
    if (!validKeys.includes(key)) {
      problems.push(`${label}: unknown key "${key}" (valid keys: ${validKeys.join(", ")})`);
    }
  }

  const type = entry.type;
  if (type === undefined) {
    problems.push(`${label}: missing required key "type" (registered upstream types: ${registered.join(", ")})`);
  } else if (module === undefined) {
    problems.push(`${label}: unknown upstream type ${shown(type)} (registered upstream types: ${registered.join(", ")})`);
  }

  const id = entry.id;
  let validId: string | undefined;
  if (id === undefined) {
    problems.push(`${label}: missing required key "id"`);
  } else if (typeof id !== "string" || !UPSTREAM_ID_PATTERN.test(id)) {
    problems.push(
      `${label}: upstream id ${shown(id)} must match ^[a-z0-9][a-z0-9-]*$ (lowercase letters, digits, hyphens; never "/")`,
    );
  } else {
    validId = id;
  }

  const normalized: Record<string, unknown> = {};
  let clean = module !== undefined && validId !== undefined;
  if (module !== undefined) {
    for (const field of module.descriptor.fields) {
      const checked = validateFieldFile(field, entry[field.key], label);
      problems.push(...checked.problems);
      if (checked.problems.length > 0) clean = false;
      if (checked.value !== undefined) normalized[field.key] = checked.value;
    }
  }

  if (validId === undefined) {
    return { problems };
  }
  // The id feeds the whole-array uniqueness map and the models→upstreams
  // cross-check regardless of the per-field verdicts — an entry whose pin
  // failed still declares its id (the old fixed-key validator recorded it
  // the same way); `normalized` is handed out only for fully clean entries.
  return {
    problems,
    id: validId,
    ...(clean ? { normalized: { type: entry.type as string, id: validId, ...normalized } } : {}),
  };
}

/**
 * The FILE grammar for one descriptor field (ADR-018). Required classes
 * (`required-credential`, `verbatim`) report a missing key; the
 * `optional-pin-like` class reads absent / `null` (stripped) as no value,
 * refuses a non-string and a whitespace-only value BEFORE its own grammar
 * (ADR-016 — never a silent clear), and normalizes `""` to "not set" — the
 * stored entry never carries the key empty. `plain` is optional and read
 * under the null rule. Every class validates the normalized value and is
 * stored only when it held; problem texts come from the descriptor, the
 * `${label}: ${key} ` composition from the engine.
 */
function validateFieldFile(field: UpstreamFieldDescriptor, raw: unknown, label: string): UpstreamFieldCheck {
  if (raw === undefined) {
    if (field.class === "required-credential" || field.class === "verbatim") {
      return { problems: [`${label}: missing required key "${field.key}"`] };
    }
    return { problems: [] };
  }

  if (field.class === "optional-pin-like") {
    if (typeof raw !== "string") {
      return {
        problems: [`${label}: ${field.key} ${field.problems.notString?.() ?? field.problems.invalid(raw)}`],
      };
    }
    if (isWhitespaceOnly(raw)) {
      return {
        problems: [`${label}: ${field.key} ${field.problems.whitespaceOnly?.() ?? field.problems.invalid(raw)}`],
      };
    }
  }

  const normalized = typeof raw === "string" && field.normalize !== undefined ? field.normalize(raw) : raw;
  if (normalized === undefined) {
    return { problems: [] }; // normalized to "not set" — never carried as ""
  }
  if (!field.validate(normalized)) {
    return { problems: [`${label}: ${field.key} ${field.problems.invalid(raw)}`] };
  }
  return { problems: [], value: normalized };
}

/**
 * How one write-body value reads under the WIRE grammar (ADR-016's table):
 * `absent` (the key was not sent), `clear` (`null` or the exact empty
 * string — one signal), `blank` (whitespace-only but not `""` — never a
 * value), or `value` (anything else). Classified on the RAW body, before
 * the null rule drops `null` keys.
 */
type WireKind = "absent" | "clear" | "blank" | "value";

export function wireKind(raw: unknown): WireKind {
  if (raw === undefined) return "absent";
  if (raw === null || raw === "") return "clear";
  if (typeof raw === "string" && raw.trim() === "") return "blank";
  return "value";
}

/**
 * The WIRE grammar for one upstream entry (ADR-018): the runtime store's
 * whole-upstream validation, descriptor-driven like the FILE grammar. The
 * three wire-grammar classes are classified on the RAW body — a required
 * credential keeps when absent and refuses the clear signal; an
 * optional-pin-like field keeps when absent, clears on `null` / `""`, and
 * refuses whitespace-only; a `verbatim` field is required on every write;
 * a `plain` field is replaced wholesale (absent = not set). Every other
 * key follows the null rule through the keep-list. The id — given or
 * inherited — must not collide with `others` and never changes on an
 * update; the returned entry is normalized exactly like the startup
 * validator's (a stored entry never carries a pin-like field as `""`).
 */
export function validateUpstreamWrite(
  given: unknown,
  context: { others: readonly UpstreamConfig[]; existing?: UpstreamConfig },
  modules: readonly GatewayUpstreamModule[],
): ValidatedUpstreamEntry {
  const problems: string[] = [];
  if (!isPlainObject(given)) {
    return { ok: false, problems: ["upstream entry must be a JSON object"] };
  }

  const moduleByType = upstreamModuleIndex(modules);
  const registered = [...moduleByType.keys()];
  const label = "upstream";

  // The descriptor that reads this body: the body's own `type` when it is
  // registered, else the updated entry's (an update inherits the type) —
  // and when neither resolves, the union key set keeps the strict-key pass
  // total while the type problem fails the write anyway.
  const rawType = (given as Record<string, unknown>).type;
  const module =
    (typeof rawType === "string" ? moduleByType.get(rawType) : undefined) ??
    (context.existing !== undefined ? moduleByType.get(context.existing.type) : undefined);

  const validKeys = module !== undefined ? upstreamEntryKeys(module) : upstreamEntryKeysUnion(moduleByType);
  for (const key of Object.keys(given)) {
    if (!validKeys.includes(key)) {
      problems.push(`${label}: unknown key "${key}" (valid keys: ${validKeys.join(", ")})`);
    }
  }

  // The grammar's null rule, point-applied: a `null` body value is the key
  // not set — `type`, `id` and every plain/verbatim field read exactly as
  // if omitted (the strict-key pass above still saw the raw body). The
  // optional-pin-like fields keep their `null` so an explicit clear never
  // collapses into "absent from the patch", which on update means keep.
  const keepNull =
    module !== undefined
      ? module.descriptor.fields.filter((field) => field.class === "optional-pin-like").map((field) => field.key)
      : [...moduleByType.values()].flatMap((module) =>
          module.descriptor.fields.filter((field) => field.class === "optional-pin-like").map((field) => field.key),
        );
  const input = withoutNulls(given, keepNull);

  const type = input.type;
  let validType: UpstreamType | undefined;
  if (type === undefined) {
    problems.push(`${label}: missing required key "type" (registered upstream types: ${registered.join(", ")})`);
  } else if (module === undefined || typeof type !== "string") {
    problems.push(`${label}: unknown upstream type ${shown(type)} (registered upstream types: ${registered.join(", ")})`);
  } else {
    validType = type;
  }

  const id = input.id;
  let validId: string | undefined;
  if (id === undefined) {
    if (context.existing === undefined) {
      problems.push(`${label}: missing required key "id"`);
    } else {
      validId = context.existing.id;
    }
  } else if (typeof id !== "string" || !UPSTREAM_ID_PATTERN.test(id)) {
    problems.push(
      `${label}: upstream id ${shown(id)} must match ^[a-z0-9][a-z0-9-]*$ (lowercase letters, digits, hyphens; never "/")`,
    );
  } else if (context.existing !== undefined && id !== context.existing.id) {
    problems.push(
      `${label}: id ${shown(id)} does not match the updated entry's id ${shown(context.existing.id)} — an upstream id is immutable (delete and re-create to rename)`,
    );
  } else if (context.others.some((entry) => entry.id === id)) {
    problems.push(`${label}: duplicate upstream id ${shown(id)}`);
  } else {
    validId = id;
  }

  const normalized: Record<string, unknown> = {};
  let clean = module !== undefined && validType !== undefined && validId !== undefined;
  if (module !== undefined) {
    for (const field of module.descriptor.fields) {
      const checked = validateFieldWire(
        field,
        (given as Record<string, unknown>)[field.key],
        context.existing === undefined ? undefined : context.existing[field.key],
        label,
      );
      problems.push(...checked.problems);
      if (checked.problems.length > 0) clean = false;
      if (checked.value !== undefined) normalized[field.key] = checked.value;
    }
  }

  if (problems.length > 0 || !clean) {
    return { ok: false, problems };
  }
  return {
    ok: true,
    value: { type: validType as UpstreamType, id: validId as string, ...normalized } as UpstreamConfig,
  };
}

/**
 * The WIRE grammar for one descriptor field (ADR-018) — the class flows of
 * {@link validateUpstreamWrite}, one field at a time. `raw` is the body
 * value BEFORE the null rule (a `null` must not read as "absent from the
 * patch"); `existing` is the stored value on an update (absent on a
 * create). Problem texts come from the descriptor.
 */
function validateFieldWire(
  field: UpstreamFieldDescriptor,
  raw: unknown,
  existing: unknown,
  label: string,
): UpstreamFieldCheck {
  const compose = (text: string): string => `${label}: ${field.key} ${text}`;
  const missing = `${label}: missing required key "${field.key}"`;

  if (field.class === "required-credential") {
    switch (wireKind(raw)) {
      case "absent":
        return existing === undefined ? { problems: [missing] } : { problems: [], value: existing };
      case "clear":
        if (existing === undefined) {
          return {
            problems: [raw === null ? missing : compose(field.problems.invalid(raw))],
          };
        }
        return {
          problems: [
            compose(
              field.problems.cannotClear?.() ??
                "cannot be cleared — send a new value, or omit the field to keep the stored one",
            ),
          ],
        };
      case "blank":
        return {
          problems: [
            compose(field.problems.blank?.() ?? "must not be whitespace-only — send the real value, or omit the field to keep the stored one"),
          ],
        };
      case "value":
        break;
    }
    if (typeof raw !== "string") {
      return { problems: [compose(field.problems.invalid(raw))] };
    }
    if (field.problems.mask !== undefined && raw === CONFIGURED_MASK) {
      return { problems: [compose(field.problems.mask())] };
    }
    const normalized = field.normalize !== undefined ? field.normalize(raw) : raw;
    if (!field.validate(normalized)) {
      return { problems: [compose(field.problems.invalid(raw))] };
    }
    return { problems: [], value: normalized };
  }

  if (field.class === "optional-pin-like") {
    switch (wireKind(raw)) {
      case "absent":
        return existing === undefined ? { problems: [] } : { problems: [], value: existing };
      case "clear":
        return { problems: [] }; // the explicit clear — the entry carries no key
      case "blank":
        return {
          problems: [
            compose(field.problems.blank?.() ?? "must not be whitespace-only — send null or an empty string to clear, or a real value"),
          ],
        };
      case "value":
        break;
    }
    if (typeof raw !== "string") {
      return { problems: [compose(field.problems.notString?.() ?? field.problems.invalid(raw))] };
    }
    if (field.problems.mask !== undefined && raw === CONFIGURED_MASK) {
      return { problems: [compose(field.problems.mask())] };
    }
    const normalized = field.normalize !== undefined ? field.normalize(raw) : raw;
    if (normalized === undefined) {
      return { problems: [] }; // defensive: a non-blank string normalizes to a value
    }
    if (!field.validate(normalized)) {
      return { problems: [compose(field.problems.invalid(raw))] };
    }
    return { problems: [], value: normalized };
  }

  if (field.class === "verbatim") {
    // read through the null rule: a `null` body value is the key not set —
    // reported missing exactly like an absent one (required on every write)
    if (raw === undefined || raw === null) {
      return { problems: [missing] };
    }
    const normalized = typeof raw === "string" && field.normalize !== undefined ? field.normalize(raw) : raw;
    if (!field.validate(normalized)) {
      return { problems: [compose(field.problems.invalid(raw))] };
    }
    return { problems: [], value: normalized };
  }

  // plain: optional, replaced wholesale — absent (or `null`, via the null
  // rule) leaves the entry without the field, never keeps a stored value
  if (raw === undefined || raw === null) {
    return { problems: [] };
  }
  const normalized = typeof raw === "string" && field.normalize !== undefined ? field.normalize(raw) : raw;
  if (!field.validate(normalized)) {
    return { problems: [compose(field.problems.invalid(raw))] };
  }
  return { problems: [], value: normalized };
}

/** Render a rejected value for a problem line; strings are quoted. */
function shown(value: unknown): string {
  return typeof value === "string" ? `"${value}"` : String(value);
}

/**
 * The public quoting helper for descriptor problem formulations: only
 * non-secret fields echo the rejected value — a `verbatim` / `plain`
 * field's `problems.invalid` may embed `shownValue(raw)`, while
 * credential- and pin-grade formulations stay value-free
 * (specs/architecture/security-model.md).
 */
export function shownValue(value: unknown): string {
  return shown(value);
}
