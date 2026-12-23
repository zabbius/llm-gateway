# Observability

## Purpose

Leveled logging for the whole gateway: exactly one process-wide logger (pino), writing JSON lines to stderr, with its level taken from `logLevel` in the config. No file logger — durability belongs to the environment that collects stderr.

## Key Files

- `src/logging/logger.ts` — pino bootstrap: level mapping, stderr destination, child-logger factory

## Core Types

```ts
type LogLevel = "trace" | "debug" | "info" | "warning" | "error" | "none";

/** config vocabulary → pino levels (pino spells them "warn" / "silent") */
const PINO_LEVEL: Record<LogLevel, string> = {
  trace: "trace",
  debug: "debug",
  info: "info",
  warning: "warn",
  error: "error",
  none: "silent",
};

/** the single process-wide logger; components get children of it */
declare function createLogger(level: LogLevel): pino.Logger;
// pino({ level: PINO_LEVEL[level] }, pino.destination({ dest: 2, sync: false }))
```

Component loggers are children of the root logger, bound as
`logger.child({ component: "router" | "http" | "config" | "upstream:<id>" | "auth" | "client-auth" })`.
A `socks5://` proxy's loopback bridge (`upstreams/socks-bridge.ts`) has no logger of its own — it receives its owning upstream's child logger at construction, so its lifecycle, its per-tunnel open/close lines (the close names the teardown reason, the lifetime and both directions' byte counters) and its dial lines carry that upstream's `component` binding (ADR-015).

## Flow

```
router / http / upstreams / config
   │ log.debug/info/warning/error(obj, msg)
   ▼
root pino logger ── level gate (from config.logLevel)
   │ enabled → one JSON line
   ▼
stderr (fd 2) ──► environment's log collection (out of gateway scope)
```

### Level semantics

| Level | Emitted content |
| ----- | --------------- |
| `trace` | per-request forensics — shapes, sizes, and hashes only, **never payload content** (SECURITY.md: prompts and completions never reach the log stream at any level); the auth stage emits one trace line per request (method, path, requestId) — its message names every mounted gate (session — ADR-007; client Bearer — ADR-007), or the pass-through placeholder when neither credential block is configured; completions dispatch: the accepted request (alias, client, body sha256-12, message count/roles/bytes, tool count and names, `max_tokens`, `stream`, the affinity tier — `header`/`user`/`derived` — with the key as a sha256-12 identity and its prefix count), one line per upstream attempt (route id, attempt number, outbound body bytes + sha, status, content type, `Retry-After`, duration), and the `503` forensics — every route's health row (failures, cooldown left, probe in flight, affinity-bound) at the moment selection found nothing eligible; route balancer transitions (selection verdict — `affinity`/`prefix`/`rotation`/`probe` and the decision route; every failure/success recorded with the causing status and the quota-refusal flag; affinity bind/release with the hashed key); the openai-compatible outbound leg (request path + forwarded header NAMES only — never values; response headers — status, content type, duration; relayed SSE chunk count and bytes; a relayed error body's envelope `code`/`message` via a bounded tee tap — the failure reason, not payload; an unreachable upstream's connection forensics — the error's name/message and its bounded `cause` chain, the elapsed ms of the failed call, the upstream host and the path — the error line above it stays `code` + a value-free `reason`); the opencode-free relay (session attribution — client sid, conversation length, hash prefix, project; the adapted body — upstream model, injected slim-tool count, env mode, adapted vs client bytes; a relayed 429's provider message via the same bounded tap — the provider's verdict of why the quota gate tripped; an unreachable chat call's connection forensics — the openai-compatible shape plus the session attribution: client sid, project, upstream model, adapted bytes; a mid-relay SSE stream death — relayed chunk/byte counts, elapsed ms, idle-abort vs transport error, the error's name/message and bounded `cause` chain, with the same session attribution — the death is otherwise silent: the client stream ends cleanly and no error line fires) |
| `debug` | request handled (requestId, method, path, status, duration, resolved upstream id), alias resolved on completions dispatch (alias, upstream id, upstream model, upstream path, attempt — one line per failover attempt; a 403 denial logs the alias and the client), failover exhausted within a request (alias, attempts), alias catalog served (count, client name when authenticated), auth events (login succeeded / login failed; a management request without a valid session — 401; a client request without a Bearer key or with an unknown key — 401; a client authenticated — client name, never the key); a `socks5://` proxy's bridge tunnel open (target `host:port`, dial ms) and a bridge client-socket error (`err`) — both through the owning upstream's child logger, ADR-015; the LM Studio native probe leg skipped (upstream, reason — the silent skip of the two-leg probe); the live model list fetched (upstream id, entry count); the TLS fingerprint probe answered (url, pin — a publicly derivable fact, ADR-017) |
| `info` | startup: config loaded, upstream probe ok (connected — the failed case is the warning row), route inventory cross-checked against the retained startup catalogs (matched / missing / unknown counts), listening address with the TLS fact (`tls: true|false` — never PEM contents); a route recovered — the half-open probe succeeded (alias, upstream, model); a `socks5://` proxy's loopback bridge listening (`proxy` scheme/host:port + the loopback `listen` address) and stopped (`proxy` only) — ADR-015, one bridge per such upstream, started with its first outbound call; the management CRUD's hot-apply (upstream created / updated / deleted, model alias created / updated / deleted, client created / updated / removed — each naming the entry; the client digest registry rebuilt); the live listing's `discover=1` run swapping an upstream's metadata slice (ADR-010); shutdown |
| `warning` | degraded but continuing: startup probe failed (upstream degraded, startup continues); a configured route's model absent from its upstream's retained startup catalog (one line per route — alias, upstream, model; startup continues); a pre-first-byte upstream failure failing over (alias, upstream id, upstream model, status, `Retry-After`, attempt); a route marked unhealthy — cooldown started (alias, upstream, model, failures, cooldownMs, the causing status); no healthy route for an alias — 503 answered without upstream contact (alias); a `socks5://` bridge's SOCKS dial failed (target, `reason` — the bridge answers its client with a marked `502`, which the upstream then maps, ADR-015); an upstream forward rejected before its first byte — the route marked failed (alias, upstream, the error); the live model listing failed (upstream id, log-safe reason — retain-last-good on `discover=1`); the TLS fingerprint probe failed (url, log-safe reason — the 502 envelope answers, ADR-017) |
| `error` | request failed (upstream unreachable/timeout → `504 upstream_timeout`; non-JSON upstream → `502 upstream_error`; TLS pin verification failed on a pinned upstream → `502 upstream_tls_error`; the upstream's configured outbound proxy refused or failed the connection → `502 upstream_proxy_error`, the line carrying `code`, a value-free `reason`, and the proxy's `{ scheme, host, port }` — never credentials (the grammar admits none) and never request bytes, ADR-015), unhandled exception, startup validation failure, TLS certificate/key file missing or unreadable (before the port binds; the path is named, its contents never logged), listen bind failure (process exits) |
| `none` | nothing — the logger is silent |

