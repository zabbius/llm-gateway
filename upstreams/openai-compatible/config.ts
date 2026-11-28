/**
 * The config grammar of the `openai-compatible` upstream type (ADR-018):
 * the fields an entry of this type carries beyond the engine's `{ type, id }`
 * shell, as an `UpstreamTypeDescriptor` the engine consumes through the
 * module bundle. This file is the ONLY home of the type's grammar — the
 * schema engine and the runtime store stay type-blind (they compose problem
 * lines and apply the field classes; the formulations live here).
 *
 * The grammar migrated verbatim from the schema engine it used to be
 * hard-wired in (ADR-018 D2): `baseUrl` required and verbatim, `apiKey` a
 * required credential (masked in the management view, never echoed into a
 * problem line), the optional pin-like `tlsFingerprint` and `proxy`
 * (ADR-004 / ADR-015) with their keep / clear / reject wire grammar
 * (ADR-016). Validators and normalizers are the config domain's own helpers
 * — the type folder imports them from `src/config/` (the one downward edge
 * the domain home is allowed) so the grammar cannot drift from the engine.
 *
 * Problem-line texts are byte-identical to the pre-ADR engine's: the engine
 * composes `` `${label}: ${key} ${text}` `` — FILE labels an entry
 * `upstreams[i]`, WIRE labels it `upstream` — and the formulations below
 * supply the `text`.
 */
import type { UpstreamFieldDescriptor, UpstreamTypeDescriptor } from "../../src/config/schema.ts";
import {
  CONFIGURED_MASK,
  isHttpUrl,
  isValidProxyUrl,
  isValidTlsFingerprint,
  normalizeBaseUrl,
  normalizeProxy,
  normalizeTlsFingerprint,
  shownValue,
} from "../../src/config/schema.ts";

const PIN_NOT_STRING = "must be a string — base64 of the SHA-256 SPKI digest (32 bytes)";
const PIN_WS_ONLY_FILE = 'must not be whitespace-only — omit the key, use null or "" for no value';
const PIN_WS_ONLY_WIRE = "must not be whitespace-only — send null or an empty string to clear, or a real value";
const PIN_INVALID =
  "must be base64 (standard alphabet) decoding to exactly 32 bytes — compute it with tools/tls-fingerprint.ts";
const PROXY_WS_ONLY_FILE = PIN_WS_ONLY_FILE;
const PROXY_WS_ONLY_WIRE = PIN_WS_ONLY_WIRE;
const PROXY_NOT_STRING =
  "must be a string — an http: or socks5: URL with an explicit port, or null for a direct connection";
const PROXY_INVALID =
  "must be an http: or socks5: URL with a non-empty host, an explicit port in 1-65535, no username/password, and no path, query or fragment";

/**
 * The per-type config fields of the `openai-compatible` upstream (ADR-018):
 * the same grammar the engine used to hard-code, declared next to the
 * implementation that reads it — the type's folder owns its config grammar.
 * Declaration order is the serialized field order of a write-back and the
 * management view's key order for the type's entries.
 */
export const openaiCompatibleDescriptor: UpstreamTypeDescriptor = {
  fields: [
    {
      key: "baseUrl",
      class: "verbatim",
      masking: "verbatim",
      validate: (value: unknown): boolean => typeof value === "string" && isHttpUrl(value),
      normalize: normalizeBaseUrl,
      problems: {
        invalid: (value: unknown): string =>
          `${shownValue(value)} must be an absolute http(s) URL including the API root with "/v1"`,
      },
    },
    {
      key: "apiKey",
      class: "required-credential",
      masking: "masked",
      validate: (value: unknown): boolean => typeof value === "string" && value.trim().length > 0,
      problems: {
        invalid: (): string => "must be a non-empty string",
        blank: (): string =>
          "must not be whitespace-only — send the real credential, or omit the field to keep the stored one",
        mask: (): string =>
          `must not be the literal ${shownValue(CONFIGURED_MASK)} mask — send the real credential, or omit the field to keep the stored one`,
        cannotClear: (): string =>
          "cannot be cleared — an upstream requires a credential; send a new value, or omit the field to keep the stored one",
      },
    },
    {
      key: "tlsFingerprint",
      class: "optional-pin-like",
      masking: "verbatim",
      validate: (value: unknown): boolean => typeof value === "string" && isValidTlsFingerprint(value),
      normalize: normalizeTlsFingerprint,
      problems: {
        invalid: (): string => PIN_INVALID,
        notString: (): string => PIN_NOT_STRING,
        whitespaceOnly: (): string => PIN_WS_ONLY_FILE,
        blank: (): string => PIN_WS_ONLY_WIRE,
        mask: (): string =>
          `must not be the literal ${shownValue(CONFIGURED_MASK)} mask — send the pin value, or omit the field to keep the stored one`,
      },
    },
    {
      key: "proxy",
      class: "optional-pin-like",
      masking: "verbatim",
      validate: (value: unknown): boolean => typeof value === "string" && isValidProxyUrl(value),
      normalize: normalizeProxy,
      problems: {
        invalid: (): string => PROXY_INVALID,
        notString: (): string => PROXY_NOT_STRING,
        whitespaceOnly: (): string => PROXY_WS_ONLY_FILE,
        blank: (): string => PROXY_WS_ONLY_WIRE,
        // no mask formulation — the mask literal is not a URL and fails the
        // proxy's own grammar (ADR-016 D4)
      },
    },
  ] satisfies readonly UpstreamFieldDescriptor[],
};
