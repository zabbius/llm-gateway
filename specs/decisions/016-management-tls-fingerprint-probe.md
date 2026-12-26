# ADR-016: Management TLS fingerprint probe, and the pin served verbatim

## Status

Accepted

## Context

Filling an upstream entry's `tlsFingerprint` ([ADR-004](004-per-upstream-tls-pinning.md)) requires knowing the SPKI pin the endpoint currently serves. The only in-repo affordance was the CLI tool `tools/tls-fingerprint.ts`, which runs on whatever machine the operator sits at. The SPA's upstream editor could not fill the field at all — and as long as the redacted view masked the pin, it could not express "clear" honestly either: since the runtime CRUD ([ADR-012](./012-runtime-management-crud.md)) the view masked three config values with the fixed literal `[Configured]` — `apiKey` (upstream and client), `auth.passwordHash`, and the upstream `tlsFingerprint`. The first two are credentials. The third never was: a pin is `base64(SHA-256(SPKI DER))` of the certificate the upstream serves to every TLS client that connects to it — a publicly derivable fact. Masking it carried no information a session-holding operator lacks, while it cost the SPA its honesty: the edit form could not show which pin is stored and could not pre-fill the field. And the write-body wire grammar ([ADR-015](./015-uniform-optional-value-write-policy.md)) reads an absent `tlsFingerprint` on update as keep, so an emptied input field is ambiguous by design.

The gateway already owns the exact probe primitive (`fetchLeafCertificate`, `upstreams/tls-pinning.ts` — the bare handshake the CLI wraps), but nothing served it over HTTP.

Adding a route that contacts an operator-supplied URL from the gateway process is a new request-time upstream contact on `/api/*`. The management contract enumerated the sanctioned contacts as a closed list (the [ADR-009](./009-management-live-model-listing.md) live listing and the [ADR-012](./012-runtime-management-crud.md) CRUD blocking probes), and SECURITY.md's outbound rule said the gateway fetches configured `baseUrl`s "and to nothing else" — both statements must change deliberately, not silently. The change therefore follows the contract's own Breaking Change Checklist item 3: the ADR lands before (with) implementation.

## Decision

