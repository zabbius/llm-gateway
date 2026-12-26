/**
 * `POST /api/tls-fingerprint` — the management surface's operator-triggered
 * TLS fingerprint probe (ADR-016, specs/contracts/gateway-management.md):
 * a bare TLS handshake against an operator-supplied https URL that answers
 * `200` with the served certificate's SPKI pin — `{ url, pin, fetchedAt }` —
 * the exact string the upstream config entry's `tlsFingerprint` field
 * expects (ADR-004). The SPA's upstream editor "Get" button is the caller
 * this route exists for; the CLI twin is `tools/tls-fingerprint.ts`.
 *
 * The probe reuses the pinning module's `fetchLeafCertificate` — the same
 * primitive the tool and the pinned connection path are built on: no HTTP
 * request is sent, no credential is involved, certificate verification is
 * disabled because a pinned endpoint's chain need not be publicly trusted.
 * The URL comes from the request body (not a path id) because the caller
 * probes the form's current `baseUrl` — on create the upstream is not
 * saved yet, on update the typed URL may differ from the stored one.
 *
 * Wire rules:
 *   - `{"url": "https://…"}` is the only accepted body — a missing,
 *     non-string, unparseable, or non-https `url` is the 400 envelope
 *     (validation, not an upstream failure); unknown keys are refused.
 *   - The probe is direct-connection only (v1): a body carrying `proxy`
 *     is refused with the 400 envelope rather than silently ignored.
 *   - A failed handshake, a refused connection, or an expired budget
 *     (the probe's own 10 s, the same value as the live listing's
 *     `UPSTREAM_MODELS_TIMEOUT_MS`) is the 502 `api_error` /
 *     `upstream_error` envelope from the single mapper; the reason is the
 *     log-safe rejection fact (upstream-contract.md), no certificate
 *     bytes, no credentials.
 *   - The pin is served verbatim: an SPKI pin is publicly derivable by
 *     anyone who can connect — it is the fingerprint's purpose, not a
 *     secret; the `[Configured]` masking rule governs stored credentials,
 *     not this probe's answer.
 *
 * This is one of the enumerated exceptions to the management reads'
 * in-memory rule (ADR-016): the sanctioned request-time upstream contacts
 * on `/api/*` are the ADR-009 live listing (its `discover=1` variant per
 * ADR-009), the CRUD create/update blocking probes (ADR-012 D8), and this
 * probe — every other read and both auth actions stay strictly in-memory.
 *
 * Auth: a plain route under `/api/*` — behind the ADR-007 session gate
 * whenever `auth.enabled`, with no exemption of its own (the gate exempts
 * the two auth actions and nothing else).
 */
import type pino from "pino";
import type { Handler } from "hono";
import type { GatewayEnv } from "../../gateway/router.ts";
import { badRequestResponse, payloadTooLargeResponse, upstreamErrorResponse } from "../errors.ts";
import { BodyLimitError, readJsonBody } from "../body.ts";
import { fetchLeafCertificate } from "../../upstreams/tls-pinning.ts";

/**
 * The probe budget: the upstream domain's startup probe budget restated
 * here (the same value as the live listing's UPSTREAM_MODELS_TIMEOUT_MS —
 * `CONNECT_PROBE_TIMEOUT_MS` in upstreams/openai-compatible/index.ts; the
 * HTTP layer names no concrete upstream module, specs/architecture/layers.md
 * invariant 2). `fetchLeafCertificate` enforces it internally — its timer
 * destroys the handshake socket, so the awaited promise always settles.
 */
export const TLS_FINGERPRINT_TIMEOUT_MS = 10_000;

export function handleTlsFingerprint(
  logger: pino.Logger,
  maxBodyBytes: number,
  timeoutMs: number = TLS_FINGERPRINT_TIMEOUT_MS,
): Handler<GatewayEnv> {
  const log = logger.child({ component: "http" });

  return async (c) => {
    let body: unknown;
    try {
      body = await readJsonBody(c.req.raw, maxBodyBytes);
    } catch (error) {
      if (error instanceof BodyLimitError) return payloadTooLargeResponse();
      return badRequestResponse("the TLS fingerprint probe requires an application/json body");
    }

    // Strict body grammar: `{"url": <https string>}` and nothing else —
    // a stray key is refused rather than ignored, mirroring the store's
    // unknown-key rule on the write bodies.
    const record = (body ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "url") {
        return badRequestResponse(`the TLS fingerprint probe accepts only the \`url\` field, got \`${key}\``);
      }
    }

    const url = record.url;
    if (typeof url !== "string" || url.trim() === "") {
      return badRequestResponse("the TLS fingerprint probe requires a string `url` field");
    }

    // https only: the probe IS a TLS handshake — a plain-http endpoint has
    // no pin to take. Validation refusal (400), not an upstream failure.
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return badRequestResponse("the TLS fingerprint probe requires an absolute https URL in `url`");
    }
    if (target.protocol !== "https:") {
      return badRequestResponse("the TLS fingerprint probe requires an https URL — a plain-http endpoint has no TLS pin");
    }

    try {
      const leaf = await fetchLeafCertificate(url, timeoutMs);
      log.debug({ url, pin: leaf.pin }, "TLS fingerprint probed");
      const responseBody = JSON.stringify({ url, pin: leaf.pin, fetchedAt: new Date().toISOString() });
      return new Response(responseBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    } catch (error) {
      // A failed probe is an expected outcome (the endpoint may be down,
      // self-signed chains included): logged at warn — never thrown into
      // the app's error middleware — and answered as the contract's 502
      // envelope. The reason is the probe's log-safe rejection fact; no
      // certificate bytes, no credentials.
      const reason = error instanceof Error ? error.message : String(error);
      log.warn({ url, reason }, "TLS fingerprint probe failed — answering upstream_error envelope");
      return upstreamErrorResponse(`TLS fingerprint probe failed for "${url}": ${reason}`);
    }
  };
}
