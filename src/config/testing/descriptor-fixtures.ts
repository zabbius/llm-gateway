/**
 * Descriptor-driven test fixtures for the config engine (ADR-018): the
 * tests construct their own module bundles and never import anything from
 * `src/upstreams/` — config stays upstream-free, and the engine is proven
 * to consume arbitrary descriptors rather than a hard-wired type.
 *
 * {@linkcode openaiCompatibleFixtureModule} mirrors the shipped
 * openai-compatible grammar field for field (the example file and the
 * startup problem lines assert against it); {@linkcode customFieldsModule}
 * is a second, unrelated type exercising all four field classes with its
 * own validators, normalizers and problem formulations.
 */
import type { GatewayUpstreamModule, UpstreamFieldDescriptor, UpstreamTypeDescriptor } from "../schema.ts";
import {
  isHttpUrl,
  isValidProxyUrl,
  isValidTlsFingerprint,
  normalizeBaseUrl,
  normalizeProxy,
  normalizeTlsFingerprint,
  shownValue,
} from "../schema.ts";

/** The fixed mask literal the wire grammar refuses (mirrors the shipped descriptors). */
const FIXTURE_MASK_LITERAL = "[Configured]";

/** The fields of the openai-compatible-shaped fixture descriptor. */
const openaiCompatibleFixtureFields: readonly UpstreamFieldDescriptor[] = [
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
        `must not be the literal ${shownValue(FIXTURE_MASK_LITERAL)} mask — send the real credential, or omit the field to keep the stored one`,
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
      invalid: (): string =>
        "must be base64 (standard alphabet) decoding to exactly 32 bytes — compute it with tools/tls-fingerprint.ts",
      notString: (): string => "must be a string — base64 of the SHA-256 SPKI digest (32 bytes)",
      whitespaceOnly: (): string => 'must not be whitespace-only — omit the key, use null or "" for no value',
      blank: (): string => "must not be whitespace-only — send null or an empty string to clear, or a real value",
      mask: (): string =>
        `must not be the literal ${shownValue(FIXTURE_MASK_LITERAL)} mask — send the pin value, or omit the field to keep the stored one`,
    },
  },
  {
    key: "proxy",
    class: "optional-pin-like",
    masking: "verbatim",
    validate: (value: unknown): boolean => typeof value === "string" && isValidProxyUrl(value),
    normalize: normalizeProxy,
    problems: {
      invalid: (): string =>
        "must be an http: or socks5: URL with a non-empty host, an explicit port in 1-65535, no username/password, and no path, query or fragment",
      notString: (): string =>
        "must be a string — an http: or socks5: URL with an explicit port, or null for a direct connection",
      whitespaceOnly: (): string => 'must not be whitespace-only — omit the key, use null or "" for no value',
      blank: (): string => "must not be whitespace-only — send null or an empty string to clear, or a real value",
    },
  },
];

/** A placeholder factory — config-side fixtures never construct instances. */
function fixtureFactory(): never {
  throw new Error("config fixtures never construct upstream instances");
}

/**
 * The openai-compatible-shaped fixture module — the same type key and
 * field grammar the shipped descriptor declares, built independently of
 * `src/upstreams/`.
 */
export function openaiCompatibleFixtureModule(type = "openai-compatible"): GatewayUpstreamModule {
  const descriptor: UpstreamTypeDescriptor = { fields: openaiCompatibleFixtureFields };
  return { type, descriptor, factory: fixtureFactory };
}

/** The field grammar of the second fixture type — one field per class. */
const customFields: readonly UpstreamFieldDescriptor[] = [
  {
    key: "token",
    class: "required-credential",
    masking: "masked",
    validate: (value: unknown): boolean => typeof value === "string" && value.trim().length > 0,
    problems: {
      invalid: (): string => "must be a non-empty token string",
      blank: (): string => "must not be whitespace-only — send the real token, or omit the field to keep the stored one",
      mask: (): string =>
        `must not be the literal ${shownValue(FIXTURE_MASK_LITERAL)} mask — send the real token, or omit the field to keep the stored one`,
      cannotClear: (): string =>
        "cannot be cleared — an acme-legacy upstream requires a token; send a new value, or omit the field to keep the stored one",
    },
  },
  {
    key: "region",
    class: "verbatim",
    masking: "verbatim",
    validate: (value: unknown): boolean => typeof value === "string" && /^[a-z]+$/.test(value),
    problems: {
      invalid: (value: unknown): string => `${shownValue(value)} must be a lowercase region id`,
    },
  },
  {
    key: "maxConns",
    class: "plain",
    masking: "verbatim",
    validate: (value: unknown): boolean =>
      typeof value === "number" && Number.isInteger(value) && value >= 1,
    problems: {
      invalid: (): string => "must be a positive integer",
    },
  },
];

/** A second, unrelated upstream type exercising all four field classes (ADR-018). */
export const customFieldsModule: GatewayUpstreamModule = {
  type: "acme-legacy",
  descriptor: { fields: customFields },
  factory: fixtureFactory,
};

/** The default bundle most config tests load with: the openai-compatible-shaped module. */
export function testModules(): readonly GatewayUpstreamModule[] {
  return [openaiCompatibleFixtureModule()];
}
