/**
 * `POST /api/tls-fingerprint` — the operator-triggered TLS fingerprint
 * probe (ADR-016, specs/contracts/gateway-management.md): a bare TLS
 * handshake against the body's https URL, answering `{ url, pin,
 * fetchedAt }` — the exact string an upstream entry's `tlsFingerprint`
 * takes (ADR-004). The SPA editor's "Get" button is the caller; the CLI
 * twin is `tools/tls-fingerprint.ts`. Reuses the pinning module's
 * `fetchLeafCertificate` (no HTTP request, no credential). One of the
 * three sanctioned request-time upstream contacts on `/api/*` (ADR-016).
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
