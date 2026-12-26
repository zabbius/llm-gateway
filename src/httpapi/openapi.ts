/**
 * The wire-contract description module — the OpenAPI document's single
 * source: zod schemas for every gateway-served JSON shape, the
 * `describeRoute` operation configs for all thirty-four routes, and the
 * document options. Descriptive only (no `validator()` middleware) and
 * build-time only — the gateway never imports it, so hono-openapi and zod
 * stay devDependencies (specs/domains/api-docs.md). Every schema mirrors
 * its contract, never a guess: specs/contracts/client-gateway.md (the LLM
 * surface) and specs/contracts/gateway-management.md (the management
 * surface). Layering (specs/architecture/layers.md): imports only within
 * the httpapi layer; the small enum vocabularies are restated as literals
 * exactly the way the probe budget is restated in the handlers — the
 * contracts' breaking-change checklists make their change a documented,
 * deliberate act.
 */
import { z } from "zod";
import { resolver } from "hono-openapi";
import type {
  DescribeRouteOptions,
  GenerateSpecOptions,
  ResponsesWithResolver,
} from "hono-openapi";
import { SESSION_COOKIE } from "./auth.ts";

/**
 * One gateway-generated failure response — the OpenAI error envelope every
 * gateway answer shares (`errors.ts` is the single mapper; the status ↔
 * type ↔ code table lives in specs/contracts/client-gateway.md, Error
 * Propagation). Upstream-shaped failures are never produced by the gateway
 * and are described on the relayed routes' 2xx prose instead.
 */
function errorEnvelope(description: string): NonNullable<ResponsesWithResolver[string]> {
  return {
    description,
    content: { "application/json": { schema: resolver(ErrorEnvelopeSchema) } },
  };
}

/* ------------------------------------------------------------------ *
 * Error envelope — specs/contracts/client-gateway.md, Error Propagation
 * (the shape errors.ts constructs; `param`/`code` appear only where the
 * contract's table lists them).
 * ------------------------------------------------------------------ */

/** The single error shape for every gateway-generated failure. */
export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    message: z.string(),
    type: z.string(),
    param: z.string().optional(),
    code: z.string().optional(),
  }),
});

/* ------------------------------------------------------------------ *
 * `GET /llm/v1/models` — the gateway's alias catalog (ADR-008) with the
 * alias metadata projection (specs/domains/routing.md "Alias metadata";
 * specs/contracts/client-gateway.md, Model id scheme).
 * ------------------------------------------------------------------ */

/** The aggregated token budget on a catalog entry (the c0wrk wire contract). */
export const ModelEntryLimitSchema = z.object({
  context: z.number(),
  /** 0 when the output limit is not declared — "0 == undeclared" on the wire. */
  output: z.number(),
});

/** The capability declaration — present only on the full four-flag declaration. */
export const ModelEntryCapabilitiesSchema = z.object({
  tools: z.object({ supported: z.boolean() }),
  reasoning: z.object({ supported: z.boolean() }),
  temperature: z.boolean(),
});

/** The declared input modalities — present exactly when `capabilities` is. */
export const ModelEntryModalitiesSchema = z.object({
  input: z.array(z.string()),
});

/**
 * One entry of the alias catalog: `id` is a configured alias, `created` the
 * process start epoch, `owned_by` always "llm-gateway". The optional
 * metadata projection appears only where the aggregate knows the dimension —
 * absent means unknown, never a fabricated `0` or `false`.
 */
export const AliasModelEntrySchema = z.object({
  id: z.string(),
  object: z.literal("model"),
  created: z.number(),
  owned_by: z.literal("llm-gateway"),
  limit: ModelEntryLimitSchema.optional(),
  capabilities: ModelEntryCapabilitiesSchema.optional(),
  modalities: ModelEntryModalitiesSchema.optional(),
});

/** The OpenAI list envelope the catalog is answered with. */
export const ModelListSchema = z.object({
  object: z.literal("list"),
  data: z.array(AliasModelEntrySchema),
});

/* ------------------------------------------------------------------ *
 * Completion requests — `POST /llm/v1/chat/completions`,
 * `POST /llm/v1/completions`. The gateway reads and rewrites only
 * `model`; everything else forwards upstream verbatim
 * (specs/contracts/client-gateway.md, Data Flow).
 * ------------------------------------------------------------------ */

/** The chat-completions request body as the gateway surface sees it. */
export const ChatCompletionsRequestSchema = z.looseObject({
  model: z.string().min(1),
  stream: z.boolean().optional(),
  user: z.string().optional(),
});

/** The (legacy) completions request body — same surface rules as chat. */
export const CompletionsRequestSchema = z.looseObject({
  model: z.string().min(1),
  stream: z.boolean().optional(),
  user: z.string().optional(),
});

/**
 * One provider-native model entry as an upstream reports it — ids
 * UNPREFIXED, provider-native extra fields ride along (upstream-contract;
 * unlike the alias catalog above, `owned_by` passes through untouched).
 */
export const ProviderModelEntrySchema = z.looseObject({
  id: z.string(),
  object: z.literal("model"),
  created: z.number(),
  owned_by: z.string(),
});

/**
 * The whole `GET /api/status` answer — the always-200 health probe: the
 * fixed `"ok"` literal plus the session bit the SPA's mount probe reads
 * (specs/contracts/gateway-management.md). The former inventory sections
 * (`upstreams[]` / `routes[]` / `meta[]`) are retired: probe outcomes and
 * the route inventory stay in the startup log lines (the probe warnings,
 * the crosscheck warnings), never HTTP body material.
 */
export const StatusResponseSchema = z.object({
  status: z.literal("ok"),
  authenticated: z.boolean(),
});

/* ------------------------------------------------------------------ *
 * The redacted configuration-view entry shapes (specs/contracts/
 * gateway-management.md, masking rule; src/config/redact.ts
 * `CONFIGURED_MASK` is the runtime source) — the base of the ADR-012
 * managed-entry schemas below.
 * ------------------------------------------------------------------ */

/** The fixed credential mask — deliberately distinct from the log censor's "[Redacted]". */
export const CONFIGURED_MASK = "[Configured]";

/** One redacted route — upstream id, provider-native model, and the optional
 * route keys verbatim, `null` when absent: `weight`, and — ADR-019 —
 * `priority` and `errorCooldownSeconds`. */
export const RedactedModelRouteSchema = z.object({
  upstream: z.string(),
  model: z.string(),
  weight: z.number().nullable(),
  priority: z.number().nullable(),
  errorCooldownSeconds: z.number().nullable(),
});

/** One redacted `models[]` entry (ADR-008) — alias, routes, strategy, limits, retry. */
export const RedactedModelSchema = z.object({
  alias: z.string(),
  routes: z.array(RedactedModelRouteSchema),
  balance: z.object({ strategy: z.enum(["round-robin", "weighted-round-robin", "priority"]) }),
  limits: z
    .object({ context: z.number().nullable(), output: z.number().nullable() })
    .nullable(),
  retry: z
    .object({ retries: z.number(), intervalMs: z.number().nullable() })
    .nullable(),
});

/* ------------------------------------------------------------------ *
 * `GET /api/upstreams/:id/models` — the operator-triggered live listing
 * (ADR-009 as amended by ADR-009 — `?discover=1` folds the metadata-slice
 * swap into the listing): `{ upstream, models, fetchedAt }`,
 * provider-native entries verbatim, extras riding along.
 * ------------------------------------------------------------------ */

