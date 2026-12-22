/**
 * The process entry point (specs/architecture/layers.md): the single place
 * that reads the config file, names concrete upstream classes, wires the
 * registry, builds the Hono app, and starts the listener. It constructs and
 * starts — it never serves requests itself.
 *
 * Startup order is fixed (specs/architecture/data-flow.md): config →
 * upstreams → registry → route inventory → app → listen. The registry's
 * `create()` awaits every upstream's `connect()` probe before resolving, so
 * the listener never accepts traffic before the registry is populated and
 * every probe has finished (ok or logged). A failed probe is a warning naming
 * the upstream's (type, id) — never fatal; the route inventory cross-check
 * that follows (specs/domains/routing.md) likewise only warns — every
 * startup finding here is data, never an abort.
 *
 * Failure reporting: an invalid config has already been fully reported to
 * stderr (one error line per problem, via src/config/load.ts) by the time
 * `loadConfigOrExit` exits with code 1 — before any port is bound. A missing
 * or unreadable TLS certificate/key file and a bind failure (port taken) are
 * logged and exit non-zero as well — also before any port is bound.
 *
 * Startup logging (specs/domains/observability.md, security-model.md
 * invariant 7): config loaded (path + upstream id/type pairs), per-upstream
 * probe results, listening address (with the fact of TLS — never the PEM
 * contents), shutdown. The raw config and key material are never logged.
 *
 * Shutdown (SIGINT/SIGTERM in production, `GatewayHandles.stop()` in tests
 * and embedding) runs in a fixed order too: the registry disposes every
 * upstream first — in config order, each instance's optional `dispose()` —
 * so a resource owned beyond a request (a `socks5://` proxy's bridge
 * listener, ADR-015) never outlives the gateway; only then does the
 * listener stop, aborting in-flight connections.
 */
import { loadConfigOrExit, resolveConfigPath } from "./config/load.ts";
import type { GatewayUpstreamModule, NormalizedGatewayConfig } from "./config/schema.ts";
import { redactedConfigView } from "./config/redact.ts";
import { ConfigStore } from "./config/store.ts";
import { UpstreamRegistry, type UpstreamFactories } from "./upstreams/registry.ts";
import type { UpstreamFactory } from "./upstreams/upstream.ts";
import { openaiCompatibleModule } from "../upstreams/openai-compatible/index.ts";
import { opencodeFreeModule } from "../upstreams/opencode-free/index.ts";
import { crossCheckRoutes } from "./gateway/crosscheck.ts";
import { MetadataStore } from "./gateway/metastore.ts";
import { createApp } from "./httpapi/app.ts";
import { createLogger } from "./logging/logger.ts";
import type { GatewayEnv } from "./gateway/router.ts";
import type { Hono } from "hono";
import type pino from "pino";

/** The concrete upstream module type the entry point's bundle carries (ADR-018). */
export type UpstreamModule = GatewayUpstreamModule<UpstreamFactory>;

/**
 * The production module bundle (ADR-018) — the ONLY place the shipped
 * plugin set is named. Each module arrives complete from its own type
 * folder (`{ type, descriptor, factory }`): the config grammar validates
 * through `descriptor`, the registry constructs through `factory`, and an
 * in-tree module is indistinguishable from one mounted from an external
 * submodule. A new upstream module adds its folder and exactly one entry
 * here; nothing else in the codebase ever sees a concrete class.
 */
export const UPSTREAM_MODULES: readonly UpstreamModule[] = [openaiCompatibleModule, opencodeFreeModule];

/** The bundle accessor production startup uses (ADR-018). */
export function defaultUpstreamModules(): readonly UpstreamModule[] {
  return UPSTREAM_MODULES;
}

/** The bundle's factories as the registry's `type` → factory map (ADR-018). */
export function upstreamFactoriesOf(modules: readonly UpstreamModule[]): UpstreamFactories {
  return Object.fromEntries(modules.map((module) => [module.type, module.factory])) as UpstreamFactories;
}

/** The listener handle returned by `Bun.serve` (kept as a type inference so
 * the annotation follows the installed Bun types). */
export type GatewayServer = ReturnType<typeof Bun.serve>;

/** A running gateway: the wired pieces plus the listener, and how to stop it. */
export interface GatewayHandles {
  readonly config: NormalizedGatewayConfig;
  /** The runtime configuration store (ADR-013): `config` reflects its state after any management mutation. */
  readonly configStore: ConfigStore;
  readonly registry: UpstreamRegistry;
  readonly app: Hono<GatewayEnv>;
  readonly server: GatewayServer;
  readonly logger: pino.Logger;
  /**
   * Stop the gateway: dispose every upstream (config order — an instance's
   * optional `dispose()` releases what it owns beyond a request, e.g. a
   * `socks5://` proxy's bridge listener), then close the listener, aborting
   * in-flight connections. The order is fixed: an owned resource never
   * outlives the listener (tests, shutdown).
   */
  stop(): void;
}

