# ADR-007: Gateway auth — one stage, two credential classes (management sessions, client Bearer keys)

## Status

Accepted

## Context

At decision time gateway-auth was the documented TODO of the request lifecycle: the auth stage ran first in [data-flow.md](../architecture/data-flow.md) as a no-op placeholder in `src/httpapi/app.ts`, while the listener bound loopback by default precisely because nothing authenticated anyone ([security-model.md](../architecture/security-model.md)). Two surfaces needed guarding, each with a natural credential of its own.

The **management surface** (`/api/*`) has secrets behind it, and the SPA at `/ui/*` is the reason it exists: the SPA consumes the management reads ([gateway-management.md](../contracts/gateway-management.md)) — the upstream inventory (ids, types, baseUrls) and listener layout are visible to anyone who can reach the listener. The loopback default protects the MVP, but a deployment that binds a private interface (the documented, deliberate choice) exposes the management reads to everyone on that network. Operators log in from a browser; the SPA needs a real login/logout UX.

The **LLM surface** (`/llm/v1/*`) is spoken by OpenAI-protocol SDK clients whose native credential is `Authorization: Bearer <key>` — the same header shape the gateway's own upstreams use against providers. Cookie auth there would force every SDK integration to carry a cookie jar. The config schema grew both credential stores before any gate existed: the top-level `auth` block (operator) and the `clients` block (entries of `name` / `apiKey` / `models`).

Four questions had to be settled before any auth code could exist.

**Scope — which surfaces does which gate protect?** Cookie sessions on `/llm/v1/*` were rejected outright (SDK clients have no cookie story); Bearer keys on `/api/*` would give the SPA no login flow and no revocation. The two surfaces therefore keep two credential classes: operator sessions on `/api/*`, client API keys on `/llm/v1/*` — neither substitutes for the other, and a valid client key opens nothing on the management surface.

**Mechanism — sessions versus stateless credentials.** For operators the tipping point is the terminal state: HTTP Basic has no logout and replays credentials on every request from a cached browser prompt, while a session cookie is revocable, expires, and gives the SPA a real login/logout UX. The management API stays equally addressable by non-browser clients — they authenticate the same way (one login POST, then the cookie). For clients the protocol already carries the credential statically; no login endpoint is needed at all.

**Timing safety.** Both comparisons must not leak: a naive string compare exposes length and prefix-of-match through timing. One construction — SHA-256 digests through `crypto.timingSafeEqual` (`loginMatches` for the password, `clientKeyMatches` for the keys) — serves both credential classes with no new crypto code (`Bun.password.verify` backs the argon2id password).

**The read-only rule.** `POST /api/login` and `POST /api/logout` are mutations on a prefix whose contract says read-only ([gateway-management.md](../contracts/gateway-management.md), breaking-change checklist item 3: an ADR + security-model + data-flow update before implementation). The rule's purpose is protecting observation state — no endpoint may change what the management reads report. Issuing and revoking an operator session changes no such state; it is the gate for the reads, not a write behind them. The exception needs to be explicit and enumerated, not silent.

## Decision

