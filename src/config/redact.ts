/**
 * The redacted management view of the gateway configuration
 * (specs/contracts/gateway-management.md): the only config shape that ever
 * crosses into the HTTP layer.
 *
 * The view is built field by field — never by spreading a config entry:
 * every `apiKey` (upstream or client) is always the fixed mask and a
 * configured `auth.passwordHash` becomes the same mask, an absent one
 * `null`; `baseUrl`, `proxy` and `tlsFingerprint` are copied verbatim —
 * none can carry a credential (the proxy grammar rejects userinfo, ADR-015;
 * the pin is base64(SHA-256(SPKI DER)) of the certificate the upstream
 * serves to every TLS client — publicly derivable, masking it carries no
 * information, ADR-017), an absent `proxy` / `tlsFingerprint` becomes
 * `null`. The real key and hash values are simply not copied, so no handler
 * downstream of this function can serialize them. `server` mirrors the
 * config's listener block verbatim — `listen`, the request-body cap and the
 * `cert`/`key` PEM paths are not secret.
 * The mask is the view's own literal `[Configured]`,
 * deliberately distinct from the logging layer's censor (`[Redacted]`,
 * src/logging/logger.ts): the view marks "a credential is configured here",
 * while the censor stands for any redacted value in a log line, including
 * client-supplied ones (specs/architecture/security-model.md).
 */
import type { LogLevel } from "../types.ts";
import type {
  BalanceStrategy,
  GatewayUpstreamModule,
  NormalizedGatewayConfig,
  UpstreamConfig,
  UpstreamType,
} from "./schema.ts";
import { CONFIGURED_MASK, upstreamModuleIndex } from "./schema.ts";

/** The fixed mask replacing every credential in the management view (declared by the schema grammar, re-exported here). */
export { CONFIGURED_MASK };

/** One upstream entry of the redacted view — descriptor-driven masking (ADR-018). */
export interface RedactedUpstreamConfig {
  type: UpstreamType;
  /** ^[a-z0-9][a-z0-9-]*$ — mirrors the config entry */
  id: string;
  /**
   * The entry type's descriptor fields: a `masked` field is always the
   * fixed `[Configured]` mask (presence visible, value never), a
   * `verbatim` field is the configured value copied verbatim — `null` when
   * absent. Key order mirrors the descriptor's declaration order.
   */
  [field: string]: unknown;
}

/** TLS options of the redacted view — paths verbatim, absent values as `null`. */
export interface RedactedTlsConfig {
  /** mirrors the config's `server.tls.enabled` */
  enabled: boolean;
  /** verbatim PEM certificate-chain path — not secret; `null` when absent */
  cert: string | null;
  /** verbatim PEM private-key path — not secret; `null` when absent */
  key: string | null;
}

/** The redacted `server` block of the effective configuration. */
export interface RedactedServerConfig {
  /** the effective `listen` value after startup normalization */
  listen: string;
  /** the effective request-body cap in bytes after startup normalization — not secret */
  maxRequestBodyBytes: number;
  /** `null` when the config carries no `tls` block */
  tls: RedactedTlsConfig | null;
}

/** The redacted `affinity` block of the effective configuration — the values are not secret. */
export interface RedactedAffinityConfig {
  /** verbatim idle-session window in seconds after startup normalization */
  sessionIdleSeconds: number;
  /** verbatim continuation lookback window in messages after startup normalization */
  continuationWindowMessages: number;
}

/** The redacted `auth` block of the effective configuration (ADR-007). */
export interface RedactedAuthConfig {
  /** mirrors the config's `auth.enabled` */
  enabled: boolean;
  /** verbatim operator login — it identifies, it does not authenticate; `null` when absent */
  user: string | null;
  /** the fixed mask when configured, `null` when absent — the hash never crosses into the view */
  passwordHash: string | null;
}

/** One client entry of the redacted view — the credential replaced by the mask. */
export interface RedactedClientConfig {
  /** verbatim client name — identifies the entry, it does not authenticate */
  name: string;
  /** always the fixed mask — presence visible, value never */
  apiKey: string;
  /** verbatim model aliases — not secret */
  models: string[];
}

/** One route of the redacted view — upstream id, model name, weight, priority and error cooldown are not secret. */
export interface RedactedModelRouteConfig {
  /** verbatim upstream id the route targets */
  upstream: string;
  /** verbatim provider-native model name */
  model: string;
  /** verbatim when configured, `null` when absent (plain round-robin) */
  weight: number | null;
  /** verbatim priority tier when configured, `null` when absent */
  priority: number | null;
  /** verbatim error-cooldown seconds when configured, `null` when absent */
  errorCooldownSeconds: number | null;
}

/** The redacted `balance` block of a model entry. */
export interface RedactedModelBalanceConfig {
  /** mirrors the config's `balance.strategy` */
  strategy: BalanceStrategy;
}

/** The redacted `limits` block of a model entry — the values are not secret. */
export interface RedactedModelLimitsConfig {
  /** verbatim token limit when configured, `null` when absent */
  context: number | null;
  /** verbatim token limit when configured, `null` when absent */
  output: number | null;
}