export interface StartGatewayOptions {
  /**
   * Overrides the config path (`LLM_GATEWAY_CONFIG` env var, else
   * `./config.json`) — used by tests and embedding.
   */
  configPath?: string;
  /**
   * Overrides the upstream module bundle (ADR-018) — tests inject a
   * bundle with their own descriptors; production startup never passes
   * this. The grammar validates upstream entries against the bundle's
   * descriptors, the registry constructs through its factories.
   */
  modules?: readonly UpstreamModule[];
  /**
   * Overrides the factory map the registry constructs instances through —
   * tests inject fake upstreams while keeping the default bundle's
   * descriptors; production startup never passes this.
   */
  factories?: UpstreamFactories;
}

/**
 * Parse a validated `listen` value ("host:port") into `Bun.serve` options.
 * A bracketed IPv6 literal ("[::1]:8080") unwraps to the bare address; plain
 * host labels and IPv4 contain no colon, so the last ":" always separates.
 */
export function parseListen(listen: string): { hostname: string; port: number } {
  const bracketed = /^\[(.+)\]:(\d+)$/.exec(listen);
  if (bracketed !== null) {
    const [, address = "", rawPort = ""] = bracketed;
    return { hostname: address, port: Number(rawPort) };
  }
  const separator = listen.lastIndexOf(":");
  return { hostname: listen.slice(0, separator), port: Number(listen.slice(separator + 1)) };
}

/**
 * Flush the buffered log destination, then exit — the final startup/shutdown
 * line must survive the exit (the logger's own destination is async).
 * The unref'd timer is a fallback: a stuck flush callback must never hang a
 * shutdown.
 */
function flushAndExit(logger: pino.Logger, code: number): void {
  logger.flush(() => process.exit(code));
  setTimeout(() => process.exit(code), 250).unref();
}

/**
 * Read one PEM file for the TLS listener (certificate or key) — its contents,
 * not its path: Bun's `tls.cert` / `tls.key` expect the PEM text. Runs before
 * the port is bound, so a missing or unreadable file is a fatal startup
 * error: one clear stderr line (path + reason; the path is not secret, the
 * file's contents never are) and exit code 1.
 */
async function readTlsFileOrExit(
  logger: pino.Logger,
  kind: "certificate" | "key",
  path: string,
): Promise<string> {
  try {
    return await Bun.file(path).text();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.error({ path, reason }, `tls ${kind} file not found/readable: ${path} — exiting`);
    flushAndExit(logger, 1);
    // flushAndExit exits the process within milliseconds; this only satisfies
    // control-flow analysis — and keeps a stuck flush a loud crash, not a hang.
    throw new Error(`tls ${kind} file not found/readable: ${path}: ${reason}`);
  }
}

/**
 * Wire and start the gateway: config → upstreams → registry (probes inside) →
 * app → listen. Returns the running handles; the listener accepts traffic
 * only after every probe has finished (ok or logged). Exits the process with
 * code 1 when the config is invalid (every problem already on stderr) or
 * when the configured address cannot be bound.
 */
