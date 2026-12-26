/**
 * `GET /llm/v1/models` + `GET /llm/v1/models/:alias` — the gateway's own
 * alias catalog (specs/contracts/client-gateway.md, Model id scheme; ADR-008):
 * one entry per configured alias the client may address, served entirely
 * from memory (no upstream contact, the endpoint cannot degrade), with the
 * alias-metadata projection folded per request (specs/domains/routing.md
 * "Alias metadata") and the 404/403 pair in the dispatch's order. Without a
 * `clients` block nothing authenticates and every configured alias is
 * listed.
 */
import type pino from "pino";
import type { Handler } from "hono";
import type { ModelEntry, ModelList } from "../../types.ts";
import { type GatewayEnv, type RoutingTable, clientMayUse } from "../../gateway/router.ts";
import { buildAliasMetadata, type AliasMetadata } from "../../gateway/aliasmeta.ts";
import type { MetadataStore } from "../../gateway/metastore.ts";
import type { ModelConfig } from "../../config/schema.ts";
import { modelForbiddenResponse, modelNotFoundResponse } from "../errors.ts";

/** The process start epoch (seconds) — `created` on every listed entry (P1). */
export const PROCESS_STARTED_AT = Math.floor(Date.now() / 1000);

/** The catalog owner named on every entry (P1). */
const OWNED_BY = "llm-gateway";

/**
 * The optional alias-metadata inputs: the validated `models` block plus the
 * store the entry point seeded. Undefined (no store wired) → every entry
 * serializes exactly as before metadata existed.
 */
export interface ModelsMetadataSource {
  /**
   * The validated `models` block — manual `limits` fold in through the
   * builder. A plain array is the startup snapshot; a provider function is
   * resolved per request so the runtime models CRUD's rebuilds (ADR-012)
   * are reflected in the folded metadata immediately.
   */
  models: readonly ModelConfig[] | (() => readonly ModelConfig[]);
  /** The per-upstream snapshot store; read per request, never mutated here. */
  store: MetadataStore;
}

export function handleModels(
  table: RoutingTable,
  logger: pino.Logger,
  metadata?: ModelsMetadataSource,
): Handler<GatewayEnv> {
  const log = logger.child({ component: "router" });

  return async (c) => {
    const client = c.get("client");
    const aliases = client === undefined ? table.aliases() : table.aliases().filter((alias) => client.allowedModels.includes(alias));

    const aliasMeta = currentAliasMetadata(metadata);

    // Fresh array from map — sorting in place touches nothing but this
    // answer: ascending by alias `id`, plain codepoint comparison, not
    // locale-aware (deterministic across environments).
    const data: ModelEntry[] = aliases
      .map((alias) => catalogEntry(alias, aliasMeta?.get(alias)))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    log.debug(
      { count: data.length, client: client?.name },
      "alias catalog served",
    );

    const list: ModelList = { object: "list", data };
    return new Response(JSON.stringify(list), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

/**
 * `GET /llm/v1/models/:alias` — single-entry retrieval of exactly the list's
 * item, byte-for-byte, with the dispatch's 404-then-403 order (ADR-008):
 * existence and permission are different answers, so an unknown alias never
 * masquerades as a forbidden one. Entirely in-memory.
 */
export function handleModelEntry(
  table: RoutingTable,
  logger: pino.Logger,
  metadata?: ModelsMetadataSource,
): Handler<GatewayEnv> {
  const log = logger.child({ component: "router" });

  return async (c) => {
    // `?? ""`: Hono's conservative typing — a matched route always carries the
    // segment, and an empty alias fails the exact table lookup into the 404 path.
    const alias = c.req.param("alias") ?? "";

    if (table.routes(alias) === null) {
      return modelNotFoundResponse(alias);
    }
    if (!clientMayUse(c.get("client"), alias)) {
      return modelForbiddenResponse(alias);
    }

    const entry = catalogEntry(alias, currentAliasMetadata(metadata)?.get(alias));
    log.debug({ alias, client: c.get("client")?.name }, "alias catalog entry served");
    return new Response(JSON.stringify(entry), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

/**
 * The alias metadata rebuilt from the store's current slice — shared by the
 * list and single-entry handlers so both project identically. Pure fold: no
 * upstream contact. The models block may be a provider (runtime CRUD
 * deployments resolve it per request, ADR-012) or the startup snapshot
 * (plain array deployments). Undefined (no store wired) → the handlers
 * behave exactly as before metadata existed.
 */
function currentAliasMetadata(metadata?: ModelsMetadataSource): ReadonlyMap<string, AliasMetadata> | undefined {
  return metadata === undefined
    ? undefined
    : buildAliasMetadata(
        typeof metadata.models === "function" ? metadata.models() : metadata.models,
        metadata.store,
      );
}

/** One catalog entry: the four base OpenAI keys plus the metadata projection. */
function catalogEntry(alias: string, meta: AliasMetadata | undefined): ModelEntry {
  const entry: ModelEntry = {
    id: alias,
    object: "model",
    created: PROCESS_STARTED_AT,
    owned_by: OWNED_BY,
  };
  applyAliasMetadata(entry, meta);
  return entry;
}

/**
 * Projects one alias's aggregated metadata onto its catalog entry, in place,
 * after the four base keys so the JSON serialization order is stable. The
 * wire shapes mirror the c0wrk aggregator listing form the detector chain
 * reads back (`src/gateway/modelmetadata.ts`): `limit` only when the context
 * window is known (context > 0; output 0 == undeclared), and
 * `capabilities` + `modalities` only together, only on the full four-flag
 * declaration the builder's strict AND guarantees. Unknown dimensions add
 * nothing — an entry without metadata stays exactly the bare OpenAI entry.
 */
function applyAliasMetadata(entry: ModelEntry, meta: AliasMetadata | undefined): void {
  if (meta === undefined) {
    return;
  }
  if (meta.contextWindow !== undefined && meta.contextWindow > 0) {
    entry.limit = { context: meta.contextWindow, output: meta.outputLimit ?? 0 };
  }
  if (meta.capabilities !== undefined) {
    entry.capabilities = {
      tools: { supported: meta.capabilities.toolCall },
      reasoning: { supported: meta.capabilities.reasoning },
      temperature: meta.capabilities.temperature,
    };
    entry.modalities = { input: meta.capabilities.attachment ? ["text", "image/png"] : ["text"] };
  }
}