- **`POST /api/tls-fingerprint`** on the management surface (`/api/*`, [ADR-005](005-gateway-surface-namespace.md) namespace): the body is exactly `{"url": "<https URL>"}` and the answer is `200 {url, pin, fetchedAt}` — `pin` being `base64(SHA-256(SPKI DER))` of the certificate the endpoint currently serves, the exact string the `tlsFingerprint` config field takes.
- The probe is `fetchLeafCertificate` — a bare TLS handshake: no HTTP request is sent, no credential is involved, certificate verification is disabled (a pinned endpoint's chain need not be publicly trusted), and the budget is the shared 10 s probe value. One attempt, no retries — the [ADR-009](./009-management-live-model-listing.md) listing's shape.
- The route rides the `/api/*` session gate with no exemption of its own ([ADR-007](./007-gateway-auth.md)); failures use the single OpenAI error envelope — `400` for wire-grammar violations (missing / non-string / unparseable / non-https `url`, an unknown body key), `413` for an over-cap body, `502 upstream_error` for a failed handshake, refused connection, or expired budget, the message value-free.
- The probe connects **directly** — no `proxy` hop; a body carrying any key other than `url` is refused by name rather than silently ignored.
- **D1 — The pin is not a credential: the redacted view serves `tlsFingerprint` verbatim, `null` when absent.** The mask set is exactly the credential set — `apiKey` (upstream and client) and `auth.passwordHash`. The view keeps its load-bearing property — no credential value ever crosses into the HTTP layer — because the pin simply is not one. The probe answer already served the pin verbatim; the view agrees with it.
- **D2 — The write grammar is untouched.** [ADR-015](./015-uniform-optional-value-write-policy.md) stands exactly as written: absent keeps the stored value, `null` and the exact `""` are one clear signal, whitespace-only is refused, and the `[Configured]` literal is still refused as a pin value (a nonsense value, caught value-free — it would fail the pin's base64 grammar anyway). What changes is one rationale: keep-on-absent for the pin no longer rests on the masked view — it is deliberate, because an omitted field must never silently widen upstream trust from fail-closed pinning to system-CA verification ([ADR-004](./004-per-upstream-tls-pinning.md)).
- **D3 — The SPA pre-fills the pin and submits it always, trimmed: an emptied field is the explicit `""` clear.** With the stored value served honestly, the edit form shows it; "keep" is the stored value riding along untouched; "clear" is the emptied field — the same empty-means-clear every visible field of the editor has. The editor gets the **Get** affordance (the server probe fills the field from the form's current `baseUrl`); Get is unchanged by the verbatim rule. No armed-Clear state machine: the form sending `tlsFingerprint: ""` instead of omitting the field is exactly what the save submits.

## Consequences

Positive:

- A stored pin becomes readable-and-writable as a UI flow (Get fills it, the emptied field clears it) without leaving the browser; the CLI keeps its role for out-of-band use.
- The operator sees which key an upstream is pinned to — in the SPA table and editor, and in every management read — the same fact `POST /api/tls-fingerprint` answers on demand.
- The Upstreams editor's pin behaves like every visible field: empty means clear, no armed state machine.
- The view's honesty rule gets simpler to state: masked = credential (`apiKey`, `passwordHash`); everything else verbatim or `null`.
- The wire contract, the OpenAPI document, and the SPA land in one change ([ADR-012](./012-runtime-management-crud.md) D5's rule).

Negative / accepted:

- The gateway gains a second outbound primitive aimed at operator-supplied URLs. Its power class equals what the CRUD blocking probe already had (an operator-supplied `baseUrl` is contacted either way), it sends no HTTP request and no credential, and it mutates nothing — SECURITY.md's surface inventory and outbound rule record it.
- On an auth-off gateway the probe is reachable by whoever can reach the listener, exactly like the CRUD it mirrors; the loopback default remains the load-bearing control.
- The probe is direct-only: an upstream reachable exclusively through a proxy cannot be fingerprinted from the UI in this iteration (the CLI shares the limitation); a proxied variant (CONNECT tunnel) is a deliberate follow-up, not a silent extension.
- The view no longer reads as "everything masked is sensitive" uniformly — a reader must know the mask set is `apiKey` / `passwordHash` (this ADR, the contract, and the OpenAPI document say so).
- A stored pin now discloses the pinned SPKI key to anyone holding a management session — accepted: that principal can derive it with one probe call, and any TLS client of the upstream can derive it without any gateway access at all.
- API clients that asserted the old view shape (`tlsFingerprint: "[Configured]"`) break; the OpenAPI schema for the read is `string | null`.

## Alternatives Considered

- **Id-scoped probe (`POST /api/upstreams/:id/tls-fingerprint`)** — probe a *saved* upstream's stored `baseUrl`. Rejected: the primary caller is the editor form — on create the upstream does not exist yet, and on update the typed URL may differ from the stored one; an id-scoped route would fingerprint a configuration the operator is no longer looking at.
- **Client-side probe (the SPA runs the handshake itself)** — no new server route at all. Rejected: browsers cannot perform bare TLS handshakes; routing the probe through the gateway's own runtime is the only way to reuse the exact pin-computation primitive, and it keeps one probe implementation (the runtime's) instead of a JavaScript re-implementation that could drift from the enforcement path.
- **Fold the probe into the live listing (`GET /api/upstreams/:id/tls-pin`)** — rejected with the id-scoped variant for the same editor-form reasons, and because a read-shaped GET carrying a URL parameter would put operator-supplied URLs into query strings and access logs; a POST body keeps the URL out of them.
- **Keep masking the pin:** rejected — false assurance. The probe endpoint, the debug log, and the upstream's own certificate hand the same fact to any session holder or TLS client; the mask hid nothing while forcing an armed-Clear workaround into the UI.
- **Change the wire so an absent pin clears ("the UI knows the value now"):** rejected — it breaks the one uniform [ADR-015](./015-uniform-optional-value-write-policy.md) grammar mid-table (`apiKey` and `proxy` must keep on absent: the masked credential can never be echoed back, and a proxy omission must never silently change the egress topology), and a non-SPA client omitting the field would silently drop its pin — a trust-widening by omission, exactly the failure mode [ADR-004](./004-per-upstream-tls-pinning.md) forbids.
- **Masked view + keep an armed Clear:** rejected — it keeps the UI unable to show what is stored and keeps a state machine whose only purpose is to route around that blindness.
- **Instant Clear in the UI (an immediate PUT clearing the pin)** — rejected: the editor is a staged form over unsaved fields; an immediate PUT would persist the form's current (possibly half-edited) state and fire the blocking probe outside the operator's save gesture. The emptied field arms the explicit clear; saving applies it — the [ADR-015](./015-uniform-optional-value-write-policy.md) grammar already gives `""` exactly that meaning.
