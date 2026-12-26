/**
 * `GET /api/upstreams/:id/models` — the operator-triggered live listing
 * (ADR-009, specs/contracts/gateway-management.md): one `listModels()` call
 * on the named upstream within the startup probe budget — never the forward
 * budget, so an operator refresh stays snappy; entries are sorted ascending
 * by `id` here, after the fetch. `?discover=1` swaps the upstream's metadata
 * slice wholesale before the answer (an empty listing is a fact); a failure
 * or expired budget leaves the last good slice serving (retain-last-good)
 * and answers this endpoint's `502` envelope. Plain `GET` behind the ADR-007
 * session gate, no exemption; no answer carries credential material.
 */
import type pino from "pino";
import type { Handler } from "hono";
import type { UpstreamRegistry } from "../../upstreams/registry.ts";
import type { GatewayEnv } from "../../gateway/router.ts";
import type { MetadataStore } from "../../gateway/metastore.ts";
import { notFoundResponse, upstreamErrorResponse } from "../errors.ts";

/**
 * The live-listing budget: the upstream domain's startup probe budget
 * (`CONNECT_PROBE_TIMEOUT_MS`, upstreams/openai-compatible/index.ts), restated
 * here because the HTTP layer names no concrete upstream module
 * (specs/architecture/layers.md invariant 2). `listModels()` itself carries
 * the longer forward budget internally; this race bounds the operator-facing
 * answer on top of it.
 */
export const UPSTREAM_MODELS_TIMEOUT_MS = 10_000;

export function handleUpstreamModels(
  registry: UpstreamRegistry,
  metadata: MetadataStore,
  logger: pino.Logger,
  timeoutMs: number = UPSTREAM_MODELS_TIMEOUT_MS,
): Handler<GatewayEnv> {
  const log = logger.child({ component: "http" });

  return async (c) => {
    // `?? ""`: Hono's conservative typing — a matched route always carries the
    // segment, and an empty id fails the exact lookup into the 404 path.
    const id = c.req.param("id") ?? "";
    const upstream = registry.find(id);
    if (upstream === undefined) {
      // Unknown id: answered before any upstream contact — the 404 envelope
      // (gateway-management.md Error Propagation), not the model-specific
      // `model_not_found` shape (this is an upstream id, not a model id).
      return notFoundResponse(`Upstream '${id}' is not configured`);
    }
    c.set("upstreamId", upstream.id);

    // `?discover=1` (ADR-009): the fetched catalog swaps the metadata slice
    // before the answer. Any other value — the pure ADR-009 read.
    const discover = c.req.query("discover") === "1";

    // The probe-budget race: the answer must arrive within the budget or the
    // operator gets the 502 envelope — the underlying listModels() fetch (its
    // own forward budget) is simply abandoned, not awaited.
    let timedOut = false;
    let disarmBudget: (() => void) | undefined;
    const budget = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("probe budget expired"));
      }, timeoutMs);
      timer.unref();
      disarmBudget = () => clearTimeout(timer);
    });

    try {
      const models = await Promise.race([upstream.listModels(), budget]);
      disarmBudget?.();

      // The operator-facing contract (gateway-management.md): the answer's
      // `models` are ascending by `id` — a plain codepoint comparison, not
      // locale-aware (deterministic across environments). The provider's
      // fetch order is not otherwise touched; the sort works on a copy.
      const ordered = [...models].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      if (discover) {
        // The wholesale swap — a successful listing replaces the slice
        // atomically (the store freezes its own copy), an empty listing
        // included ("provider lists zero models" is a fact, ADR-009).
        metadata.set(upstream.id, ordered);
        log.info(
          { upstreamId: upstream.id, count: models.length },
          "live listing with discover=1 — metadata slice swapped",
        );
      }

      log.debug({ upstreamId: upstream.id, count: models.length }, "live model list fetched");
      const body = JSON.stringify({ upstream: upstream.id, models: ordered, fetchedAt: new Date().toISOString() });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    } catch (error) {
      disarmBudget?.();
      // A failed live listing is an expected outcome (a degraded upstream is
      // exactly what an operator probes for): logged at warn — never thrown
      // into the app's error middleware — and answered as the contract's 502
      // envelope (ADR-009). With `discover=1` the store is untouched here —
      // retain-last-good keeps the last good snapshot serving (ADR-009).
      // The reason is the upstream interface's log-safe
      // rejection fact (upstream-contract.md): no credential material.
      const reason = timedOut
        ? `no answer within the probe budget (${timeoutMs}ms)`
        : error instanceof Error
          ? error.message
          : String(error);
      log.warn(
        { upstreamId: upstream.id, timedOut, reason },
        "live model list failed — answering upstream_error envelope",
      );
      return upstreamErrorResponse(`upstream "${upstream.id}" model list failed: ${reason}`);
    }
  };
}