export async function startGateway(options: StartGatewayOptions = {}): Promise<GatewayHandles> {
  // [1][2] Load + validate against the injected module bundle (ADR-018).
  // `loadConfigOrExit` reports every problem (one error line each, sync
  // stderr) and exits 1 before anything is bound.
  const modules = options.modules ?? defaultUpstreamModules();
  const configPath = options.configPath ?? resolveConfigPath();
  const config = loadConfigOrExit({ path: configPath, modules });
  const logger = createLogger(config.logLevel);

  // Startup log: the config path and the upstream inventory as (id, type)
  // pairs only — never the raw config, never key material
  // (specs/architecture/security-model.md invariant 7).
  logger.info(
    {
      configPath,
      upstreams: config.upstreams.map(({ id, type }) => ({ id, type })),
    },
    `config loaded — ${config.upstreams.length} upstream(s)`,
  );

  // [3][4][6] Construct one upstream per entry through the bundle's factory
  // map, register them, and run the connect() probes — sequentially, in
  // config order; probe failures warn and do not abort (registry.create
  // resolves only once every probe finished).
  const registry = await UpstreamRegistry.create(
    config.upstreams,
    options.factories ?? upstreamFactoriesOf(modules),
    logger,
  );

  // [4c] Discovery at start (specs/domains/routing.md "Alias metadata"): the
  // ok startup probes' retained catalogs seed the metadata store as each
  // upstream's initial snapshot; failed probes — and ok probes that retained
  // no catalog — seed nothing. The store is later refreshed only by explicit
  // discoveries; request handling reads it, never writes it, and no request
  // ever contacts an upstream through it. A failed probe contributes
  // nothing, so the store starts empty for that upstream (retain-last-good
  // has nothing to retain yet).
  const metadataStore = new MetadataStore();
  metadataStore.seed(registry.status());

  // [5b] Startup route inventory (specs/domains/routing.md): cross-check
  // every configured route {alias → upstream/model} against the upstreams'
  // retained startup catalogs. A verified-missing model warns per route; an
  // upstream whose probe failed has no catalog — its routes report "unknown"
  // and stay silent here (the single upstream-level warning is already
  // logged by the registry — no per-route duplication). Warn-never-abort:
  // findings never block startup (specs/architecture/data-flow.md).
  const routeHealth = crossCheckRoutes(config.models ?? [], registry.status());
  const matchedCount = routeHealth.filter((route) => route.health === "matched").length;
  const missingCount = routeHealth.filter((route) => route.health === "missing").length;
  const unknownCount = routeHealth.filter((route) => route.health === "unknown").length;
  for (const route of routeHealth) {
    if (route.health === "missing") {
      logger.warn(
        { alias: route.alias, upstream: route.upstream, model: route.model },
        `route "${route.alias}" → ${route.upstream}/${route.model}: model not in the upstream's startup catalog`,
      );
    }
  }
  logger.info(
    { routes: routeHealth.length, matched: matchedCount, missing: missingCount, unknown: unknownCount },
    "route inventory cross-checked against startup catalogs",
  );

  // [5] Build the Hono app (routes, middleware, error mapping). The
  // management configuration endpoint receives the redacted view — the mask
  // replaces key material here, at the entry point, before anything crosses
  // into the HTTP layer (specs/architecture/layers.md,
  // specs/architecture/security-model.md). The gates receive their
  // validated credential slices separately (ADR-007 session, ADR-007 client
  // Bearer) — the only path by which password hash or client apiKeys reach
  // the HTTP layer; the redacted view never carries them. The runtime
  // configuration store (ADR-013 D1) wires the management CRUD: mutations
  // validate → persist → apply against the same config file this startup
  // loaded, and reads serve the store's redacted view (masks only).
  const configStore = new ConfigStore(config, configPath, modules);
  const app = createApp(registry, logger, redactedConfigView(config, modules), {
    auth: config.auth,
    clients: config.clients,
    models: config.models,
    metadataStore,
    configStore,
  });

  // [7] Bind the configured address — loopback by default
  // (specs/architecture/security-model.md invariant 6). When TLS is enabled,
  // both PEM files are read first, before anything is bound: a missing or
  // unreadable file exits 1 with a clear stderr line. `Bun.serve` receives
  // the PEM contents (`tls.cert` / `tls.key` take text, not paths); only the
  // fact of TLS travels to logs, never the file contents
  // (specs/architecture/security-model.md invariant 7).
  const tlsConfig = config.server.tls;
  let tlsOptions: { cert: string; key: string } | undefined;
  if (tlsConfig?.enabled === true) {
    const { cert, key } = tlsConfig;
    if (cert === undefined || key === undefined) {
      // Unreachable through loadConfigOrExit (the schema requires both paths
      // when tls is enabled) — kept loud in case a future bypass skips it.
      logger.error({}, "tls is enabled but cert/key paths are missing — exiting");
      flushAndExit(logger, 1);
      throw new Error("tls is enabled but cert/key paths are missing");
    }
    tlsOptions = {
      cert: await readTlsFileOrExit(logger, "certificate", cert),
      key: await readTlsFileOrExit(logger, "key", key),
    };
  }

  const { hostname, port } = parseListen(config.server.listen);
  let server: GatewayServer;
  try {
    server =
      tlsOptions === undefined
        ? Bun.serve({ hostname, port, fetch: app.fetch })
        : Bun.serve({ hostname, port, fetch: app.fetch, tls: tlsOptions });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.error({ listen: config.server.listen, reason }, "failed to bind the configured address — exiting");
    flushAndExit(logger, 1);
    // flushAndExit exits the process within milliseconds; this only satisfies
    // control-flow analysis — and keeps a stuck flush a loud crash, not a hang.
    throw new Error(`failed to bind ${config.server.listen}: ${reason}`);
  }

  logger.info({ listen: config.server.listen, tls: tlsOptions !== undefined }, "gateway listening");

  return {
    config,
    configStore,
    registry,
    app,
    server,
    logger,
    stop: () => {
      // Dispose first: every upstream releases what it owns beyond a request
      // (a socks5 bridge's listener, ADR-015) while the gateway is still
      // whole; only then do in-flight connections abort with the listener.
      registry.dispose();
      server.stop(true);
    },
  };
}

/**
 * Production startup: start the gateway, then keep the process alive until
 * SIGINT/SIGTERM close the listener (a shutdown line at info per
 * specs/domains/observability.md). Unexpected wiring failures propagate to
 * the runtime and crash non-zero — failing loudly is the contract.
 */
async function main(): Promise<void> {
  const handles = await startGateway();
  const shutdown = (signal: string): void => {
    handles.logger.info({ signal }, "shutdown requested — closing listener");
    handles.stop();
    flushAndExit(handles.logger, 0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (import.meta.main) {
  await main();
}
