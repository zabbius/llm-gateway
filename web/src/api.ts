/**
 * Typed access to the gateway's management surface (ADR-012 — the
 * mutation-capable boundary, specs/contracts/gateway-management.md) — the
 * only gateway calls the SPA makes: the slim session-gated mount probe
 * (`GET /api/status`, ADR-012 D3), the three CRUD collections (upstreams,
 * model aliases, clients), the operator-triggered live model listing
 * (`GET /api/upstreams/:id/models`, ADR-009 as amended by ADR-009 —
 * `?discover=1` folds the metadata-slice swap into the listing), the
 * operator-triggered TLS fingerprint probe (`POST /api/tls-fingerprint`,
 * ADR-016), plus the auth actions (`POST /api/login`, `POST /api/logout`,
 * ADR-007).
 *
 * Response shapes mirror the wire contract; the session cookie is HttpOnly
 * and carried by same-origin fetches automatically; error responses use the
 * single OpenAI error envelope the gateway serves on every gateway-generated
 * failure — a `401` (session missing or expired) surfaces as ApiFetchError
 * with `status === 401`, a referential-integrity refusal as `status === 409`
 * (`resource_in_use`, D6).
 */

/** The fixed credential mask the redacted views serve — display fact only,
 * never an acceptable credential on a write (ADR-012 D7 rejects it). */
export const CONFIGURED_MASK = "[Configured]";

/* ------------------------------------------------------------------ *
 * `GET /api/status` — the session-gated mount probe (ADR-012 D3).
 * ------------------------------------------------------------------ */

/**
 * The slim `GET /api/status` body: the gateway's overall health verdict
 * plus whether this request carries a valid session. The SPA's mount probe
 * reads `authenticated` (Log out applies only to a live session); a `401`
 * swaps the shell to the login card.
 */
export interface GatewayStatus {
  /** The gateway's health verdict as the boundary reports it. */
  readonly status: string;
  /** This request carries a valid session (true only behind a login). */
  readonly authenticated: boolean;
}

/* ------------------------------------------------------------------ *
 * Upstreams collection — GET/POST /api/upstreams,
 * GET/PUT/DELETE /api/upstreams/:id.
 * ------------------------------------------------------------------ */

/**
 * One configured upstream as every management read serves it — the config
 * store's redacted view: credentials and the TLS pin are the fixed mask
 * literal (or JSON null when the pin is absent), never the values. The
 * `proxy` is served verbatim (null = a direct connection) — it is not key
 * material, the grammar forbids userinfo in a proxy URL (ADR-014). The
 * probe fields ride the rows on the boundary's inventory read (ADR-012 D3's
 * re-homed probe outcome); the SPA renders them when present.
 *
 * The type is a discriminated union over the config entry's `type`
 * (ADR-017): one per-type view per implementation, each mirroring that
 * type's descriptor grammar — a new upstream type widens the union.
 */
export type ManagedUpstream = OpenAICompatibleUpstreamView | OpenCodeFreeUpstreamView;

/** The redacted read of one `openai-compatible` upstream (ADR-017). */
export interface OpenAICompatibleUpstreamView {
  /** Implementation discriminator, mirrors the config entry's `type`. */
  readonly type: "openai-compatible";
  readonly id: string;
  /** Verbatim, not secret: every client request already carries it. */
  readonly baseUrl: string;
  /** Always the fixed mask literal — presence visible, value never. */
  readonly apiKey: string;
  /** Verbatim, not secret — a pin is publicly derivable from the
   * upstream's own certificate (ADR-016); null when absent. */
  readonly tlsFingerprint: string | null;
  /** The outbound proxy URL verbatim — `http://host:port` or
   * `socks5://host:port`; null when the upstream connects directly
   * (ADR-014). Not masked: the grammar admits no credentials in it. */
  readonly proxy: string | null;
  /** The upstream's probe outcome ("ok" | "failed") when the row carries it. */
  readonly probe?: "ok" | "failed";
  /** Why the probe failed; present only when `probe` is "failed". */
  readonly reason?: string;
}

/**
 * The redacted read of one `opencode-free` upstream (ADR-017): the
 * submodule-mounted type's grammar — the engine shell plus the type's one
 * per-type field, the optional outbound `proxy` (ADR-014) — plus the
 * probe-outcome rider.
 */