- **One pre-routing auth stage with two gates** (`src/httpapi/app.ts` mounts both; [data-flow.md](../architecture/data-flow.md)): the session gate on `/api/*` and the client Bearer gate on `/llm/v1/*` extend the same stage instead of inventing a second one. The request lifecycle, the log line, and the envelope contract are unchanged.
- **Stage 1 — the management surface gate: `/api/*`, cookie sessions, config-backed single operator.** The SPA shell (`/ui/*`) and the root redirect stay public — the shell is static and data-free; every byte of data arrives from `/api`, and the SPA renders its login card on the first `401`. `POST /api/login` takes a JSON `{ user, password }` and answers `200` with `Set-Cookie`; `POST /api/logout` revokes the session. Sessions live in memory only: a 32-byte random token, absolute TTL 24h, a bounded store (64 sessions, oldest evicted), cleared on restart — a restart invalidates sessions by design (fail-closed). The cookie is `HttpOnly`, `SameSite=Strict`, `Path=/`, `Max-Age=TTL`, and `Secure` when the listener serves TLS. Failed logins answer after a fixed delay; the user comparison is timing-safe with dummy-hash leveling. There is no lockout, no lockout state, and no second user.
- **Stage 2 — the LLM surface gate: `/llm/v1/*`, Bearer tokens — mounted when the `clients` block carries entries, or whenever the runtime configuration store is wired ([ADR-012](./012-runtime-management-crud.md)).** The gate is a middleware mounted after the request log and before every route handler (`src/httpapi/client-auth.ts`); the store-wired case exists because the clients CRUD can create the first client at runtime, so the gate mounts over an empty registry and answers every request `401` fail-closed until it does. Without a store and without clients nothing mounts: `/llm/v1/*` answers unauthenticated. `/` and `/ui` stay public in both stages.
- **Credentials live in the config file.** The top-level optional `auth` block — `{ enabled, user, passwordHash }`: the explicit `enabled` switch mirrors the `tls.enabled` precedent ([ADR-006](./006-tls-listener-server-block.md)); the block without `enabled` never validates, and `enabled: false` keeps the material staged while auth stays off; an absent block mounts no session gate. `passwordHash` is an argon2id PHC string generated by `tools/hash-password.ts`. Client keys are the `clients[].apiKey` entries, provisioned out-of-band through the config file or the session-gated clients CRUD.
- **Client verification matches any configured key, timing-safely.** The credential is `Authorization: Bearer <apiKey>`; the Bearer scheme is matched case-insensitively (RFC 9110). The configured keys are SHA-256 digested once at gate construction; the presented key is digested per request and compared through `timingSafeEqual` against every digest (`clientKeyMatches`): no length signal, no prefix signal, no throw on differing input lengths. A missing header, a foreign scheme, or an empty credential answers the 401 envelope `authentication_required`, an unknown key the 401 envelope `invalid_api_key` — both `authentication_error`, both from the single envelope mapper (`src/httpapi/errors.ts`), both sent without `WWW-Authenticate` — no native browser prompt; the SPA's own login card is the only login affordance — and both before any body read or upstream contact. The answers never echo the presented value or any configured key.
- **Secrets stay inside the entry-point-injected auth slice** — passed from the validated config into the gates separately from the redacted view ([security-model.md](../architecture/security-model.md)): the management view carries only fixed masks (`passwordHash`, `apiKey`), the hash and the plain password and session tokens and client keys never appear in a log line, an error message, or a validation problem line (the logging censor already covers `authorization`/`cookie`/`token` shapes; the gate closure itself holds only the SHA-256 digests). Client keys exist in exactly two places — the config file and the gateway's in-memory configuration.
- **The gates authenticate; the dispatch authorizes model aliases.** `clients[].models` is enforced at request time by the routing core's `clientMayUse` — an alias outside the client's list answers `403` before any upstream contact ([ADR-008](./008-alias-table-routing.md)). The client gate consumes the client's `Authorization` and is still never forwarded upstream: the upstream authenticates with its own configured `apiKey` ([gateway-upstream.md](../contracts/gateway-upstream.md) Authorization policy, unchanged).
- **Login/logout mutate only the session store.** The two auth actions are the exception that lets a gate exist without a write behind the reads: they mint and revoke the very session the gate consumes. Configuration mutations are the runtime CRUD's separate, separately-enumerated concern ([ADR-012](./012-runtime-management-crud.md)) — neither writes what the passive reads report.
- **No new client login surface.** SDK clients configure the header statically; there is no `/llm` login endpoint — client keys are provisioned out-of-band, and rotation is a config edit or a clients CRUD mutation that hot-applies the rebuilt digest registry without a restart.

## Consequences

Positive:

- The management surface has a real operator identity: the config view stops being world-readable the moment `auth.enabled` flips to `true`.
- The LLM surface is protectable beyond loopback: a deployment that binds a private interface can require client keys without any client-side change beyond the standard `apiKey` every OpenAI SDK already has.
- Non-browser clients keep first-class access on both surfaces: one `POST /api/login`, then the cookie — and a static Bearer header against `/llm/v1/*`.
- Config-only setup: no user database, no persistence layer, no new dependency (`Bun.password` is built-in).
- The auth stage is one stage with two gates; timing-safe verification is one construction for both credential classes.
- Client-key rotation hot-applies through the runtime store ([ADR-012](./012-runtime-management-crud.md)) — a restart is never required for it.

Negative:

- A gateway restart logs operators out (in-memory sessions); long-running dashboards must re-login after a deploy.
- The session cookie is a bearer credential for its TTL: `HttpOnly` keeps it out of script reach, but a stolen cookie value works until expiry or restart.
- Single operator, no roles: anyone who can log in sees everything the management surface shows. Multi-user support is a schema change (`auth` becomes an array) deliberately deferred.
- Client keys are static config credentials with no per-key expiry and no lockout machinery.
- Without credentials configured (`auth` absent, `clients` empty and no wired store) both surfaces stay open; the loopback/private-interface binding default remains the load-bearing protection for every ungated mode — binding guidance stands.
- The fixed failed-login delay blunts online brute force only; it does not defend an exposed listener against distributed attempts.
- Verification cost is linear in the number of configured clients (every digest is compared on a failed match) — immaterial at MVP scale. `clients[].models` costs one set lookup per request; its enforcement belongs to the routing core, not to the gate.

## Alternatives Considered

- **HTTP Basic for the management gate**: rejected — no logout, credentials replayed on every request from the browser's cached prompt, and the native dialog cannot be restyled or integrated with the SPA; workable as a stopgap, but session flow was chosen as the end state, not a waypoint.
- **Cookie sessions on `/llm/v1/*`**: rejected — OpenAI SDK clients have no cookie story; Bearer is the protocol-native credential there.
- **A custom header (`x-api-key`) instead of `Authorization`**: rejected — breaks the drop-in OpenAI contract; clients would need gateway-specific configuration for a credential the protocol already carries.
- **Per-client alias enforcement inside the gate** (404 `model_not_found` when the addressed alias is not in the client's `models`): rejected — it conflates authentication with authorization and lives in the wrong place; enforcement landed in the routing core as a `403` before upstream contact ([ADR-008](./008-alias-table-routing.md)), on the schema this ADR validates.
- **JWT / OAuth bearer tokens**: rejected — the MVP has no identity provider, no signing key, and no revocation story beyond restart; static config keys match the config-backed precedent. A stateless signed cookie (JWT/HMAC) for operators was rejected for the same reason: it introduces a second secret into the config for revocation the design does not need, and restart-invalidates nothing (sessions would survive a credential change until token expiry); the in-memory Map is simpler and fails closed.
- **Persistent session store (file, SQLite)**: rejected — the MVP has no persistence layer anywhere; adding one for login sessions inverts the effort/benefit at single-process scale, and restart-invalidated sessions are the documented, acceptable behavior.
- **Multi-user `auth.users[]` array now**: rejected — the gate needs exactly one operator identity; the array shape is a schema change away ([configuration.md](../domains/configuration.md)) when a second operator actually appears, and a flat single-user block keeps validation and the redacted view small until then.
- **Native browser prompt via `WWW-Authenticate` alongside the session flow**: rejected — two login affordances double every failure path; the SPA login card is the only one.
- **Plain string comparison with constant-time bail-out** (`crypto.timingSafeEqual` on the raw strings): rejected — it throws on differing lengths and leaks length information; the SHA-256 digest round-trip fixes both and is the codebase's audited pattern.
- **Protect the `/ui` shell with the session**: rejected — the shell is static and carries no data; gating it adds a redirect flow to the static mount while all protected bytes already live behind the `/api` gate. A gated shell with an open API would protect nothing; the reverse is what ships.