/** The live listing answer — `fetchedAt` is the ISO-8601 completion instant. */
export const UpstreamModelListSchema = z.object({
  upstream: z.string(),
  models: z.array(ProviderModelEntrySchema),
  fetchedAt: z.string(),
});

/* ------------------------------------------------------------------ *
 * `POST /api/tls-fingerprint` — the operator-triggered TLS fingerprint
 * probe (ADR-016): `{ url, pin, fetchedAt }` — the SPKI pin of the
 * certificate the body's https endpoint currently serves, the exact
 * string an upstream entry's `tlsFingerprint` field expects (ADR-004).
 * ------------------------------------------------------------------ */

/** The probe request body — one https URL, no other key. */
export const TlsFingerprintRequestSchema = z.object({
  url: z.string(),
});

/** The probe answer — the pin is a public fact, served verbatim (no mask). */
export const TlsFingerprintResponseSchema = z.object({
  /** The probed URL, echoed as received. */
  url: z.string(),
  /** `base64(SHA-256(SPKI DER))` of the served leaf certificate. */
  pin: z.string(),
  /** ISO-8601 instant the gateway completed the handshake. */
  fetchedAt: z.string(),
});

/* ------------------------------------------------------------------ *
 * Upstream management CRUD — `GET`/`POST /api/upstreams`,
 * `GET`/`PUT`/`DELETE /api/upstreams/:id` (ADR-012): entries through the
 * redacted view, the probe outcome as data (D8), the `409
 * resource_in_use` delete refusal (D6) — specs/contracts/
 * gateway-management.md.
 * ------------------------------------------------------------------ */

/**
 * The upstream entry as every management read serves it (D7): a
 * `type`-discriminated union — one variant per upstream type, the variant's
 * fields the restatement of that type's grammar (the descriptor living in
 * the type's own folder; `openapi.test.ts` holds the union to the
 * descriptor, the same structural hold the contracts demand for the
 * vocabulary restatements). The credential is the fixed mask literal — the
 * one value the view never carries back; `proxy` and `tlsFingerprint` are
 * served verbatim (`null` when absent) — neither is key material (a proxy
 * URL forbids userinfo, ADR-014; a pin is publicly derivable from the
 * upstream's own certificate, ADR-016).
 */
const ManagedOpenAICompatibleUpstreamSchema = z.object({
  type: z.literal("openai-compatible"),
  id: z.string(),
  baseUrl: z.string(),
  apiKey: z.literal(CONFIGURED_MASK),
  tlsFingerprint: z.string().nullable(),
  proxy: z.string().nullable(),
});

/**
 * The `opencode-free` variant (ADR-017): the submodule-mounted type's
 * grammar restated — the engine shell (`type`, `id`) plus the type's one
 * per-type field: the optional outbound `proxy` (ADR-014), served verbatim,
 * `null` when absent (the grammar admits no userinfo — not a credential).
 */
const ManagedOpenCodeFreeUpstreamSchema = z.object({
  type: z.literal("opencode-free"),
  id: z.string(),
  proxy: z.string().nullable(),
});

export const ManagedUpstreamSchema = z.discriminatedUnion("type", [
  ManagedOpenAICompatibleUpstreamSchema,
  ManagedOpenCodeFreeUpstreamSchema,
]);

/** The `GET /api/upstreams` answer — config order; the credential masked, pin/proxy verbatim. */
export const UpstreamListSchema = z.object({
  upstreams: z.array(ManagedUpstreamSchema),
});

/**
 * The create/update request body — a `type`-discriminated union, one
 * variant per upstream type, each restating that type's grammar
 * (`openapi.test.ts` holds the union to the descriptor). The field
 * semantics are the management contract's write-body wire grammar
 * (specs/contracts/gateway-management.md, "Optional values in a write
 * body"); the schema restates them as the wire shape.
 */
const OpenAICompatibleUpstreamWriteSchema = z.object({
  type: z.literal("openai-compatible"),
  id: z.string(),
  baseUrl: z.string(),
  apiKey: z.string().optional(),
  tlsFingerprint: z.string().nullable().optional(),
  proxy: z.string().nullable().optional(),
});

/**
 * The `opencode-free` write variant (ADR-017): the engine shell — `type`,
 * `id` required — plus the type's one per-type key: the optional `proxy`
 * (ADR-014 — an `http:` or `socks5:` URL with an explicit port and no
 * userinfo), with the pin-like wire grammar: absent keeps the stored value
 * on update, `null` or the exact `""` clears it, whitespace-only is 400,
 * and every other unknown key is rejected by the store's strict-key pass.
 */
const OpenCodeFreeUpstreamWriteSchema = z.object({
  type: z.literal("opencode-free"),
  id: z.string(),
  proxy: z.string().nullable().optional(),
});

export const UpstreamWriteRequestSchema = z.discriminatedUnion("type", [
  OpenAICompatibleUpstreamWriteSchema,
  OpenCodeFreeUpstreamWriteSchema,
]);

/** The create/update answer — the current entry (credential masked, pin/proxy verbatim) plus the probe outcome. */
export const UpstreamWriteResponseSchema = z.object({
  upstream: ManagedUpstreamSchema,
  probe: z.object({
    ok: z.boolean(),
    reason: z.string().optional(),
  }),
});

/** The `DELETE /api/upstreams/:id` answer. */
export const UpstreamDeleteResponseSchema = z.object({
  deleted: z.string(),
});

/* ------------------------------------------------------------------ *
 * Model-alias management CRUD — `GET`/`POST /api/models`,
 * `GET`/`PUT`/`DELETE /api/models/:alias` (ADR-012 over the ADR-008
 * `models` collection): the redacted entry plus the `meta` aggregate
 * (JSON `null` where unknown); every mutation ends in a routing-table
 * rebuild, and delete refuses an ACL-referenced alias with the `409
 * resource_in_use` envelope (D6) — specs/contracts/gateway-management.md.
 * ------------------------------------------------------------------ */

/** The aggregated metadata on a managed alias entry — null where unknown. */
export const ModelAliasMetaSchema = z.object({
  contextWindow: z.number().nullable(),
  outputLimit: z.number().nullable(),
  capabilities: z
    .object({
      attachment: z.boolean(),
      reasoning: z.boolean(),
      temperature: z.boolean(),
      toolCall: z.boolean(),
    })
    .nullable(),
});

/** One managed alias entry: the redacted view's entry plus its `meta` aggregate. */
export const ManagedModelAliasSchema = RedactedModelSchema.extend({
  meta: ModelAliasMetaSchema,
});

/** The `GET /api/models` answer — config order. */
export const ModelAliasListSchema = z.object({
  models: z.array(ManagedModelAliasSchema),
});

/**
 * The create/update request body — the config entry's grammar
 * (src/config/store.ts owns validation; specs/domains/configuration.md
 * carries the entry rules): at least one route, the balance/weight rules,
 * the `limits` / `retry` grammar, the immutable alias, and the null rule
 * (a `null` key is the key not set — inherited keys inherit, wholesale
 * blocks leave the entry without them).
 */