export interface OpenCodeFreeUpstreamView {
  /** Implementation discriminator, mirrors the config entry's `type`. */
  readonly type: "opencode-free";
  readonly id: string;
  /** The outbound proxy URL verbatim — `http://host:port` or
   * `socks5://host:port`; null when the upstream connects directly
   * (ADR-014). Not masked: the grammar admits no credentials in it. */
  readonly proxy: string | null;
  /** The upstream's probe outcome ("ok" | "failed") when the row carries it. */
  readonly probe?: "ok" | "failed";
  /** Why the probe failed; present only when `probe` is "failed". */
  readonly reason?: string;
}

/** The `GET /api/upstreams` body — config order; the credential masked, the pin/proxy verbatim. */
export interface UpstreamList {
  readonly upstreams: readonly ManagedUpstream[];
}

/** One upstream's probe outcome as the create/update answer reports it (D8):
 * `reason` exists only when `ok` is false — a log-safe failure fact. */
export interface UpstreamProbeReport {
  readonly ok: boolean;
  readonly reason?: string;
}

/** The create/update answer: the entry as it now reads (the credential
 * masked, the pin/proxy verbatim — ADR-016), plus the blocking probe's
 * outcome — data, not a gate (D8). */
export interface UpstreamWriteResponse {
  readonly upstream: ManagedUpstream;
  readonly probe: UpstreamProbeReport;
}

/**
 * The create/update request body — the config entry's grammar, one write
 * policy for its three credential-class keys. An absent key keeps the
 * stored value on update (`apiKey` is required on create, D7). The two
 * optional keys — `tlsFingerprint` and `proxy` (ADR-014) — take `null` or
 * `""` as the same clear signal (no pin / a direct connection); a `proxy`
 * value is an `http://` or `socks5://` URL with an explicit port and no
 * userinfo. `apiKey` is the exception: a required credential can never be
 * cleared, so its only wire forms are a real value or an absent field — an
 * explicit `null` or `""` on update is refused (`cannot be cleared`), hence
 * no `| null` here. Over all three keys a whitespace-only value is the
 * `400` whitespace-only problem and the `[Configured]` mask is rejected
 * (D7), so the SPA trims before it decides: `apiKey` and `proxy` ride the
 * body only when filled, while `tlsFingerprint` — the view serves the pin
 * honestly (ADR-016) — is always sent trimmed, an emptied field being the
 * explicit `""` clear. A JSON `null` on any other key is the key
 * not set — it reads exactly as if omitted (a `null` required key is
 * reported missing).
 *
 * The type is a discriminated union over the config entry's `type`
 * (ADR-017): one per-type write body per implementation, each mirroring
 * that type's descriptor grammar — a new upstream type widens the union.
 */
export type UpstreamWriteRequest = OpenAICompatibleUpstreamWriteRequest | OpenCodeFreeUpstreamWriteRequest;

/**
 * The create/update body of one `opencode-free` upstream (ADR-017): the
 * engine shell — `type`, `id` required — plus the type's one per-type key,
 * the optional `proxy` (ADR-014), with the pin-like wire grammar: absent
 * keeps the stored value on update, `null` or `""` clears it to a direct
 * connection; any other key is rejected by the store's strict-key pass.
 */
export interface OpenCodeFreeUpstreamWriteRequest {
  readonly type: "opencode-free";
  readonly id: string;
  /** Absent keeps the stored proxy (a direct connection on create); `null`
   * or `""` clears it to a direct connection (ADR-014). */
  readonly proxy?: string | null;
}

/** The create/update body of one `openai-compatible` upstream (ADR-017). */
export interface OpenAICompatibleUpstreamWriteRequest {
  readonly type: "openai-compatible";
  readonly id: string;
  readonly baseUrl: string;
  /** The credential — a real value, or absent to keep the stored one on
   * update; never `null` or `""` (a required key cannot be cleared). */
  readonly apiKey?: string;
  /** Absent keeps the stored pin (none on create); `null` or `""` clears it. */
  readonly tlsFingerprint?: string | null;
  /** Absent keeps the stored proxy (a direct connection on create); `null`
   * or `""` clears it to a direct connection (ADR-014). */
  readonly proxy?: string | null;
}