Config uses the gateway vocabulary (`warning`, `none`); the mapping to pino's `warn`/`silent` spellings lives in exactly one place — the level table above.

## Invariants

- All log output goes to stderr; stdout stays empty for the whole process lifetime.
- There is exactly one root logger per process; its level is fixed at startup from `logLevel` and never changes at runtime in the MVP.
- `logLevel: "none"` suppresses every line.
- Trace forensics are payload-free by construction: request/response bodies are reduced to byte sizes, sha256-12 identities, structural counters (message/tool/part counts, roles), header NAME lists (never values), and — for upstream error bodies only — the envelope's `code`/`message` (the failure reason, drained from a bounded tee branch that never touches the relayed bytes). Prompt, completion, tool-description, and file-part content never reach a log line at any level (SECURITY.md assets: client payloads and the log stream).
- No file appenders exist — the gateway never opens a log file. The one sanctioned exception lives outside the log stream entirely: the config-gated debug dump channel ([ADR-023](../decisions/023-debug-session-dumps.md), [diagnostics.md](./diagnostics.md)) writes wire payloads to the dump folder — never to the log stream, never through pino; the log contract (payload-free at every level) is unaffected, and an absent or disabled `dumps` block keeps the gateway byte-identical to a build without the channel.
- Secrets — `apiKey` and `passwordHash` values and `Authorization` headers — never appear in any log line (the censor covers the header shapes and the credential config field names, `src/logging/logger.ts`). Proxy-related lines are safe by construction: a `proxy` URL carries no userinfo (the config grammar rejects it), so the bridge's `{ proxy, listen }` fields and the `upstream_proxy_error` line's `{ scheme, host, port }` can hold coordinates only — never credentials, never request bytes (ADR-015).
- Request and response bodies are never logged in the MVP (metadata only), so SSE payloads never reach the log stream.
- Every request gets one correlation id (`requestId`, a UUID) minted by the app's first middleware into `GatewayEnv.Variables`; the request-handled line and completions dispatch bind it as a child-logger field, so every log line of one request (request handled, alias resolved / per-attempt, failover) carries the same `requestId`. The id is an opaque UUID — never a credential, never a payload byte.
- Each log line is a single JSON object (pino default format), except that the level is rendered as pino's string label — `trace`/`debug`/`info`/`warn`/`error` — instead of the numeric code.

## Configuration

`logLevel` from the gateway config — see [Configuration](./configuration.md) for the file location, schema, and validation; omitted → `info`. Raw JSON lines are the shipping format; humans pipe stderr through a pretty-printer locally (e.g. `pino-pretty`) — the gateway itself never formats for humans and never writes files. Emitted level labels are pino's own spellings (`trace`/`debug`/`info`/`warn`/`error`); the config vocabulary keeps its dictionary in `PINO_LEVEL` (Core Types).

## Extension Points

- Per-upstream log isolation already works via `component: "upstream:<id>"` children.
- Swapping the transport (e.g. a future OpenTelemetry bridge) touches only `src/logging/logger.ts`, not call sites.

## Related Specs

- [Configuration](./configuration.md) — `logLevel` schema and validation
- [Diagnostics](./diagnostics.md) — the config-gated debug wire-dump channel (ADR-023): the one place payloads leave the process, deliberately outside this log pipeline
- [Upstream contract](./upstreams/upstream-contract.md) — upstream-side events logged on this pipeline
- [OpenAI-compatible upstream](./upstreams/openai-compatible.md) — the redaction rules this domain enforces
