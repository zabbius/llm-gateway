/**
 * The canonical OpenAI method table (ADR-019,
 * specs/decisions/full-openai-method-surface.md): every OpenAI-protocol
 * method the gateway exposes on the LLM surface, described once — path, verb,
 * body kind, model scoping — so the client routes, the completion dispatch
 * and the upstream contract meet through this one table instead of drifting
 * route lists.
 *
 * The table's `path` is the shared relative path of both pipeline legs: the
 * client surface mounts it under `/llm/v1` (ADR-005's LLM namespace mirrors
 * the upstream `/v1`), and the upstream leg appends it to the entry's
 * `baseUrl` (which already carries `/v1`) as the `ProxyRequest.path`. The
 * provider-native model travels inside the request body — never in the URL
 * path — for every entry.
 *
 * Method groups (ADR-019): group A — JSON text/classification methods;
 * group B — image methods; group D — audio methods. Group C (file
 * management, fine-tuning, batches) is deliberately deferred and absent:
 * nothing outside this table is routed, so a group-C path answers the
 * envelope 404 like any unknown surface path.
 *
 * This module imports nothing: it is shared vocabulary of the upstreams
 * domain, importable from the HTTP layer, the dispatch and the upstream
 * contract alike without layering violations (dependencies point downward,
 * specs/architecture/layers.md).
 */

/**
 * The full OpenAI client-surface verb union. The adopted method set is POST
 * only today; the union is the whole OpenAI verb space so a deferred method
 * (a future `GET`/`DELETE` management method) extends the table, not the
 * `ProxyRequest` contract again (ADR-019).
 */
export const OPENAI_HTTP_METHODS = ["GET", "POST", "PUT", "DELETE"] as const;

/** One HTTP verb of the OpenAI client surface. */
export type OpenAiHttpMethod = (typeof OPENAI_HTTP_METHODS)[number];

/**
 * Request body kind of one method: a JSON document (`application/json`,
 * relayed through the dispatch's read-rewrite-re-serialize path) or a
 * multipart form (`multipart/form-data`, buffered under the request-body
 * cap with the `model` part rewritten per failover attempt — ADR-019 D6).
 */
export type OpenAiBodyKind = "json" | "multipart";

/** One OpenAI method of the canonical surface, as the table declares it. */
export interface OpenAiMethod {
  /**
   * The shared relative path of the client route (under `/llm/v1`) and the
   * upstream leg (appended to `baseUrl`): `"chat/completions"`, `"embeddings"`,
   * `"audio/transcriptions"`, … — no leading slash, never carrying the model.
   */
  readonly path: string;
  /** The HTTP verb of the client route and the upstream call alike. */
  readonly httpMethod: OpenAiHttpMethod;
  /** Whether the request body is a JSON document or a multipart form. */
  readonly bodyKind: OpenAiBodyKind;
  /**
   * Whether the request carries a `model` field the dispatch must resolve
   * against the alias table (per-client ACL, balancing, affinity) and rewrite
   * to the selected route's provider-native model. Every adopted method is
   * model-scoped — each request schema carries `model`, required or optional
   * with a provider default (ADR-019 D4). `false` exists for the deferred
   * non-model methods (catalog reads, group C management objects) and stays
   * unused by the adopted set.
   */
  readonly modelScoped: boolean;
}

/**
 * The canonical method set — exactly the groups A+B+D of ADR-019, twelve
 * methods (group A's six JSON methods, group B's three image methods, group
 * D's three audio methods). Group C (files, fine-tuning, batches) is
 * deferred; per-upstream capability declaration is deferred (an upstream
 * lacking a method answers its own 4xx, relayed unchanged). Frozen: the
 * surface is configuration-shaped fact, not mutable state.
 */
export const OPENAI_METHODS: readonly OpenAiMethod[] = Object.freeze(
  (
    [
      // Group A — JSON text and classification methods.
      { path: "chat/completions", httpMethod: "POST", bodyKind: "json", modelScoped: true },
      { path: "completions", httpMethod: "POST", bodyKind: "json", modelScoped: true },
      { path: "embeddings", httpMethod: "POST", bodyKind: "json", modelScoped: true },
      { path: "moderations", httpMethod: "POST", bodyKind: "json", modelScoped: true },
      { path: "responses", httpMethod: "POST", bodyKind: "json", modelScoped: true },
      { path: "reasoning", httpMethod: "POST", bodyKind: "json", modelScoped: true },

      // Group B — image methods (generation JSON; edits/variations multipart).
      { path: "images/generations", httpMethod: "POST", bodyKind: "json", modelScoped: true },
      { path: "images/edits", httpMethod: "POST", bodyKind: "multipart", modelScoped: true },
      { path: "images/variations", httpMethod: "POST", bodyKind: "multipart", modelScoped: true },

      // Group D — audio methods (speech JSON; transcriptions/translations multipart).
      { path: "audio/speech", httpMethod: "POST", bodyKind: "json", modelScoped: true },
      { path: "audio/transcriptions", httpMethod: "POST", bodyKind: "multipart", modelScoped: true },
      { path: "audio/translations", httpMethod: "POST", bodyKind: "multipart", modelScoped: true },
    ] as OpenAiMethod[]
  ).map((method) => Object.freeze(method)),
);

/**
 * Resolve a table entry by its path and verb — the lookup the client route
 * mount and the dispatch use to classify an incoming call. Paths are unique
 * across the table, so the verb check guards only the deferred non-POST
 * future; an unknown pair answers `undefined` (the caller answers the
 * envelope 404 — nothing outside the table is routed, ADR-019 D2).
 */
export function findOpenAiMethod(
  path: string,
  httpMethod: OpenAiHttpMethod,
): OpenAiMethod | undefined {
  const method = OPENAI_METHODS.find((entry) => entry.path === path);
  if (method === undefined || method.httpMethod !== httpMethod) return undefined;
  return method;
}
