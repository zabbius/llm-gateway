# AGENTS.md

llm-gateway is an OpenAI-protocol proxy: clients speak the OpenAI API, and the gateway resolves each request's `model` against its alias table (config `models`: an alias → load-balanced routes of upstream/model pairs, ADR-008), forwards it to the selected upstream with the model rewritten to the route's provider-native name, and streams the answer back. One gateway fronts many LLM providers behind a single fixed client surface.

- **Stack (MVP):** TypeScript on Bun, Hono as the HTTP framework, JSON configuration, pino logging to stderr.
- **Status:** MVP implemented — OpenAI surface `GET /llm/v1/models` (serves the gateway's alias catalog, scoped to the authenticated client), `POST /llm/v1/chat/completions`, `POST /llm/v1/completions`, and the canonical method table's further ten methods (ADR-019: `embeddings`, `moderations`, `responses`, `reasoning` (JSON), `images/generations`, `images/edits`, `images/variations`, `audio/speech`, `audio/transcriptions`, `audio/translations` (JSON/multipart)) (alias routing with round-robin/weighted-round-robin balancing, health-based failover and session affinity — ADR-008/009), the `openai-compatible` upstream (optional `tlsFingerprint` SPKI pinning; optional per-upstream outbound `proxy` — `http://` through Bun's `fetch`, `socks5://` through a loopback HTTP→SOCKS5 bridge; a proxy failure is `502 upstream_proxy_error` — ADR-015), SSE passthrough, management API — the session-gated `GET /api/status` probe, the runtime CRUD over `/api/upstreams`, `/api/models`, `/api/clients` (validate → persist `config.json` → hot-apply without a restart, masked reads, `409 resource_in_use` on referenced deletes — ADR-013), the operator-triggered live listing `GET /api/upstreams/:id/models` with its `discover=1` metadata-slice swap (ADR-010), the `/docs` surface (build-time OpenAPI document + Swagger UI shell — ADR-012), SPA shell with a left dock menu (`web/dist` served at `/ui/*`, `/` redirects to `/ui` — namespace scheme in `specs/decisions/gateway-surface-namespace.md`), graceful shutdown (`registry.dispose()` before the listener stops — a `socks5://` bridge ends with its upstream). Gateway auth is implemented in two stages (ADR-007): a cookie-session gate on `/api/*` when the `auth` block is enabled (adds `POST /api/login`, `POST /api/logout`) and a per-client Bearer gate on `/llm/v1/*` when a non-empty `clients` block is configured; with neither credential class configured the auth stage stays a no-op placeholder. The listener binds loopback by default (`127.0.0.1:8080`). The specs under `specs/` are design contracts: their source paths are verified against the code, and any code↔spec drift is fixed in the same change that caused it.

## Specifications

Detailed system specs live in `specs/`. Before making structural changes, read the relevant spec; after a structural change, update the affected specs in the same change:

- Start with `specs/INDEX.md` to find the right document for your task.
- `specs/META.md` defines spec formats and update rules.
- `specs/CODING_STANDARDS.md` defines the coding standards (the comment policy, ADR-022) — read it before writing or editing any code.

## Code map

The authoritative, per-file map of the system is [`specs/INDEX.md`](./specs/INDEX.md) (task → spec navigation) and [`specs/architecture/layers.md`](./specs/architecture/layers.md) (the layer hierarchy with per-file responsibilities). This file deliberately does not duplicate that listing — a second copy drifts; when modules move, update the specs, not a list here. Anchors only:

- `src/index.ts` — process entry; the only place that wires config → upstreams → registry → app → listener. Concrete upstream modules appear only in its `UPSTREAM_MODULES` bundle (ADR-018); a new upstream module adds its type folder plus exactly one bundle entry there.
- `src/` — `config/` (schema, load, store, redact), `logging/`, `gateway/` (router, balancer, crosscheck, metastore), `httpapi/` (app, auth gates, body, errors, OpenAPI description, handlers), `upstreams/` (the 1:1 re-export shim layer over the repo-root domain home — in-tree src reaches the shared upstream modules through it, and it stays the stable mount address an external submodule imports against, ADR-018 D6).
- `upstreams/` — the upstreams domain home at the repo root: the shared contract modules (`upstream.ts`, `registry.ts`, `proxy.ts`, `tls-pinning.ts`, `socks-bridge.ts`), `openai-compatible/`, and the submodule-mounted `opencode-free/` (`https://git.sourcecraft.dev/zabbius/llm-gateway-opencode-free.git`).
- `web/` — a separate React 19 + Vite package (Bootstrap 5 styled through `react-bootstrap`, ADR-014); `bun run build` emits `web/dist`, which the gateway serves at `/ui/*` when it exists (`/` redirects to `/ui`).
- `specs/` — the design contracts: their source paths are verified against the code, and any code↔spec drift is fixed in the same change that caused it.

Dependencies point downward (`httpapi` → `gateway`/`upstreams` → `config`/`logging`) — never upward, never sideways. Full rules: `specs/architecture/layers.md`.

## Commands

- `bun run typecheck` — `tsc --noEmit` (strict); keep it clean.
- `bun test` — unit + e2e tests (`*.test.ts` next to the sources, `src/index.test.ts` for the e2e smoke); add tests for behavior changes.
- `bun run dev` / `bun run start` — run the gateway with watch / without.
- `bun run apidocs` — regenerate the OpenAPI document (`dist/openapi.json`, served at `/docs/openapi.json`) after any API change; `bun run build` runs it (ADR-012, specs/domains/api-docs.md).
- Frontend: `cd web && bun install && bun run build`.

## Invariants worth remembering

- All upstream request/response handling lives in upstreams; the HTTP surface never mutates bodies except the model rewrite (the requested alias resolved to the selected route's provider-native model).
- Every gateway-generated failure uses the OpenAI error envelope (`src/httpapi/errors.ts` is the single mapper); upstream 4xx/5xx bodies pass through untouched.
- A configured `proxy` is a credential-free egress hop (ADR-015): its URL never carries userinfo, no `Proxy-Authorization` is ever sent, the `socks5://` bridge binds `127.0.0.1` only, the pin decision precedes any request byte through the tunnel, and a proxy failure is `502 upstream_proxy_error` — never a relayed response.
- Secrets (`apiKey`, `Authorization`, …) never reach logs or error lines — redaction is in `src/logging/logger.ts`; keep new logged fields on the safe side of it.
- New behavior gets a spec check first: if a contract in `specs/` constrains it, follow the contract or update it deliberately in the same change.

## Security Policy

This project maintains a security policy in [SECURITY.md](./SECURITY.md).
All AI coding agents MUST read and follow SECURITY.md before making changes.
It contains:

- Threat model and trust boundaries (assets, actors, attack surface)
- Secure coding guidelines specific to this project's stack (TypeScript/Bun/Hono/React)
- Hard constraints and forbidden patterns for AI agents
- Vulnerability reporting procedures (GitHub Security Advisories)
- Credential-handling rules: the two-place storage rule, redaction, the auth stage, TLS pinning, and the credential-free outbound proxy

Any code contribution that violates the rules in SECURITY.md will be rejected.