/** The `DELETE /api/upstreams/:id` answer. */
export interface UpstreamDeleteResponse {
  readonly deleted: string;
}

/* ------------------------------------------------------------------ *
 * Model aliases collection — GET/POST /api/models,
 * GET/PUT/DELETE /api/models/:alias (the ADR-008 `models` collection).
 * ------------------------------------------------------------------ */

/** The strict-AND capability flags of one alias's routes. */
export interface AliasCapabilities {
  /** Image/PDF input is declared on every route. */
  readonly attachment: boolean;
  /** Reasoning output is declared on every route. */
  readonly reasoning: boolean;
  /** The temperature parameter is declared supported/unsupported on every route. */
  readonly temperature: boolean;
  /** Tool calling is declared on every route. */
  readonly toolCall: boolean;
}

/**
 * The alias-metadata aggregate on a management read (`meta`, D4): token
 * budgets are the aggregated minima over the alias's routes and capability
 * flags the strict-AND declaration — JSON `null` where unknown.
 */
export interface AliasMeta {
  readonly contextWindow: number | null;
  readonly outputLimit: number | null;
  readonly capabilities: AliasCapabilities | null;
}

/** One configured route of an alias — `null` for the optional keys the entry does not carry. */
export interface ModelRoute {
  readonly upstream: string;
  readonly model: string;
  readonly weight: number | null;
  readonly priority: number | null;
  readonly errorCooldownSeconds: number | null;
}

/** The manual token budgets of an alias entry — null when absent. */
export interface AliasLimits {
  readonly context: number | null;
  readonly output: number | null;
}

/** The routing-retry policy of an alias entry (ADR-020) — null when absent;
 * a present block always carries `retries` (the read mirror, like limits). */
export interface AliasRetry {
  readonly retries: number;
  readonly intervalMs: number | null;
}

/** One managed alias entry as every list/detail/create/update answer serves it. */
export interface ManagedModelAlias {
  readonly alias: string;
  readonly routes: readonly ModelRoute[];
  readonly balance: { readonly strategy: "round-robin" | "weighted-round-robin" | "priority" };
  readonly limits: AliasLimits | null;
  readonly retry: AliasRetry | null;
  readonly meta: AliasMeta;
}

/** The `GET /api/models` body — config order. */
export interface ModelAliasList {
  readonly models: readonly ManagedModelAlias[];
}

/**
 * One route of a write request — `weight` only with the weighted strategy,
 * `priority` only with the priority strategy, `errorCooldownSeconds` under
 * every strategy; `null` is an unset route key.
 */
export interface ModelRouteInput {
  readonly upstream: string;
  readonly model: string;
  readonly weight?: number | null;
  readonly priority?: number | null;
  readonly errorCooldownSeconds?: number | null;
}

/**
 * The create/update request body — the config entry's grammar: at least one
 * route, every `upstream` naming a configured upstream id, strategy/weight
 * and strategy/priority consistency, limits positive integers (at least one
 * of context/output), retry `retries` 1..10 with an optional `intervalMs`
 * 0..60000 (a block without `retries` never validates).
 * `alias` is required on create; on update the path parameter owns it. A JSON
 * `null` is the key not set: a `null` `alias` is inherited like an omitted
 * one, and a `null` limit/`limits`/`retry` block leaves the entry without it
 * (an update replaces limits and retry wholesale — absent block = removed).
 */
export interface ModelAliasWriteRequest {
  readonly alias?: string | null;
  readonly routes: readonly ModelRouteInput[];
  readonly balance: { readonly strategy: "round-robin" | "weighted-round-robin" | "priority" };
  readonly limits?: { readonly context?: number | null; readonly output?: number | null } | null;
  readonly retry?: { readonly retries: number; readonly intervalMs?: number | null } | null;
}

/** The `DELETE /api/models/:alias` answer. */
export interface ModelAliasDeleteResponse {
  readonly deleted: string;
}

/* ------------------------------------------------------------------ *
 * Clients collection — GET/POST /api/clients,
 * GET/PUT/DELETE /api/clients/:name (the ADR-007 `clients` collection).
 * ------------------------------------------------------------------ */