export const ModelAliasWriteRequestSchema = z.object({
  alias: z.string().nullable().optional(),
  routes: z.array(
    z.object({
      upstream: z.string(),
      model: z.string(),
      weight: z.number().nullable().optional(),
      priority: z.number().nullable().optional(),
      errorCooldownSeconds: z.number().nullable().optional(),
    }),
  ),
  balance: z.object({ strategy: z.enum(["round-robin", "weighted-round-robin", "priority"]) }),
  limits: z
    .object({
      context: z.number().nullable(),
      output: z.number().nullable(),
    })
    .partial()
    .nullable()
    .optional(),
  retry: z
    .object({
      retries: z.number(),
      intervalMs: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
});

/** The `DELETE /api/models/:alias` answer. */
export const ModelAliasDeleteResponseSchema = z.object({
  deleted: z.string(),
});

/* ------------------------------------------------------------------ *
 * Client management CRUD — `GET`/`POST /api/clients`,
 * `GET`/`PUT`/`DELETE /api/clients/:name` (ADR-012): masked entries, the
 * digest-registry hot-apply (D2), and no `resource_in_use` class on
 * delete — specs/contracts/gateway-management.md.
 * ------------------------------------------------------------------ */

/** The masked client entry as every management read serves it (D7). */
export const ManagedClientSchema = z.object({
  name: z.string(),
  apiKey: z.literal(CONFIGURED_MASK),
  models: z.array(z.string()),
});

/** The `GET /api/clients` answer — config order, entries masked. */
export const ClientListSchema = z.object({
  clients: z.array(ManagedClientSchema),
});

/**
 * The create/update request body — the config entry's grammar
 * (specs/contracts/gateway-management.md, "Optional values in a write
 * body"): `name` + `models` required; `apiKey` under the write-body
 * grammar; the name immutable; unknown keys rejected by the store.
 */
export const ClientWriteRequestSchema = z.object({
  name: z.string(),
  apiKey: z.string().optional(),
  models: z.array(z.string()),
});

/** The create/update answer — the current masked entry. */
export const ClientWriteResponseSchema = z.object({
  client: ManagedClientSchema,
});

/** The `DELETE /api/clients/:name` answer. */
export const ClientDeleteResponseSchema = z.object({
  deleted: z.string(),
});

/* ------------------------------------------------------------------ *
 * Auth actions — `POST /api/login`, `POST /api/logout` (ADR-007). The
 * session cookie itself never appears in a body: it rides `Set-Cookie`
 * (described in the route configs' response headers).
 * ------------------------------------------------------------------ */

/** The login body — `application/json` required, string fields required. */
export const LoginRequestSchema = z.object({
  user: z.string(),
  password: z.string(),
});

/** Login answers `authenticated: true` plus the session `Set-Cookie`. */
export const LoginResponseSchema = z.object({ authenticated: z.literal(true) });

/** Logout is idempotent: always 200, `authenticated: false`, cookie expired. */
export const LogoutResponseSchema = z.object({ authenticated: z.literal(false) });

/* ------------------------------------------------------------------ *
 * Shared route pieces
 * ------------------------------------------------------------------ */

/**
 * The session-affinity key (ADR-024) on the completion routes: present and
 * non-empty → the affinity key for the request (the `user` body field is
 * the fallback; a JSON body carrying a `messages` array with no explicit
 * key derives its conversation key from the chat history). Forwarded
 * upstream best-effort; bindings are in-memory and die on restart — a
 * routing optimization, never a guarantee.
 */
const SESSION_AFFINITY_PARAMETER = {
  name: "X-Session-Id",
  in: "header",
  required: false,
  schema: { type: "string" },
  description:
    "Session-affinity key (ADR-024): keyed requests are served best-effort by their bound route; else the `user` body field is used; else, when the JSON body carries a `messages` array, the derived conversation key; else the pure balancer choice.",
} as const;

/** The `:id` path parameter of the upstream-scoped management mounts. */
const UPSTREAM_ID_PARAMETER = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The configured upstream id (exact match — ids never contain '/').",
} as const;

/** The `:alias` path parameter of the model-alias management mounts. */
const MODEL_ALIAS_PARAMETER = {
  name: "alias",
  in: "path",
  required: true,
  schema: { type: "string" },
  description:
    "The configured model alias (ADR-008, exact match — the grammar excludes '/' and whitespace).",
} as const;

/** The `:name` path parameter of the client management mounts. */
const CLIENT_NAME_PARAMETER = {
  name: "name",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The configured client name (exact match — identifies the entry, never a credential).",
} as const;

/**
 * The write-body wire grammar — one policy for every management write,
 * stated once and appended verbatim to each write route's description so
 * the document cannot carry drifting variants (the normative table is
 * specs/contracts/gateway-management.md, "Optional values in a write
 * body — keep / clear / reject"; the runtime source is
 * `src/config/store.ts`).
 */
const WRITE_GRAMMAR_POLICY =
  "Write-body wire grammar (one policy for every management write): absent = keep — an omitted `apiKey`, `tlsFingerprint` or `proxy` keeps the stored value on update (on create a missing `apiKey` is the 400 \"missing\" line; a missing pin or proxy is simply not set). `null` or the exact empty string `\"\"` = clear — one signal: on the optional `tlsFingerprint` / `proxy` it clears the value; on the required `apiKey` it is refused with 400 `cannot be cleared` — there is no credential-less entry, so send a new value, or omit the field to keep the stored one (on create `null` reads as missing and `\"\"` as empty — 400 either way). A whitespace-only string is neither a value nor a clear — 400 `must not be whitespace-only`. The mask literal `[Configured]` is a display fact, never a credential — 400. Every refusal is a value-free problem line.";


/* ------------------------------------------------------------------ *
 * Route descriptions — every route of specs/contracts/client-gateway.md
 * and specs/contracts/gateway-management.md, tagged `LLM` /
 * `Management`. `security` names the two schemes declared in
 * OPENAPI_DOCUMENT_OPTIONS below: `bearerAuth` for the client gate
 * (ADR-007, mounted when a clients block is configured), `cookieAuth`
 * for the session gate (ADR-007, mounted when auth is enabled); an empty
 * array marks a route that takes no credential. The responses named per
 * route follow the contracts' propagation tables — every failure body is
 * the one error envelope.
 * ------------------------------------------------------------------ */
export const ROUTE_DESCRIPTIONS = {
  /** `GET /llm/v1/models` — the alias catalog (ADR-008), never an upstream contact. */
  listModels: {
    tags: ["LLM"],
    operationId: "listModels",
    summary: "List the gateway's model aliases",
    description:
      "The gateway's own alias catalog — one OpenAI entry per configured alias the caller may address (scoped to the authenticated client's ACL when the client gate is mounted, ADR-007/009). The entries are ascending by alias `id` — a plain codepoint comparison (config order is not the answer's order). Answered entirely from the startup-built routing table: no upstream is contacted. Entries may carry the aggregated metadata projection (`limit` / `capabilities` + `modalities`) folded from the metadata store's current slice — absent means unknown.",
    security: [{ bearerAuth: [] }],
    responses: {
      "200": {
        description: "The alias catalog as the OpenAI list envelope.",
        content: { "application/json": { schema: resolver(ModelListSchema) } },
      },
      "401": errorEnvelope(
        "No Bearer credential, or a key matching no configured client (`authentication_required` / `invalid_api_key`) — answered before any body read, ADR-007.",
      ),
    },
  },

  /** `GET /llm/v1/models/:alias` — single-entry retrieval from the same catalog (ADR-008). */
  retrieveModel: {
    tags: ["LLM"],
    operationId: "retrieveModel",
    summary: "Retrieve one model alias",
    description:
      "One entry of the alias catalog (ADR-008): the exact list item `GET /llm/v1/models` serves for the alias — same four base keys, same optional aggregated metadata projection (`limit` / `capabilities` + `modalities`), byte-for-byte. Answered entirely from the startup-built routing table and the metadata store's current slice: no upstream is contacted. An unknown alias answers the 404 `model_not_found` envelope; a configured alias outside the authenticated client's ACL answers 403 — existence and permission are different answers (ADR-008).",
    security: [{ bearerAuth: [] }],
    parameters: [MODEL_ALIAS_PARAMETER],
    responses: {
      "200": {
        description: "The alias's catalog entry — identical to the matching list item, projection rules included.",
        content: { "application/json": { schema: resolver(AliasModelEntrySchema) } },
      },
      "401": errorEnvelope(
        "No Bearer credential, or a key matching no configured client (`authentication_required` / `invalid_api_key`) — answered before any body read, ADR-007.",
      ),
      "403": errorEnvelope(
        "The alias is configured but the authenticated client may not address it — `param: \"model\"`, no code (ADR-008 ACL).",
      ),
      "404": errorEnvelope("`alias` is not a configured alias — `param: \"model\"`, code `model_not_found` (ADR-008)."),
    },
  },

  /** `POST /llm/v1/chat/completions` — alias resolution + relay (ADR-008/010). */
  createChatCompletion: {
    tags: ["LLM"],
    operationId: "createChatCompletion",
    summary: "Chat completions (relayed)",
    description:
      "Resolves `body.model` as a configured alias (ADR-008), enforces the per-client ACL, then relays the balance-selected route's answer byte-for-byte — `text/event-stream` when `stream: true`, with no failover once the stream starts (specs/domains/load-balancing.md). The only body transformation: `model` is rewritten to the selected route's provider-native model. Gateway-side failures (400/403/404/413/503) are answered before any upstream contact; a relayed upstream failure passes through untouched unless every eligible route failed pre-first-byte (failover, ADR-024 affinity key: `X-Session-Id`, else `user`, else the derived conversation key).",
    security: [{ bearerAuth: [] }],
    parameters: [SESSION_AFFINITY_PARAMETER],
    requestBody: {
      required: true,
      content: {
        "application/json": { schema: resolver(ChatCompletionsRequestSchema) },
      },
    },
    responses: {
      "200": {
        description:
          "The upstream's completion relayed unchanged — `application/json`, or `text/event-stream` when `stream` is true. The body shape is the upstream's OpenAI-protocol answer (the gateway never re-serializes it), and so are relayed upstream error bodies (never wrapped in the envelope).",
      },
      "400": errorEnvelope("Malformed JSON body, or a missing/empty `model` (`invalid_request_error`)."),
      "401": errorEnvelope("Missing or unknown client Bearer key (`authentication_required` / `invalid_api_key`, ADR-007)."),
      "403": errorEnvelope(
        "The alias is configured but the authenticated client may not address it — `param: \"model\"`, no code (ADR-008 ACL).",
      ),
      "404": errorEnvelope("`model` is not a configured alias — `param: \"model\"`, code `model_not_found` (ADR-008)."),
      "413": errorEnvelope("The body exceeds `server.maxRequestBodyBytes` — code `request_too_large`."),
      "502": errorEnvelope(
        "Upstream answered a non-relayable error body, the app's error mapper fired, a pinned upstream's TLS pin mismatched, or the upstream's configured outbound proxy refused or failed the connection — codes `upstream_error` / `upstream_tls_error` (ADR-004) / `upstream_proxy_error` (ADR-014).",
      ),
      "503": errorEnvelope(
        "Every route of the alias is currently unhealthy — code `upstream_unavailable` (specs/domains/load-balancing.md).",
      ),
      "504": errorEnvelope("Upstream unreachable or timed out — code `upstream_timeout`."),
    },
  },

  /** `POST /llm/v1/completions` — the legacy surface, same rules as chat. */
  createCompletion: {
    tags: ["LLM"],
    operationId: "createCompletion",
    summary: "Completions (relayed)",
    description:
      "The legacy completions endpoint — identical resolution, ACL, failover, affinity and relay rules as the chat endpoint; it differs only in the forwarded upstream path (`completions`) and the accepted OpenAI body shape (prompt-style fields pass through verbatim like every non-`model` field).",
    security: [{ bearerAuth: [] }],
    parameters: [SESSION_AFFINITY_PARAMETER],
    requestBody: {
      required: true,
      content: {
        "application/json": { schema: resolver(CompletionsRequestSchema) },
      },
    },
    responses: {
      "200": {
        description:
          "The upstream's completion relayed unchanged — `application/json`, or `text/event-stream` when `stream` is true; relayed upstream error bodies pass through untouched.",
      },
      "400": errorEnvelope("Malformed JSON body, or a missing/empty `model` (`invalid_request_error`)."),
      "401": errorEnvelope("Missing or unknown client Bearer key (`authentication_required` / `invalid_api_key`, ADR-007)."),
      "403": errorEnvelope(
        "The alias is configured but the authenticated client may not address it — `param: \"model\"`, no code (ADR-008 ACL).",
      ),
      "404": errorEnvelope("`model` is not a configured alias — `param: \"model\"`, code `model_not_found` (ADR-008)."),
      "413": errorEnvelope("The body exceeds `server.maxRequestBodyBytes` — code `request_too_large`."),
      "502": errorEnvelope(
        "Upstream answered a non-relayable error body, the app's error mapper fired, a pinned upstream's TLS pin mismatched, or the upstream's configured outbound proxy refused or failed the connection — codes `upstream_error` / `upstream_tls_error` (ADR-004) / `upstream_proxy_error` (ADR-014).",
      ),
      "503": errorEnvelope(
        "Every route of the alias is currently unhealthy — code `upstream_unavailable` (specs/domains/load-balancing.md).",
      ),
      "504": errorEnvelope("Upstream unreachable or timed out — code `upstream_timeout`."),
    },
  },

  /** `GET /api/status` — the management health probe. */
  getStatus: {
    tags: ["Management"],
    operationId: "getStatus",
    summary: "Gateway health probe",
    description:
      "The management surface's always-200 health probe (specs/contracts/gateway-management.md): `status` — the fixed `\"ok\"` literal (the process is up and serving); `authenticated` — whether this request carries a valid session (the SPA's mount probe reads this bit). Deeper facts — startup-probe outcomes, the route inventory — are startup log lines (the probe warnings, the crosscheck warnings), never HTTP body material. Entirely in-memory: no upstream contact, no file read.",
    security: [{ cookieAuth: [] }],
    responses: {
      "200": {
        description: "The health probe.",
        content: { "application/json": { schema: resolver(StatusResponseSchema) } },
      },
      "401": errorEnvelope(
        "The session gate is mounted (`auth.enabled`) and no valid session cookie was presented — `authentication_required` (ADR-007).",
      ),
    },
  },

  /** `GET /api/upstreams/:id/models` — the ADR-009 live listing (ADR-009
   * folds the former discover mount in behind `?discover=1`). */
  listUpstreamModels: {
    tags: ["Management"],
    operationId: "listUpstreamModels",
    summary: "Live model list of one upstream",
    description:
      "The boundary's one live model listing (ADR-009): a single `listModels()` call on the named upstream within the startup probe budget — no retries. The answer carries the provider-native, unprefixed catalog verbatim (unlike the alias catalog of `GET /llm/v1/models`), the entries ascending by their `id` (a plain codepoint comparison — the provider's fetch order is not the answer's order); provider-native extra fields ride along. With `discover=1` (ADR-009 — the folded former discover mount) the fetched catalog swaps the upstream's alias-metadata slice wholesale before the answer, an empty listing included. An unknown id is the 404 envelope answered before any upstream contact; a rejection or an expired budget is the 502 envelope with a log-safe, credential-free message — retain-last-good keeps the previous metadata slice serving.",
    security: [{ cookieAuth: [] }],
    parameters: [
      UPSTREAM_ID_PARAMETER,
      {
        name: "discover",
        in: "query",
        required: false,
        schema: { type: "string", enum: ["1"] },
        description:
          "Fold the discovery into this listing (ADR-009): with `discover=1` the fetched catalog swaps the upstream's alias-metadata slice before the answer; without the parameter the listing is a pure read.",
      },
    ],
    responses: {
      "200": {
        description: "The live provider-native catalog plus the fetch instant.",
        content: { "application/json": { schema: resolver(UpstreamModelListSchema) } },
      },
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "404": errorEnvelope("The upstream id is not configured — `invalid_request_error`, no code (an upstream id is not a model id)."),
      "502": errorEnvelope(
        "The listing failed or outlived its probe budget — `api_error` / `upstream_error`; the message names the upstream id and a log-safe failure fact only.",
      ),
    },
  },

  /** `POST /api/tls-fingerprint` — the ADR-016 TLS fingerprint probe. */
  probeTlsFingerprint: {
    tags: ["Management"],
    operationId: "probeTlsFingerprint",
    summary: "TLS fingerprint of an https endpoint",
    description:
      "The boundary's operator-triggered TLS fingerprint probe (ADR-016): a bare TLS handshake against the body's https URL answers `base64(SHA-256(SPKI DER))` of the served leaf certificate — the exact string an upstream entry's `tlsFingerprint` field expects (ADR-004). No HTTP request is sent and no credential is involved; certificate verification is disabled because a pinned endpoint's chain need not be publicly trusted; the probe is direct-connection only (a `proxy` hop is not accepted — any key other than `url` is refused with the 400 envelope). https-only is a validation rule: a missing, non-string, unparseable, or non-https `url` is the 400 envelope, while a failed handshake, a refused connection, or an expired budget (10 s) is the 502 envelope with a log-safe, credential-free reason. The pin is a publicly derivable fact and is served verbatim — by this answer and by the management view alike (ADR-016); only the credential (`apiKey`) is masked.",
    security: [{ cookieAuth: [] }],
    requestBody: {
      required: true,
      content: { "application/json": { schema: resolver(TlsFingerprintRequestSchema) } },
    },
    responses: {
      "200": {
        description: "The served leaf certificate's SPKI pin plus the handshake instant.",
        content: { "application/json": { schema: resolver(TlsFingerprintResponseSchema) } },
      },
      "400": errorEnvelope(
        "The body is not an application/json object, a key other than `url` is present, or `url` is missing, not a string, not an absolute URL, or not https — `invalid_request_error`, no code (validation, not an upstream failure).",
      ),
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "413": errorEnvelope("The body exceeds the configured request-body cap — `request_too_large`."),
      "502": errorEnvelope(
        "The handshake failed, the connection was refused, or the probe budget expired — `api_error` / `upstream_error`; the message names the URL and a log-safe failure fact only.",
      ),
    },
  },

  /** `GET /api/upstreams` — every configured upstream; the credential masked, pin/proxy verbatim (ADR-012, ADR-016). */
  listUpstreams: {
    tags: ["Management"],
    operationId: "listUpstreams",
    summary: "List configured upstreams",
    description:
      "Every configured upstream through the runtime configuration store's redacted view (ADR-012), in config order — the credential replaced by the fixed mask \"[Configured]\" before anything crosses the boundary, the pin and proxy verbatim (neither is a credential — ADR-014, ADR-016). Pure read: no upstream contact, no file read. Reflects runtime mutations immediately (the store's current state, not the startup snapshot).",
    security: [{ cookieAuth: [] }],
    responses: {
      "200": {
        description: "The upstream entries — credential masked, pin/proxy verbatim — config order.",
        content: { "application/json": { schema: resolver(UpstreamListSchema) } },
      },
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
    },
  },

  /** `POST /api/upstreams` — create one upstream (ADR-012 D1/D8). */
  createUpstream: {
    tags: ["Management"],
    operationId: "createUpstream",
    summary: "Create an upstream",
    description:
      "Creates an upstream entry (ADR-012): the runtime store validates against the config grammar (strict keys, duplicate id refused, the mask literal \"[Configured]\" rejected as a key — D7), persists via sibling-temp-file + atomic rename onto the config file (the single source of truth, D1), then hot-applies without a restart (D2): a fresh upstream instance is constructed through the startup factory map, probed within the startup probe budget — the probe is blocking and its outcome is data in the answer, never a cancellation (D8) — and registered; the alias-metadata slice follows. The new upstream serves `/llm/v1` on the next request. `apiKey` is required here (a create has no stored credential to keep); a `proxy` value is an `http:` or `socks5:` URL with an explicit port and no userinfo (ADR-014). A JSON `null` on any key outside the wire grammar (`type`, `id`, `baseUrl`) is the key not set — a required one is reported missing exactly like an absent one. " +
        WRITE_GRAMMAR_POLICY,
    security: [{ cookieAuth: [] }],
    requestBody: {
      required: true,
      content: { "application/json": { schema: resolver(UpstreamWriteRequestSchema) } },
    },
    responses: {
      "200": {
        description: "Created — the entry (credential masked, pin/proxy verbatim) plus the blocking probe's outcome (D8: a failed probe is data).",
        content: { "application/json": { schema: resolver(UpstreamWriteResponseSchema) } },
      },
      "400": errorEnvelope(
        "Validation refused the entry — grammar, duplicate id, a missing or empty `apiKey`, a whitespace-only value, or the `[Configured]` mask literal as a credential (D7); the message carries value-free problem lines.",
      ),
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "413": errorEnvelope("The body exceeds `server.maxRequestBodyBytes` — code `request_too_large`."),
    },
  },

  /** `GET /api/upstreams/:id` — one configured upstream; the credential masked, pin/proxy verbatim (ADR-012, ADR-016). */
  getUpstream: {
    tags: ["Management"],
    operationId: "getUpstream",
    summary: "Read one upstream",
    description:
      "One configured upstream through the runtime configuration store's redacted view (ADR-012) — the credential masked like every management read, the pin and proxy verbatim (ADR-016). An unknown id is the 404 envelope, answered before anything else.",
    security: [{ cookieAuth: [] }],
    parameters: [UPSTREAM_ID_PARAMETER],
    responses: {
      "200": {
        description: "The entry — credential masked, pin/proxy verbatim.",
        content: { "application/json": { schema: resolver(ManagedUpstreamSchema) } },
      },
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "404": errorEnvelope("The upstream id is not configured — `invalid_request_error`, no code (an upstream id is not a model id)."),
    },
  },

  /** `PUT /api/upstreams/:id` — update one upstream (ADR-012 D2/D7/D8). */
  updateUpstream: {
    tags: ["Management"],
    operationId: "updateUpstream",
    summary: "Update an upstream",
    description:
      "Replaces an upstream entry (ADR-012): same validate → persist → hot-apply sequence as create. `type`, `baseUrl` required; the id is immutable. The three wire-grammar keys follow the one policy below: absent keeps the stored credential, pin and proxy (never a silent trust-widening by dropping a pin, ADR-004; never a silent egress-topology change by dropping a proxy, ADR-014); the clear signal clears a pin or a proxy — a cleared pin lands as absent, never as an empty string — but never the required credential; a whitespace-only value and the mask literal are never an input. A `proxy` value is an `http:` or `socks5:` URL with an explicit port and no userinfo, rejected value-free otherwise. Beyond those three keys a JSON `null` is the key not set — it reads exactly as if omitted, so a `null` `id` is inherited. A fresh instance replaces the old one under the same id and is probed within the startup probe budget (D8 — the outcome rides the answer as data); the next `/llm/v1` selection resolves the replacement — no restart. " +
        WRITE_GRAMMAR_POLICY,
    security: [{ cookieAuth: [] }],
    parameters: [UPSTREAM_ID_PARAMETER],
    requestBody: {
      required: true,
      content: { "application/json": { schema: resolver(UpstreamWriteRequestSchema) } },
    },
    responses: {
      "200": {
        description: "Updated — the entry (credential masked, pin/proxy verbatim) plus the blocking probe's outcome (D8: a failed probe is data).",
        content: { "application/json": { schema: resolver(UpstreamWriteResponseSchema) } },
      },
      "400": errorEnvelope(
        "Validation refused the update — grammar, a forbidden change (the mask literal as a credential), a clear signal on the required `apiKey` (`cannot be cleared`), or a whitespace-only value; value-free problem lines.",
      ),
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "404": errorEnvelope("The upstream id is not configured — `invalid_request_error`, no code, before any validation or contact."),
      "413": errorEnvelope("The body exceeds `server.maxRequestBodyBytes` — code `request_too_large`."),
    },
  },

  /** `DELETE /api/upstreams/:id` — delete one upstream (ADR-012 D6). */
  deleteUpstream: {
    tags: ["Management"],
    operationId: "deleteUpstream",
    summary: "Delete an upstream",
    description:
      "Deletes an upstream entry (ADR-012 D6): a delete whose target any `models[].routes[]` entry still names is refused with the `409` `resource_in_use` envelope naming the referencing models — no cascades, referential integrity stays the operator's. On success the instance leaves the registry and the alias-metadata slice is cleared; the config file is persisted first (D1). Routes that named the deleted upstream resolve to nothing from the next request on.",
    security: [{ cookieAuth: [] }],
    parameters: [UPSTREAM_ID_PARAMETER],
    responses: {
      "200": {
        description: "Deleted — the id of the removed entry.",
        content: { "application/json": { schema: resolver(UpstreamDeleteResponseSchema) } },
      },
      "400": errorEnvelope("The store refused the removal (e.g. the last upstream cannot be removed) — value-free problem lines."),
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "404": errorEnvelope("The upstream id is not configured — `invalid_request_error`, no code, before any mutation."),
      "409": errorEnvelope(
        "A `models[].routes[]` entry still names this upstream — `invalid_request_error` / `resource_in_use` (D6); nothing is removed.",
      ),
    },
  },

  /** `GET /api/models` — every configured alias entry, masked view + `meta` (ADR-012). */
  listModelAliases: {
    tags: ["Management"],
    operationId: "listModelAliases",
    summary: "List configured model aliases",
    description:
      "Every configured alias entry (ADR-008) through the runtime configuration store's redacted view, in config order, each plus its `meta` aggregate — the alias metadata (contextWindow/outputLimit minima, strict-AND capabilities) folded from the metadata store's current slice, JSON `null` where unknown. Pure read: no upstream contact, no file read. Reflects runtime mutations immediately (the store's current state, not the startup snapshot).",
    security: [{ cookieAuth: [] }],
    responses: {
      "200": {
        description: "The managed alias entries, config order, each with its `meta`.",
        content: { "application/json": { schema: resolver(ModelAliasListSchema) } },
      },
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
    },
  },

  /** `POST /api/models` — create one alias entry (ADR-012 D1). */
  createModelAlias: {
    tags: ["Management"],
    operationId: "createModelAlias",
    summary: "Create a model alias",
    description:
      "Creates a `models[]` entry (ADR-012 over ADR-008): the runtime store validates against the config grammar — every route's `upstream` must name a configured upstream id, the alias grammar and uniqueness, at least one route, no duplicate upstream/model pair, strategy/weight and strategy/priority consistency, the route keys' non-negative-integer grammar, limits rules — and persists via atomic replace onto the config file (the single source of truth, D1), then the alias routing table is rebuilt over the freshly persisted block: the new alias is addressable on `/llm/v1` on the very next request, no restart. A JSON `null` is the key not set — a `null` weight is an unweighted route, a `null` `priority` or `errorCooldownSeconds` is like an omitted one (absent = 0), a `null` limit or `limits` block is absent, a `null` required key is reported missing.",
    security: [{ cookieAuth: [] }],
    requestBody: {
      required: true,
      content: { "application/json": { schema: resolver(ModelAliasWriteRequestSchema) } },
    },
    responses: {
      "200": {
        description: "Created — the entry as it now reads (masked view) plus its `meta` aggregate.",
        content: { "application/json": { schema: resolver(ManagedModelAliasSchema) } },
      },
      "400": errorEnvelope(
        "Validation refused the entry — alias grammar or duplicate, an unknown route upstream, no route, a duplicate upstream/model pair, a strategy/weight or strategy/priority mismatch, or a limits violation; value-free problem lines.",
      ),
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "413": errorEnvelope("The body exceeds `server.maxRequestBodyBytes` — code `request_too_large`."),
    },
  },

  /** `GET /api/models/:alias` — one configured alias entry (ADR-012). */
  getModelAlias: {
    tags: ["Management"],
    operationId: "getModelAlias",
    summary: "Read one model alias",
    description:
      "One configured alias entry (ADR-008) through the runtime store's redacted view plus its `meta` aggregate over the metadata store's current slice — no upstream contact. An unknown alias is the 404 envelope, answered before anything else.",
    security: [{ cookieAuth: [] }],
    parameters: [MODEL_ALIAS_PARAMETER],
    responses: {
      "200": {
        description: "The managed entry.",
        content: { "application/json": { schema: resolver(ManagedModelAliasSchema) } },
      },
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "404": errorEnvelope("The alias is not configured — `invalid_request_error`, no code."),
    },
  },

  /** `PUT /api/models/:alias` — update one alias entry (ADR-012 D1). */
  updateModelAlias: {
    tags: ["Management"],
    operationId: "updateModelAlias",
    summary: "Update a model alias",
    description:
      "Replaces a `models[]` entry (ADR-012): same validate → persist → rebuild sequence as create. `routes`, `balance` and `limits` are replaced wholesale; the alias itself is immutable — the path parameter owns it, and a differing body `alias` is a 400 (delete and re-create to rename). The rebuilt table serves the changed entry on the very next `/llm/v1` request — catalog and dispatch alike, no restart. A JSON `null` is the key not set: a `null` `alias` is inherited like an omitted one, a `null` weight is an unweighted route, a `null` `priority` or `errorCooldownSeconds` is like an omitted one (absent = 0), and a `null` limit or `limits` block leaves the entry without it.",
    security: [{ cookieAuth: [] }],
    parameters: [MODEL_ALIAS_PARAMETER],
    requestBody: {
      required: true,
      content: { "application/json": { schema: resolver(ModelAliasWriteRequestSchema) } },
    },
    responses: {
      "200": {
        description: "Updated — the entry as it now reads plus its `meta` aggregate.",
        content: { "application/json": { schema: resolver(ManagedModelAliasSchema) } },
      },
      "400": errorEnvelope(
        "Validation refused the update — grammar, an unknown route upstream, a strategy/weight or strategy/priority mismatch, a limits violation, or a body alias differing from the path's immutable one; value-free problem lines.",
      ),
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "404": errorEnvelope("The alias is not configured — `invalid_request_error`, no code, before any validation."),
      "413": errorEnvelope("The body exceeds `server.maxRequestBodyBytes` — code `request_too_large`."),
    },
  },

  /** `DELETE /api/models/:alias` — delete one alias entry (ADR-012 D6). */
  deleteModelAlias: {
    tags: ["Management"],
    operationId: "deleteModelAlias",
    summary: "Delete a model alias",
    description:
      "Deletes a `models[]` entry (ADR-012 D6): a delete whose alias any `clients[].models` entry still names is refused with the `409` `resource_in_use` envelope naming the referencing clients, and the block's last remaining entry is refused with 400 — no cascades, referential integrity stays the operator's. On success the alias routing table is rebuilt, so the next `/llm/v1` request answers `404 model_not_found` for the alias; the config file is persisted first (D1).",
    security: [{ cookieAuth: [] }],
    parameters: [MODEL_ALIAS_PARAMETER],
    responses: {
      "200": {
        description: "Deleted — the alias of the removed entry.",
        content: { "application/json": { schema: resolver(ModelAliasDeleteResponseSchema) } },
      },
      "400": errorEnvelope(
        "The store refused the removal (the last entry of a present `models` block cannot be removed) — value-free problem lines.",
      ),
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "404": errorEnvelope("The alias is not configured — `invalid_request_error`, no code, before any mutation."),
      "409": errorEnvelope(
        "A `clients[].models` entry still names this alias — `invalid_request_error` / `resource_in_use` (D6); nothing is removed.",
      ),
    },
  },

  /** `GET /api/clients` — every configured client, masked (ADR-012). */
  listClients: {
    tags: ["Management"],
    operationId: "listClients",
    summary: "List configured clients",
    description:
      "Every configured client through the runtime configuration store's redacted view (ADR-012), in config order — API keys replaced by the fixed mask \"[Configured]\" before anything crosses the boundary. Pure read: no file read. Reflects runtime mutations immediately (the store's current state, not the startup snapshot); an absent `clients` block answers an empty list.",
    security: [{ cookieAuth: [] }],
    responses: {
      "200": {
        description: "The masked client entries, config order.",
        content: { "application/json": { schema: resolver(ClientListSchema) } },
      },
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
    },
  },

  /** `POST /api/clients` — create one client (ADR-012 D1/D2/D7). */
  createClient: {
    tags: ["Management"],
    operationId: "createClient",
    summary: "Create a client",
    description:
      "Creates a client entry (ADR-012): the runtime store validates against the config grammar (strict keys, duplicate name refused, `models` a non-empty array of existing aliases, the mask literal \"[Configured]\" rejected as a key — D7), persists via sibling-temp-file + atomic rename onto the config file (the single source of truth, D1 — the block is created when absent), then hot-applies without a restart (D2): the LLM gate's digest registry is rebuilt from the store's current entries and the new key admits `/llm/v1` on the very next request. Until the first client exists the mounted gate answers every `/llm/v1` request 401 — fail-closed, the surface never opens. `apiKey` is required here (a create has no stored credential to keep). A JSON `null` on any key outside the wire grammar (`name`, `models`) is the key not set — a required key reads as missing, exactly like an absent one. " +
        WRITE_GRAMMAR_POLICY,
    security: [{ cookieAuth: [] }],
    requestBody: {
      required: true,
      content: { "application/json": { schema: resolver(ClientWriteRequestSchema) } },
    },
    responses: {
      "200": {
        description: "Created — the masked entry.",
        content: { "application/json": { schema: resolver(ClientWriteResponseSchema) } },
      },
      "400": errorEnvelope(
        "Validation refused the entry — grammar, duplicate name, an empty or unknown-alias `models[]`, a missing or empty `apiKey`, a whitespace-only value, or the `[Configured]` mask literal as a credential (D7); the message carries value-free problem lines.",
      ),
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "413": errorEnvelope("The body exceeds `server.maxRequestBodyBytes` — code `request_too_large`."),
    },
  },

  /** `GET /api/clients/:name` — one configured client, masked (ADR-012). */
  getClient: {
    tags: ["Management"],
    operationId: "getClient",
    summary: "Read one client",
    description:
      "One configured client through the runtime configuration store's redacted view (ADR-012) — masked like every management read. An unknown name is the 404 envelope, answered before anything else.",
    security: [{ cookieAuth: [] }],
    parameters: [CLIENT_NAME_PARAMETER],
    responses: {
      "200": {
        description: "The masked entry.",
        content: { "application/json": { schema: resolver(ManagedClientSchema) } },
      },
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "404": errorEnvelope("The client name is not configured — `invalid_request_error`, no code, answered before anything else."),
    },
  },

  /** `PUT /api/clients/:name` — update one client (ADR-012 D2/D7). */
  updateClient: {
    tags: ["Management"],
    operationId: "updateClient",
    summary: "Update a client",
    description:
      "Replaces a client entry (ADR-012): same validate → persist → hot-apply sequence as create. `models` is replaced wholesale (every listed alias must exist); the name is immutable. The wire-grammar `apiKey` follows the one policy below: absent keeps the stored credential — the masked view never echoes it back (D7) — and the clear signal cannot remove it. Beyond that key a JSON `null` is the key not set — a `null` `name` is inherited like an omitted one, a `null` required key is reported missing. The LLM gate's digest registry is rebuilt from the store's current entries (D2), so an ACL change cuts on the very next request and a replaced key invalidates the old one — no restart. " +
        WRITE_GRAMMAR_POLICY,
    security: [{ cookieAuth: [] }],
    parameters: [CLIENT_NAME_PARAMETER],
    requestBody: {
      required: true,
      content: { "application/json": { schema: resolver(ClientWriteRequestSchema) } },
    },
    responses: {
      "200": {
        description: "Updated — the masked entry.",
        content: { "application/json": { schema: resolver(ClientWriteResponseSchema) } },
      },
      "400": errorEnvelope(
        "Validation refused the update — grammar, a forbidden change (an unknown-alias `models[]`, the mask literal as a credential, a body name differing from the path's immutable one), a clear signal on the required `apiKey` (`cannot be cleared`), or a whitespace-only value; value-free problem lines.",
      ),
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "404": errorEnvelope("The client name is not configured — `invalid_request_error`, no code, before any validation."),
      "413": errorEnvelope("The body exceeds `server.maxRequestBodyBytes` — code `request_too_large`."),
    },
  },

  /** `DELETE /api/clients/:name` — delete one client (ADR-012 D1/D2). */
  deleteClient: {
    tags: ["Management"],
    operationId: "deleteClient",
    summary: "Delete a client",
    description:
      "Deletes a client entry (ADR-012): no `409 resource_in_use` class exists here — nothing in the configuration references a client (the reverse direction, a model alias a client's ACL names, is the models surface's own delete guard). The store's one refusal is the block's last-entry rule — a present `clients` block keeps at least one entry, answered 400. On success the config file is persisted first (D1) and the LLM gate's digest registry is rebuilt (D2): the deleted key answers `401 invalid_api_key` from the very next request on.",
    security: [{ cookieAuth: [] }],
    parameters: [CLIENT_NAME_PARAMETER],
    responses: {
      "200": {
        description: "Deleted — the name of the removed entry.",
        content: { "application/json": { schema: resolver(ClientDeleteResponseSchema) } },
      },
      "400": errorEnvelope(
        "The store refused the removal (the last entry of a present `clients` block cannot be removed) — value-free problem lines.",
      ),
      "401": errorEnvelope("No valid session cookie while the session gate is mounted (ADR-007)."),
      "404": errorEnvelope("The client name is not configured — `invalid_request_error`, no code, before any mutation."),
    },
  },

  /** `POST /api/login` — the session-issuing action (ADR-007). */
  login: {
    tags: ["Management"],
    operationId: "login",
    summary: "Operator login",
    description:
      "Exchanges `{ user, password }` for the session cookie (ADR-007): a timing-safe verify against the configured PHC hash, a fixed delay before a failed 401 that never reveals which half failed and never echoes the presented password, and an in-memory session (32-byte token, 24 h absolute TTL, store bounded at 64, cleared on restart). The exempted pair of the session gate — this endpoint answers even while the gate would reject everything else.",
    security: [],
    requestBody: {
      required: true,
      content: { "application/json": { schema: resolver(LoginRequestSchema) } },
    },
    responses: {
      "200": {
        description:
          "Session established. `Set-Cookie: <session cookie>` — `HttpOnly`, `SameSite=Strict`, `Path=/`, `Max-Age` equal to the 24 h session TTL, `Secure` added when the listener serves TLS.",
        content: { "application/json": { schema: resolver(LoginResponseSchema) } },
        headers: {
          "Set-Cookie": {
            schema: { type: "string" },
            description: `The session cookie \`${SESSION_COOKIE}=<token>\` (ADR-007).`,
          },
        },
      },
      "400": errorEnvelope(
        "Not an `application/json` body, or `user`/`password` missing or not strings — answered immediately, before any credential check (a malformed request is not a credential attempt).",
      ),
      "401": errorEnvelope(
        "Wrong user or wrong password — `authentication_error` / `invalid_credentials`, after the fixed delay; the answer is identical for both halves.",
      ),
      "413": errorEnvelope("The login body exceeds `server.maxRequestBodyBytes` — code `request_too_large`, before any credential check."),
    },
  },

  /** `POST /api/logout` — the session-revoking action (ADR-007). */
  logout: {
    tags: ["Management"],
    operationId: "logout",
    summary: "Operator logout",
    description:
      "Revokes the presented session and expires the cookie (ADR-007). Idempotent: always 200 with a fresh expired cookie, even when no valid session was presented — the other exempted action of the session gate.",
    security: [],
    responses: {
      "200": {
        description: "Session revoked (or none was present); the expired cookie is set.",
        content: { "application/json": { schema: resolver(LogoutResponseSchema) } },
        headers: {
          "Set-Cookie": {
            schema: { type: "string" },
            description: `The expired form of \`${SESSION_COOKIE}\` (Max-Age 0).`,
          },
        },
      },
    },
  },
} satisfies Record<string, DescribeRouteOptions>;

/* ------------------------------------------------------------------ *
 * The `openAPIRouteHandler` document options — the wiring mounts the
 * document route with exactly these options (title llm-gateway, the
 * origin server, the two security schemes the route configs reference,
 * and the `LLM` / `Management` tag vocabulary).
 * ------------------------------------------------------------------ */
export const OPENAPI_DOCUMENT_OPTIONS: Partial<GenerateSpecOptions> = {
  documentation: {
    info: {
      title: "llm-gateway",
      // package.json carries no version field (private package); the
      // document states its own MVP version marker.
      version: "0.1.0",
      description:
        "One OpenAI-protocol gateway fronting many LLM providers (ADR-005 surface namespace): the `/llm/v1` client surface resolves each request's `model` against the configured alias table (ADR-008) and relays the selected upstream's answer; the `/api` management surface observes gateway state, issues operator sessions (ADR-007), runs the operator-triggered live upstream listing (ADR-009, its `discover=1` variant folding the ADR-009 metadata swap in) and carries the runtime management CRUD (ADR-012). Contracts: specs/contracts/client-gateway.md, specs/contracts/gateway-management.md.",
    },
    servers: [
      {
        url: "/",
        description:
          "The gateway's own origin — both surfaces ride the root namespace: `/llm/v1/*` (clients) and `/api/*` (management), ADR-005.",
      },
    ],
    tags: [
      {
        name: "LLM",
        description:
          "The OpenAI-compatible client surface (`/llm/v1/*`): the alias catalog and the canonical method table's relayed completion pair (ADR-018) — chat/completions and completions. Client auth is the per-client Bearer key when a `clients` block is configured (ADR-007).",
      },
      {
        name: "Management",
        description:
          "The management surface (`/api/*`): reads are in-memory except the operator-triggered live upstream listing (ADR-009, whose `discover=1` variant folds the ADR-009 metadata swap in); the ADR-012 CRUD mutations hot-apply without a restart; session auth is the ADR-007 cookie gate whenever `auth.enabled`.",
      },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "Per-client LLM-surface credential (ADR-007): `Authorization: Bearer <apiKey>` matching one configured client. Applies to `/llm/v1/*` only while a `clients` block is configured; the header is dropped at the edge and never forwarded upstream.",
        },
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: SESSION_COOKIE,
          description:
            "Management session cookie (ADR-007), issued by POST /api/login: `HttpOnly`, `SameSite=Strict`, `Path=/`, 24 h absolute TTL. Applies to every `/api/*` route except the two auth actions while `auth.enabled`.",
        },
      },
    },
  },
};

