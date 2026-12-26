/**
/** The Hono app — HTTP concerns only (specs/architecture/layers.md). The
 *  middleware chain is the request lifecycle's first stages
 *  (specs/architecture/data-flow.md): auth (ADR-007, two gates), request
 *  logging, error mapping (the single exception->envelope place). Route
 *  mounting: the LLM surface GET /llm/v1/models, /llm/v1/models/:alias and
 *  the canonical table's completion pair (ADR-019), the management surface
 *  (/api — ADR-005/007/010/013/017, the CRUD blocks mounted only when the
 *  runtime store is wired), the ungated /docs namespace (ADR-012) and the
 *  /ui SPA namespace (ADR-005). Surfaces and gates in full:
 *  specs/contracts/client-gateway.md, specs/contracts/gateway-management.md.
 */
import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type pino from "pino";
import { type UpstreamRegistry, type GatewayEnv, createRebuildableRoutingTable } from "../gateway/router.ts";
import { createSessionDirectory } from "../gateway/session-directory.ts";
import type { RedactedGatewayConfig } from "../config/redact.ts";
import type { AuthConfig, ClientConfig, ModelConfig } from "../config/schema.ts";
import type { ConfigStore } from "../config/store.ts";
import { MetadataStore } from "../gateway/metastore.ts";
import { handleModelEntry, handleModels } from "./handlers/models.ts";
import { handleStatus } from "./handlers/status.ts";
import { handleUpstreamModels } from "./handlers/upstream-models.ts";
import { handleTlsFingerprint } from "./handlers/tls-fingerprint.ts";
import { upstreamManagementHandlers } from "./handlers/upstreams.ts";
import { modelAliasManagementHandlers } from "./handlers/model-aliases.ts";
import { clientManagementHandlers } from "./handlers/clients.ts";
import {
  type SleepFn,
  handleChatCompletions,
  handleCompletions,
} from "./handlers/completions.ts";
import { createAuthGate } from "./auth.ts";
import { createClientAuthGate } from "./client-auth.ts";
import { notFoundResponse, upstreamErrorResponse } from "./errors.ts";
import { SWAGGER_UI_HTML } from "./docs-shell.ts";

/** Frontend build output served under /ui when present (specs/domains/frontend.md). */
export const WEB_DIST_DIR = "web/dist";

/**
/** The generated OpenAPI document served statically at /docs/openapi.json —
 *  written by `bun run apidocs` (ADR-012). The string mirrors
 *  OPENAPI_ARTIFACT_PATH in generate-openapi.ts; the openapi.test.ts sync
 *  guard asserts the two stay equal. Injectable for tests.
 */
export const OPENAPI_DOC_PATH = "dist/openapi.json";

/** Injectable app knobs — tests point `webDistDir` at a fixture dir. */
export interface UiServingOptions {
  /** Frontend build output directory; defaults to WEB_DIST_DIR. */
  webDistDir?: string;
  /**
/** Defaults to OPENAPI_DOC_PATH; tests point it at a fixture artifact — a
 *  missing file answers the envelope 404 with the regenerate hint.
 */
  openApiDocPath?: string;
  /**
/** The validated `auth` block (real values — ADR-007): the only path by which
 *  the password hash reaches this layer. Absent or disabled → no gate.
 */
  auth?: AuthConfig;
  /**
/** The validated `clients` block (ADR-007): the only path by which a client
 *  apiKey reaches this layer. Absent/empty mounts no gate — unless the
 *  runtime store is wired (ADR-013: fail-closed empty registry).
 */
  clients?: ClientConfig[];
  /**
/** The validated `models` block (ADR-008): the alias table the routing layer
 *  resolves against. Carries no secrets.
 */
  models?: ModelConfig[];
  /**
/** The per-upstream model-metadata store (specs/domains/routing.md): built
 *  and seeded by the entry point; handlers fold its *current* slice per
 *  request. Carries no secrets.
 */
  metadataStore?: MetadataStore;
  /**
/** The runtime configuration store (ADR-013 D1): present → the management CRUD
 *  mounts; the store's real credential values never cross into this layer
 *  (reads go through the redacted view).
 */
  configStore?: ConfigStore;
  /**
/** The management CRUD's blocking-probe budget (ADR-013 D8); defaults to the
 *  upstream domain's startup budget (10 s). Injectable for tests.
 */
  probeBudgetMs?: number;
  /**
/** The pause injection between repeat routing passes (ADR-021): tests
 *  substitute a recording fake so the `intervalMs` pause is asserted rather
 *  than awaited.
 */
  sleep?: SleepFn;
}