/** One configured client as every management read serves it — the key is
 * the fixed mask literal, never the value. */
export interface ManagedClient {
  readonly name: string;
  readonly apiKey: string;
  /** The alias ACL — every entry names a configured alias. */
  readonly models: readonly string[];
}

/** The `GET /api/clients` body — config order, entries masked. */
export interface ClientList {
  readonly clients: readonly ManagedClient[];
}

/**
 * The create/update request body — `apiKey` required on create, absent on
 * update keeps the stored credential (D7); the name itself is immutable.
 * A required credential can never be cleared, so `apiKey` has exactly two
 * wire forms — a real value or an absent field: an explicit `null` or `""`
 * on update is refused (`cannot be cleared`), a whitespace-only value is the
 * `400` whitespace-only problem, and the `[Configured]` mask is rejected
 * (D7) — hence no `| null` here, and the SPA omits an empty (trimmed) field
 * rather than sending what was typed. A JSON `null` on any other key is the
 * key not set; a `null` required key is reported missing.
 */
export interface ClientWriteRequest {
  readonly name: string;
  /** The credential — a real value, or absent to keep the stored one on
   * update; never `null` or `""` (a required key cannot be cleared). */
  readonly apiKey?: string;
  readonly models: readonly string[];
}

/** The create/update answer — the current masked entry. */
export interface ClientWriteResponse {
  readonly client: ManagedClient;
}

/** The `DELETE /api/clients/:name` answer. */
export interface ClientDeleteResponse {
  readonly deleted: string;
}

/* ------------------------------------------------------------------ *
 * `GET /api/upstreams/:id/models` — the operator-triggered live listing
 * (ADR-009), preserved verbatim.
 * ------------------------------------------------------------------ */

/** One provider-native model entry of a live listing (unprefixed ids). */
export interface UpstreamModel {
  readonly id: string;
  readonly object: "model";
  readonly created: number;
  readonly owned_by: string;
  readonly [field: string]: unknown;
}

/**
 * The `GET /api/upstreams/:id/models` body (ADR-009) — one live upstream
 * listing: the named upstream's current provider-native catalog plus the
 * ISO-8601 instant the gateway completed the fetch.
 */
export interface UpstreamModels {
  /** The exact configured upstream id the listing was fetched for. */
  readonly upstream: string;
  /** Provider-native unprefixed entries. */
  readonly models: readonly UpstreamModel[];
  /** ISO-8601 instant the gateway completed the fetch. */
  readonly fetchedAt: string;
}

/* ------------------------------------------------------------------ *
 * `POST /api/tls-fingerprint` — the operator-triggered TLS fingerprint
 * probe (ADR-016): a bare TLS handshake against the body's https URL —
 * no HTTP request, no credentials — answered with the served leaf
 * certificate's SPKI pin, the exact string the upstream editor's
 * `tlsFingerprint` field takes (ADR-004).
 * ------------------------------------------------------------------ */

/** The probe request body — one https URL; the probe is direct-connection only. */
export interface TlsFingerprintProbeRequest {
  readonly url: string;
}

/**
 * The `POST /api/tls-fingerprint` body (ADR-016). `pin` is
 * `base64(SHA-256(SPKI DER))` of the served leaf certificate — a publicly
 * derivable fact, served verbatim (the `[Configured]` masking rule governs
 * stored credentials, not this answer). A `400` (the wire grammar: the url
 * missing / not a string / not an absolute https URL, an unknown body key)
 * or a `502` (handshake failure, refused connection, probe budget expiry —
 * the message names the URL and a log-safe reason) throws ApiFetchError.
 */
export interface TlsFingerprintProbe {
  /** The probed URL, echoed as received. */
  readonly url: string;
  /** The served leaf certificate's SPKI pin. */
  readonly pin: string;
  /** ISO-8601 instant the gateway completed the handshake. */
  readonly fetchedAt: string;
}

/* ------------------------------------------------------------------ *
 * Errors — the one envelope (src/httpapi/errors.ts) every
 * gateway-generated failure uses.
 * ------------------------------------------------------------------ */