/** The redacted `retry` block of a model entry — the values are not secret. */
export interface RedactedModelRetryConfig {
  /** verbatim repeat-routing-pass count after the first */
  retries: number;
  /** verbatim pause in milliseconds before each repeat pass; `null` when absent */
  intervalMs: number | null;
}

/** One model entry of the redacted view — alias, routes, strategy, limits and retry are not secret. */
export interface RedactedModelConfig {
  /** verbatim client-facing alias */
  alias: string;
  /** config order preserved — the view mirrors the entry's `routes` array */
  routes: RedactedModelRouteConfig[];
  /** mirrors the config's `balance` block */
  balance: RedactedModelBalanceConfig;
  /** mirrors the config's optional `limits` block; `null` when the entry carries none */
  limits: RedactedModelLimitsConfig | null;
  /** mirrors the config's optional `retry` block; `null` when the entry carries none */
  retry: RedactedModelRetryConfig | null;
}

/** The sanitized effective configuration — the credential-free whole-config view. */
export interface RedactedGatewayConfig {
  /** mirrors the config's `server` block with `listen` defaulted */
  server: RedactedServerConfig;
  /** the effective log level after startup normalization */
  logLevel: LogLevel;
  /** the resolved `affinity` block — both values always set */
  affinity: RedactedAffinityConfig;
  /** `null` when the config carries no `auth` block */
  auth: RedactedAuthConfig | null;
  /** `null` when the config carries no `clients` block */
  clients: RedactedClientConfig[] | null;
  /** `null` when the config carries no `models` block */
  models: RedactedModelConfig[] | null;
  /** config order preserved — the view mirrors the `upstreams` array */
  upstreams: RedactedUpstreamConfig[];
}

/**
 * Build the redacted view of a validated (normalized) config against the
 * injected upstream module bundle (ADR-018): each upstream entry's fields
 * are served through its type's descriptor — `masked` fields become the
 * fixed mask, `verbatim` fields are copied with absent values as `null`.
 * Deterministic: the same config always yields the same view. The input is
 * never mutated and no view object is shared with it — the real credential
 * values live on in the config domain only.
 */
export function redactedConfigView(
  config: NormalizedGatewayConfig,
  modules: readonly GatewayUpstreamModule[],
): RedactedGatewayConfig {
  const moduleByType = upstreamModuleIndex(modules);
  const tls = config.server.tls;
  const auth = config.auth;
  const clients = config.clients;
  const models = config.models;
  return {
    server: {
      listen: config.server.listen,
      maxRequestBodyBytes: config.server.maxRequestBodyBytes,
      tls:
        tls === undefined
          ? null
          : {
              enabled: tls.enabled,
              cert: tls.cert ?? null,
              key: tls.key ?? null,
            },
    },
    logLevel: config.logLevel,
    affinity: {
      sessionIdleSeconds: config.affinity.sessionIdleSeconds,
      continuationWindowMessages: config.affinity.continuationWindowMessages,
    },
    auth:
      auth === undefined
        ? null
        : {
            enabled: auth.enabled,
            user: auth.user ?? null,
            passwordHash: auth.passwordHash !== undefined ? CONFIGURED_MASK : null,
          },
    clients:
      clients === undefined
        ? null
        : clients.map((entry) => ({
            name: entry.name,
            apiKey: CONFIGURED_MASK,
            models: [...entry.models],
          })),
    models:
      models === undefined
        ? null
        : models.map((entry) => ({
            alias: entry.alias,
            routes: entry.routes.map((route) => ({
              upstream: route.upstream,
              model: route.model,
              weight: route.weight ?? null,
              priority: route.priority ?? null,
              errorCooldownSeconds: route.errorCooldownSeconds ?? null,
            })),
            balance: { strategy: entry.balance.strategy },
            limits:
              entry.limits === undefined
                ? null
                : {
                    context: entry.limits.context ?? null,
                    output: entry.limits.output ?? null,
                  },
            retry:
              entry.retry === undefined
                ? null
                : {
                    retries: entry.retry.retries,
                    intervalMs: entry.retry.intervalMs ?? null,
                  },
          })),
    upstreams: config.upstreams.map((entry) => redactedUpstreamEntry(entry, moduleByType)),
  };
}

/**
 * The descriptor-driven redaction of one upstream entry (ADR-018): shell
 * verbatim, then each descriptor field by its masking class. A `masked`
 * field is the fixed mask; a `verbatim` field is the value, `null` when
 * absent. An unknown type (unreachable for a config the grammar validated —
 * every persisted type was checked against the bundle) serves the shell
 * only: nothing is guessed about fields the grammar never saw.
 */
function redactedUpstreamEntry(
  entry: UpstreamConfig,
  moduleByType: ReadonlyMap<string, GatewayUpstreamModule>,
): RedactedUpstreamConfig {
  const view: Record<string, unknown> = { type: entry.type, id: entry.id };
  const module = moduleByType.get(entry.type);
  if (module === undefined) {
    return view as RedactedUpstreamConfig;
  }
  for (const field of module.descriptor.fields) {
    const value = entry[field.key];
    view[field.key] =
      field.masking === "masked"
        ? CONFIGURED_MASK
        : value === undefined || value === null
          ? null
          : value;
  }
  return view as RedactedUpstreamConfig;
}
