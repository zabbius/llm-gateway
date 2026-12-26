/**
 * The canonical OpenAI method table (ADR-018,
 * specs/decisions/018-full-openai-method-surface.md): every OpenAI-protocol
 * method the gateway exposes on the LLM surface, described once — path and
 * verb — so the client routes, the completion dispatch and the upstream
 * contract meet through this one table instead of drifting route lists.
 *
 * The table's `path` is the shared relative path of both pipeline legs: the
 * client surface mounts it under `/llm/v1` (ADR-005's LLM namespace mirrors
 * the upstream `/v1`), and the upstream leg appends it to the entry's
 * `baseUrl` (which already carries `/v1`) as the `ProxyRequest.path`. The
 * provider-native model travels inside the request body — never in the URL
 * path — for every entry.
 *
 * Surface (ADR-018 as adopted): the completion pair only — `chat/completions`
 * and `completions`, both JSON bodies carrying a `model` field the dispatch
 * resolves and rewrites. `GET /llm/v1/models` and `GET /llm/v1/models/{alias}`
 * are catalog reads served from the alias table, deliberately not table
 * entries (ADR-018 D7). Nothing outside this table is routed: a foreign path
 * answers the envelope 404 like any unknown surface path.
 *
 * This module imports nothing: it is shared vocabulary of the upstreams
 * domain, importable from the HTTP layer, the dispatch and the upstream
 * contract alike without layering violations (dependencies point downward,
 * specs/architecture/layers.md).
 */

/**
 * The HTTP verbs of the OpenAI client surface, as the table serves them
 * today. A future non-POST method (a management verb, a catalog write)
 * extends this set and the table entries with it — not the ProxyRequest
 * contract again.
 */
export const OPENAI_HTTP_METHODS = ["POST"] as const;

/** One HTTP verb of the OpenAI client surface. */
export type OpenAiHttpMethod = (typeof OPENAI_HTTP_METHODS)[number];

/** One OpenAI method of the canonical surface, as the table declares it. */
export interface OpenAiMethod {
  /**
   * The shared relative path of the client route (under `/llm/v1`) and the
   * upstream leg (appended to `baseUrl`): `"chat/completions"`, … — no
   * leading slash, never carrying the model.
   */
  readonly path: string;
  /** The HTTP verb of the client route and the upstream call alike. */
  readonly httpMethod: OpenAiHttpMethod;
}

/**
 * The canonical method set — the completion pair of ADR-018. Frozen: the
 * surface is configuration-shaped fact, not mutable state. Every entry is
 * model-scoped by construction (the dispatch resolves and rewrites
 * `body.model`; ADR-018 D4).
 */
export const OPENAI_METHODS: readonly OpenAiMethod[] = Object.freeze(
  (
    [
      { path: "chat/completions", httpMethod: "POST" },
      { path: "completions", httpMethod: "POST" },
    ] as OpenAiMethod[]
  ).map((method) => Object.freeze(method)),
);

/**
 * Resolve a table entry by its path and verb — the lookup the client route
 * mount and the dispatch use to classify an incoming call. Paths are unique
 * across the table; an unknown pair answers `undefined` (the caller answers
 * the envelope 404 — nothing outside the table is routed, ADR-018 D2).
 */
export function findOpenAiMethod(
  path: string,
  httpMethod: OpenAiHttpMethod,
): OpenAiMethod | undefined {
  const method = OPENAI_METHODS.find((entry) => entry.path === path);
  if (method === undefined || method.httpMethod !== httpMethod) return undefined;
  return method;
}