/** The OpenAI error envelope — every gateway failure's shape. */
export interface ApiErrorEnvelope {
  readonly error: {
    readonly message: string;
    readonly type: string;
    readonly param?: string;
    readonly code?: string;
  };
}

/** A failed management-API call: HTTP status plus the best available message. */
export class ApiFetchError extends Error {
  /** 0 when the request itself failed (network, abort) — no response arrived. */
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiFetchError";
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (cause) {
    throw new ApiFetchError(0, cause instanceof Error ? cause.message : String(cause));
  }
  if (!response.ok) {
    throw new ApiFetchError(response.status, await failureMessage(response));
  }
  return (await response.json()) as T;
}

/** The envelope's message when the body is one, else a plain status fact. */
async function failureMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as Partial<ApiErrorEnvelope>;
    const message = body.error?.message;
    if (typeof message === "string" && message !== "") return message;
  } catch {
    // Not an envelope (or not JSON) — fall through to the generic message.
  }
  return `request failed with status ${response.status}`;
}

/** Send a JSON body with the given method; same failure handling as `request`. */
async function send<T>(method: string, path: string, body: unknown): Promise<T> {
  return request<T>(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/* ------------------------------------------------------------------ *
 * Helpers — one per management route, grouped by collection.
 * ------------------------------------------------------------------ */

/** The slim session-gated mount probe (`GET /api/status`, ADR-012 D3). */
export function fetchStatus(): Promise<GatewayStatus> {
  return request<GatewayStatus>("/api/status");
}

/** Every configured upstream, masked (`GET /api/upstreams`). */
export function fetchUpstreams(): Promise<UpstreamList> {
  return request<UpstreamList>("/api/upstreams");
}

/** One configured upstream, masked (`GET /api/upstreams/:id`). */
export function fetchUpstream(id: string): Promise<ManagedUpstream> {
  return request<ManagedUpstream>(`/api/upstreams/${encodeURIComponent(id)}`);
}

/**
 * Create an upstream (`POST /api/upstreams`): the store validates and
 * persists, then the gateway probes synchronously within its budget — a
 * failed probe is data in the answer, never a cancellation (D8). A `400`
 * (bad grammar, duplicate id, the mask literal as a credential) throws
 * ApiFetchError with the value-free problem lines.
 */
export function createUpstream(body: UpstreamWriteRequest): Promise<UpstreamWriteResponse> {
  return send<UpstreamWriteResponse>("POST", "/api/upstreams", body);
}

/**
 * Update an upstream (`PUT /api/upstreams/:id`) — same hot-apply sequence;
 * the id is immutable, an absent `apiKey` keeps the stored credential (D7).
 * An unknown id answers the `404` envelope before any validation.
 */
export function updateUpstream(id: string, body: UpstreamWriteRequest): Promise<UpstreamWriteResponse> {
  return send<UpstreamWriteResponse>("PUT", `/api/upstreams/${encodeURIComponent(id)}`, body);
}

/**
 * Delete an upstream (`DELETE /api/upstreams/:id`). A `409`
 * (`resource_in_use`) names the model routes still referencing it —
 * referential integrity is the operator's to resolve (D6); the last
 * upstream is the store's `400` refusal.
 */
export function deleteUpstream(id: string): Promise<UpstreamDeleteResponse> {
  return send<UpstreamDeleteResponse>("DELETE", `/api/upstreams/${encodeURIComponent(id)}`, {});
}

/**
 * Fetch an upstream's live model list (`GET /api/upstreams/:id/models`,
 * ADR-009 as amended by ADR-009) — one of the boundary's operator-triggered
 * request-time upstream contacts, triggered only by this explicit call.
 * With `discover: true` the fetched catalog swaps the upstream's metadata
 * slice wholesale before the answer (retain-last-good on failure — the
 * merged former discover mount). A `404` (unknown id) or `502` (upstream
 * failure, probe budget expiry) throws ApiFetchError with the envelope's
 * message; a `401` follows the shared login-card flow.
 */
export function fetchUpstreamModels(
  id: string,
  opts?: { readonly discover?: boolean },
): Promise<UpstreamModels> {
  const suffix = opts?.discover === true ? "?discover=1" : "";
  return request<UpstreamModels>(`/api/upstreams/${encodeURIComponent(id)}/models${suffix}`);
}

/**
 * Probe an https endpoint's TLS fingerprint (`POST /api/tls-fingerprint`,
 * ADR-016): the gateway performs a bare TLS handshake against `url` — the
 * form's current `baseUrl`, saved or not — and answers the SPKI pin the
 * upstream editor's Get button fills the `tlsFingerprint` field with.
 * The probe is direct-connection only and touches nothing: no HTTP request,
 * no credential, no mutation.
 */
export function probeTlsFingerprint(body: TlsFingerprintProbeRequest): Promise<TlsFingerprintProbe> {
  return send<TlsFingerprintProbe>("POST", "/api/tls-fingerprint", body);
}

/** Every configured alias entry with its metadata aggregate (`GET /api/models`). */
export function fetchModels(): Promise<ModelAliasList> {
  return request<ModelAliasList>("/api/models");
}

/**
 * Create an alias entry (`POST /api/models`); the answer is the created
 * entry with its `meta`. A `400` carries the store's value-free problem
 * lines (alias grammar, unknown route upstream, strategy/weight rules…).
 */
export function createModel(body: ModelAliasWriteRequest): Promise<ManagedModelAlias> {
  return send<ManagedModelAlias>("POST", "/api/models", body);
}

/**
 * Update an alias entry (`PUT /api/models/:alias`) — routes, balance and
 * limits are replaced wholesale, the alias itself is immutable. An unknown
 * alias answers the `404` envelope before any validation.
 */
export function updateModel(alias: string, body: ModelAliasWriteRequest): Promise<ManagedModelAlias> {
  return send<ManagedModelAlias>("PUT", `/api/models/${encodeURIComponent(alias)}`, body);
}

/**
 * Delete an alias entry (`DELETE /api/models/:alias`). A `409`
 * (`resource_in_use`) names the clients whose ACL still lists the alias
 * (D6); the block's last entry is the store's `400` refusal.
 */
export function deleteModel(alias: string): Promise<ModelAliasDeleteResponse> {
  return send<ModelAliasDeleteResponse>("DELETE", `/api/models/${encodeURIComponent(alias)}`, {});
}

/** Every configured client, masked (`GET /api/clients`). */
export function fetchClients(): Promise<ClientList> {
  return request<ClientList>("/api/clients");
}

/**
 * Create a client (`POST /api/clients`); the answer is the masked entry.
 * `apiKey` is required here — an update may omit it (D7). A `400` carries
 * the store's value-free problem lines (grammar, unknown ACL aliases).
 */
export function createClient(body: ClientWriteRequest): Promise<ClientWriteResponse> {
  return send<ClientWriteResponse>("POST", "/api/clients", body);
}

/**
 * Update a client (`PUT /api/clients/:name`) — an absent `apiKey` keeps the
 * stored credential (D7); the name is immutable. An unknown name answers
 * the `404` envelope before any validation.
 */
export function updateClient(name: string, body: ClientWriteRequest): Promise<ClientWriteResponse> {
  return send<ClientWriteResponse>("PUT", `/api/clients/${encodeURIComponent(name)}`, body);
}

/**
 * Delete a client (`DELETE /api/clients/:name`) — the very next `/llm/v1`
 * request with its key answers `401`; no `resource_in_use` class exists
 * (nothing in the configuration references a client); the last entry is
 * the store's `400` refusal.
 */
export function deleteClient(name: string): Promise<ClientDeleteResponse> {
  return send<ClientDeleteResponse>("DELETE", `/api/clients/${encodeURIComponent(name)}`, {});
}

/**
 * Exchange credentials for a session cookie (`POST /api/login`). The cookie
 * is HttpOnly — the SPA never sees the session token; same-origin fetches
 * carry it automatically from here on. A `401` (wrong credentials) or `400`
 * (malformed request) throws ApiFetchError with the envelope's message.
 */
export function login(user: string, password: string): Promise<{ authenticated: boolean }> {
  return send<{ authenticated: boolean }>("POST", "/api/login", { user, password });
}

/** Revoke the session and expire the cookie (`POST /api/logout`); always 200. */
export function logout(): Promise<{ authenticated: boolean }> {
  return send<{ authenticated: boolean }>("POST", "/api/logout", {});
}