/* ------------------------------------------------------------------ *
 * The route table — the { key, method, path } triple for every route
 * the document describes. `generate-openapi.ts` mounts stub routes
 * from exactly these rows and generates the document (build time only;
 * the stub handlers never execute); `app.ts` mounts the real handlers
 * at the same paths. The openapi.test.ts sync guard asserts all
 * three stay equal — a mount without a row fails it, and so does a row
 * without a mount. Plain data, mirroring the app.ts mounts verbatim.
 * ------------------------------------------------------------------ */
export const OPENAPI_ROUTES = [
  { key: "login", method: "POST", path: "/api/login" },
  { key: "logout", method: "POST", path: "/api/logout" },
  { key: "listModels", method: "GET", path: "/llm/v1/models" },
  { key: "retrieveModel", method: "GET", path: "/llm/v1/models/:alias" },
  { key: "createChatCompletion", method: "POST", path: "/llm/v1/chat/completions" },
  { key: "createCompletion", method: "POST", path: "/llm/v1/completions" },
  { key: "getStatus", method: "GET", path: "/api/status" },
  { key: "listUpstreams", method: "GET", path: "/api/upstreams" },
  { key: "createUpstream", method: "POST", path: "/api/upstreams" },
  { key: "getUpstream", method: "GET", path: "/api/upstreams/:id" },
  { key: "updateUpstream", method: "PUT", path: "/api/upstreams/:id" },
  { key: "deleteUpstream", method: "DELETE", path: "/api/upstreams/:id" },
  { key: "listModelAliases", method: "GET", path: "/api/models" },
  { key: "createModelAlias", method: "POST", path: "/api/models" },
  { key: "getModelAlias", method: "GET", path: "/api/models/:alias" },
  { key: "updateModelAlias", method: "PUT", path: "/api/models/:alias" },
  { key: "deleteModelAlias", method: "DELETE", path: "/api/models/:alias" },
  { key: "listClients", method: "GET", path: "/api/clients" },
  { key: "createClient", method: "POST", path: "/api/clients" },
  { key: "getClient", method: "GET", path: "/api/clients/:name" },
  { key: "updateClient", method: "PUT", path: "/api/clients/:name" },
  { key: "deleteClient", method: "DELETE", path: "/api/clients/:name" },
  { key: "listUpstreamModels", method: "GET", path: "/api/upstreams/:id/models" },
  { key: "probeTlsFingerprint", method: "POST", path: "/api/tls-fingerprint" },
] as const satisfies readonly {
  key: keyof typeof ROUTE_DESCRIPTIONS;
  method: string;
  path: string;
}[];