/** Build the gateway app: routes mounted, middleware ordered, errors mapped.
 * `configuration` is the redacted config view the entry point built
 * (src/config/redact.ts) — the raw config never reaches this layer. */
export function createApp(
  registry: UpstreamRegistry,
  logger: pino.Logger,
  configuration: RedactedGatewayConfig,
  options: UiServingOptions = {},
): Hono<GatewayEnv> {
  const webDistDir = options.webDistDir ?? WEB_DIST_DIR;
  const openApiDocPath = options.openApiDocPath ?? OPENAPI_DOC_PATH;
  const log = logger.child({ component: "http" });
  const app = new Hono<GatewayEnv>();
  // Built from the validated models block + the registry (ADR-008), through
  // the rebuildable holder — a runtime models mutation swaps a fresh build
  // in without a restart (ADR-013 D9).
  const routingRef = createRebuildableRoutingTable(options.models ?? [], registry, {
    logger: logger.child({ component: "router" }),
  });
  const routing = routingRef.table;

  // The derived-session directory (ADR-024): content-derived conversation
  // turns resolve to stable minted session ids here, before the table is
  // consulted. Created beside — not inside — the rebuildable holder: a
  // runtime models rebuild resets the balancer's route bindings (ADR-013 D9)
  // but keeps every session id, so a dialog never loses its identity.
  const sessionDirectory = createSessionDirectory({
    idleTtlMs: configuration.affinity.sessionIdleSeconds * 1000,
  });

  // [1] AUTH — the stage marker runs before routing; its trace line names
  // every mounted gate (specs/domains/observability.md).
  const clientsConfig = options.clients;
  // Generalized client-gate mounting (ADR-013 D2): the store wires the gate
  // even with an empty clients registry (fail-closed).
  const clientGateMounted =
    options.configStore !== undefined || (clientsConfig !== undefined && clientsConfig.length > 0);
  const stageGates: string[] = [];
  if (options.auth?.enabled === true) stageGates.push("session gate mounted (ADR-007)");
  if (clientGateMounted) stageGates.push("client Bearer gate mounted (ADR-007)");
  const authStageMessage =
    stageGates.length > 0
      ? `auth stage — ${stageGates.join("; ")}`
      : "auth stage — no-op placeholder (no auth block, no clients)";
  app.use("*", async (c, next) => {
    // Per-request correlation id — an id only, never credential or payload
    // (specs/domains/observability.md).
    const requestId = crypto.randomUUID();
    c.set("requestId", requestId);
    log.trace(
      { method: c.req.method, path: c.req.path, requestId },
      authStageMessage,
    );
    await next();
  });

  // [2] Request logging — one line per handled request, after the chain
  // produced its response. upstreamId is set by dispatch handlers via the
  // GatewayEnv binding; unset for non-dispatching routes.
  app.use("*", async (c, next) => {
    const startedAt = performance.now();
    await next();
    const durationMs = Math.round((performance.now() - startedAt) * 1000) / 1000;
    log.debug(
      {
        requestId: c.get("requestId"),
        method: c.req.method,
        path: c.req.path,
        upstreamId: c.get("upstreamId"),
        status: c.res.status,
        durationMs,
      },
      "request handled",
    );
  });

  // [1b] AUTH GATE (ADR-007): when enabled, /api/* requires the session
  // cookie (login/logout excepted); /llm/v1, /ui and / are not this gate's
  // surface. With auth off nothing mounts and the endpoints do not exist.
  const authConfig = options.auth;
  if (authConfig?.enabled === true) {
    const gate = createAuthGate(
      {
        // unreachable fallbacks — the schema requires both when enabled (A7)
        user: authConfig.user ?? "",
        passwordHash: authConfig.passwordHash ?? "",
        secureCookies: configuration.server.tls?.enabled === true,
        maxBodyBytes: configuration.server.maxRequestBodyBytes,
      },
      logger,
    );
    app.post("/api/login", gate.login);
    app.post("/api/logout", gate.logout);
    app.use("/api/*", gate.middleware);
  }

  // [1c] CLIENT AUTH GATE (ADR-007): every /llm/v1/* request requires a
  // Bearer key matching one configured client — answered before routing,
  // before any body read. Mounts on a non-empty `clients` block or whenever
  // the runtime store is wired (ADR-013 D2). The instance is retained: the
  // [4f] clients CRUD hot-applies every mutation into it.
  const clientAuthGate =
    options.configStore !== undefined || (clientsConfig !== undefined && clientsConfig.length > 0)
      ? createClientAuthGate(
          // the store is the source of truth once wired; else the config slice
          (options.configStore !== undefined ? options.configStore.clients : clientsConfig) ?? [],
          logger,
        )
      : undefined;
  if (clientAuthGate !== undefined) {
    app.use("/llm/v1/*", clientAuthGate.middleware);
  }

  // [3] Error mapping — the single place a thrown error becomes an HTTP
  // status (specs/architecture/layers.md): every uncaught failure maps to
  // the 502 upstream_error envelope; the internal text is logged, never
  // leaked to the client.
  app.onError((error, c) => {
    const reason = error instanceof Error ? error.message : String(error);
    log.error(
      { method: c.req.method, path: c.req.path, reason },
      "unhandled error — mapping to 502 upstream_error envelope",
    );
    return upstreamErrorResponse("The gateway failed to process the request.");
  });

  // [4] Routes — the /llm/v1 namespace (ADR-005), no /v1 aliases. The
  // catalog is client-scoped and folds the metadata store's current slice
  // (specs/domains/routing.md) — never an upstream contact. Hoisted const:
  // the CRUD mounts below close over it.
  const runtimeStore = options.configStore;
  const aliasMetadata =
    options.metadataStore === undefined
      ? undefined
      : {
  // With the runtime store wired, fold the store's *current* models into the
  // aliasMetadata slice used by the catalog handlers.
          models: runtimeStore !== undefined ? () => runtimeStore.config.models ?? [] : options.models ?? [],
          store: options.metadataStore,
        };
  app.get(
    "/llm/v1/models",
    handleModels(routing, logger, aliasMetadata),
  );
  // Single-entry retrieval: 404 model_not_found unknown, 403 ACL-denied
  // (existence ≠ permission, ADR-008) — always from memory.
  app.get(
    "/llm/v1/models/:alias",
    handleModelEntry(routing, logger, aliasMetadata),
  );
  // The canonical table's whole POST surface (ADR-019): the completion pair
  // through the shared dispatch; bodies read under the configured cap.
  app.post(
    "/llm/v1/chat/completions",
    handleChatCompletions(
      routing,
      logger,
      configuration.server.maxRequestBodyBytes,
      sessionDirectory,
      configuration.affinity.continuationWindowMessages,
      options.sleep,
    ),
  );
  app.post(
    "/llm/v1/completions",
    handleCompletions(
      routing,
      logger,
      configuration.server.maxRequestBodyBytes,
      sessionDirectory,
      configuration.affinity.continuationWindowMessages,
      options.sleep,
    ),
  );

  // [4b] Management surface (specs/contracts/gateway-management.md) — mounted
  // before static serving, so the SPA can never shadow an /api route.
  app.get(
    "/api/status",
    handleStatus(authConfig?.enabled === true),
  );
  // The management metadata slices share one store; tests without options
  // get a private empty one (the option's documented fallback).
  const discoveryStore = options.metadataStore ?? new MetadataStore();
  app.get(
    "/api/upstreams/:id/models",
    handleUpstreamModels(registry, discoveryStore, logger),
  );
  // POST /api/tls-fingerprint (ADR-017): a bare handshake answers the SPKI
  // pin — no HTTP request, no credentials, direct connection only.
  app.post(
    "/api/tls-fingerprint",
    handleTlsFingerprint(logger, configuration.server.maxRequestBodyBytes),
  );

  // [4d] Management CRUD (ADR-013) — mounted only when the store is wired:
  // validate → persist → apply (D1), then hot-apply (construct, probe,
  // registry swap, metadata seed/clear); redacted reads only (D7).
  if (options.configStore !== undefined) {
    const upstreamApi = upstreamManagementHandlers({
      store: options.configStore,
      registry,
      metadata: discoveryStore,
      logger,
      maxBodyBytes: configuration.server.maxRequestBodyBytes,
      ...(options.probeBudgetMs !== undefined ? { probeBudgetMs: options.probeBudgetMs } : {}),
    });
    app.get("/api/upstreams", upstreamApi.list);
    app.post("/api/upstreams", upstreamApi.create);
    app.get("/api/upstreams/:id", upstreamApi.get);
    app.put("/api/upstreams/:id", upstreamApi.update);
    app.delete("/api/upstreams/:id", upstreamApi.remove);
  }

  // [4e] Management CRUD — the models collection (ADR-013): validate →
  // persist → apply (D1) then the routing-table rebuild, atomically swapped.
  // DELETE refuses a referenced alias with the 409 resource_in_use envelope.
  if (runtimeStore !== undefined) {
    const modelsApi = modelAliasManagementHandlers({
      store: runtimeStore,
      routing: routingRef,
      metadata: discoveryStore,
      logger,
      maxBodyBytes: configuration.server.maxRequestBodyBytes,
    });
    app.get("/api/models", modelsApi.list);
    app.post("/api/models", modelsApi.create);
    app.get("/api/models/:alias", modelsApi.get);
    app.put("/api/models/:alias", modelsApi.update);
    app.delete("/api/models/:alias", modelsApi.remove);
  }

  // [4f] Management CRUD — the clients collection (ADR-013): validate →
  // persist → apply (D1), then the [1c] gate's digest registry hot-applies —
  // the next /llm/v1 request already sees the change, no restart (D2). The
  // gate is always defined when this block is — the contrary is a wiring bug.
  if (runtimeStore !== undefined) {
    if (clientAuthGate === undefined) {
      throw new Error("the client auth gate must be mounted whenever the config store is wired — wiring bug");
    }
    const clientsApi = clientManagementHandlers({
      store: runtimeStore,
      gate: clientAuthGate,
      logger,
      maxBodyBytes: configuration.server.maxRequestBodyBytes,
    });
    app.get("/api/clients", clientsApi.list);
    app.post("/api/clients", clientsApi.create);
    app.get("/api/clients/:name", clientsApi.get);
    app.put("/api/clients/:name", clientsApi.update);
    app.delete("/api/clients/:name", clientsApi.remove);
  }

  // [4c] Docs namespace (ADR-012) — mounted after the routes it documents,
  // outside every gate prefix (SECURITY.md no-gate rationale). The artifact
  // is generated at build time; the server never generates.
  app.get("/docs/openapi.json", async (c) => {
    try {
      const artifact = await readFile(openApiDocPath, "utf8");
      return c.json(JSON.parse(artifact) as Record<string, unknown>);
    } catch {
      return notFoundResponse(
        "The OpenAPI document is not generated yet — run `bun run apidocs` to write dist/openapi.json.",
      );
    }
  });
  app.get("/docs", (c) => c.html(SWAGGER_UI_HTML));

  // [5] UI namespace (ADR-005) — root redirect -> static file -> SPA
  // fallback -> envelope. The redirect never depends on the build output;
  // mounted after the API routes so /llm and /api always win.
  app.get("/", (c) => c.redirect("/ui", 302));
  if (existsSync(webDistDir)) {
    // /ui/* static: the mount prefix is rewritten away (the dist root is
    // not nested under /ui); unknown files fall through via next().
    app.use("/ui/*", serveStatic({
      root: webDistDir,
      rewriteRequestPath: (path) => path.replace(/^\/ui/, "") || "/",
    }));
    // SPA fallback (ADR-005): React owns everything beyond /ui, so deep
    // links are client-side URLs. The HTML surface answers plain-text
    // 404/500 — no upstream involved, no envelope.
    app.on(["GET", "HEAD"], "/ui/*", async () => {
      try {
        const html = await readFile(join(webDistDir, "index.html"), "utf8");
        return new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        const status = code === "ENOENT" ? 404 : 500;
        return new Response(`SPA document unavailable (HTTP ${status})\n`, {
          status,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
    });
  }

  // Every gateway-generated error uses the OpenAI envelope — including
  // unmatched routes (specs/contracts/client-gateway.md rules).
  app.notFound((c) => notFoundResponse(`Route not found: ${c.req.method} ${c.req.path}`));

  return app;
}
