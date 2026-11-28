/**
 * Tests for the shipped `openai-compatible` descriptor (ADR-018): the type
 * folder owns its config grammar, so its problem formulations, field
 * classes, masking decisions, validators and normalizers are proven here —
 * through the real engine (`validateGatewayConfig` / `validateUpstreamWrite`
 * with this module in the bundle), asserting the byte-identical problem
 * lines the schema used to hard-code. The engine's own behavior against
 * arbitrary descriptors is covered by `src/config/schema.test.ts` over the
 * fixtures; this suite pins the shipped grammar itself.
 */
import { describe, expect, test } from "bun:test";
import {
  CONFIGURED_MASK,
  validateGatewayConfig,
  validateUpstreamWrite,
} from "../../src/config/schema.ts";
import type { UpstreamConfig, UpstreamFieldDescriptor } from "../../src/config/schema.ts";
import { openaiCompatibleModule, OPENAI_COMPATIBLE_TYPE, OpenAICompatibleUpstream } from "./index.ts";
import { openaiCompatibleDescriptor } from "./config.ts";

/** The bundle carrying exactly the shipped module. */
const MODULES = [openaiCompatibleModule];

/** One valid upstream entry. */
function upstream(): Record<string, unknown> {
  return { type: "openai-compatible", id: "main", baseUrl: "https://api.openai.com/v1", apiKey: "sk-upstream" };
}

/** A config value valid except for the given upstream overrides (merged). */
function config(upstreamOverrides: Record<string, unknown> = {}): unknown {
  return { upstreams: [{ ...upstream(), ...upstreamOverrides }] };
}

/** A base64 SPKI-shaped pin: 32 bytes, standard alphabet. */
const VALID_PIN = Buffer.from(new Uint8Array(32).fill(0xab)).toString("base64");

/** One stored entry for the wire grammar's update context. */
function storedEntry(): UpstreamConfig {
  return {
    type: "openai-compatible",
    id: "main",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-stored",
    tlsFingerprint: VALID_PIN,
    proxy: "http://proxy.internal:8080",
  };
}

describe("openaiCompatibleModule — shape", () => {
  test("the module carries the type key, the descriptor and a constructing factory", () => {
    expect(OPENAI_COMPATIBLE_TYPE).toBe("openai-compatible");
    expect(openaiCompatibleModule.type).toBe(OPENAI_COMPATIBLE_TYPE);
    expect(openaiCompatibleModule.descriptor).toBe(openaiCompatibleDescriptor);
    const instance = openaiCompatibleModule.factory(upstream() as never, {
      info: () => {},
    } as never);
    expect(instance).toBeInstanceOf(OpenAICompatibleUpstream);
    expect(instance.id).toBe("main");
  });

  test("the descriptor declares exactly the four grammar fields, in serialization order", () => {
    expect(openaiCompatibleDescriptor.fields.map((field) => field.key)).toEqual([
      "baseUrl",
      "apiKey",
      "tlsFingerprint",
      "proxy",
    ]);
    expect(openaiCompatibleDescriptor.fields.map((field) => field.class)).toEqual([
      "verbatim",
      "required-credential",
      "optional-pin-like",
      "optional-pin-like",
    ]);
    expect(openaiCompatibleDescriptor.fields.map((field) => field.masking)).toEqual([
      "verbatim",
      "masked",
      "verbatim",
      "verbatim",
    ]);
  });
});

describe("openaiCompatibleDescriptor — field validators", () => {
  const field = (key: string): UpstreamFieldDescriptor =>
    openaiCompatibleDescriptor.fields.find((f) => f.key === key) as UpstreamFieldDescriptor;

  test("baseUrl: absolute http(s) URLs only", () => {
    const baseUrl = field("baseUrl");
    expect(baseUrl.validate("http://localhost:8080/v1")).toBe(true);
    expect(baseUrl.validate("https://api.openai.com/v1")).toBe(true);
    expect(baseUrl.validate("ftp://api.openai.com/v1")).toBe(false);
    expect(baseUrl.validate("api.openai.com/v1")).toBe(false);
    expect(baseUrl.validate("//api.openai.com/v1")).toBe(false);
    expect(baseUrl.validate(42)).toBe(false);
  });

  test("apiKey: a non-empty (non-whitespace-only) string", () => {
    const apiKey = field("apiKey");
    expect(apiKey.validate("sk-local")).toBe(true);
    expect(apiKey.validate("  sk  ")).toBe(true);
    expect(apiKey.validate("   ")).toBe(false);
    expect(apiKey.validate("")).toBe(false);
    expect(apiKey.validate(42)).toBe(false);
  });

  test("tlsFingerprint: base64 decoding to exactly 32 bytes", () => {
    const pin = field("tlsFingerprint");
    expect(pin.validate(VALID_PIN)).toBe(true);
    expect(pin.validate("")).toBe(true); // "no pin" — the empty normalization
    expect(pin.validate(Buffer.from(new Uint8Array(31)).toString("base64"))).toBe(false);
    expect(pin.validate("not base64!!")).toBe(false);
    expect(pin.validate(42)).toBe(false);
  });

  test("proxy: http:/socks5: URLs with an explicit port and no extras", () => {
    const proxy = field("proxy");
    expect(proxy.validate("http://proxy.internal:8080")).toBe(true);
    expect(proxy.validate("socks5://127.0.0.1:1080")).toBe(true);
    expect(proxy.validate("")).toBe(false); // never reaches the validator: the normalizer reads "" as "not set"
    expect(proxy.validate("http://proxy.internal")).toBe(false); // no explicit port
    expect(proxy.validate("https://proxy.internal:8443")).toBe(false); // scheme not admitted
    expect(proxy.validate("http://user:pass@proxy.internal:8080")).toBe(false);
    expect(proxy.validate("http://proxy.internal:8080/path")).toBe(false);
    expect(proxy.validate(42)).toBe(false);
  });
});

describe("openaiCompatibleDescriptor — normalizers", () => {
  const field = (key: string): UpstreamFieldDescriptor =>
    openaiCompatibleDescriptor.fields.find((f) => f.key === key) as UpstreamFieldDescriptor;

  test("baseUrl strips one trailing slash", () => {
    const baseUrl = field("baseUrl");
    expect(baseUrl.normalize!("https://api.openai.com/v1/")).toBe("https://api.openai.com/v1");
    expect(baseUrl.normalize!("https://api.openai.com/v1")).toBe("https://api.openai.com/v1");
    expect(baseUrl.normalize!("https://api.openai.com/v1//")).toBe("https://api.openai.com/v1/");
  });

  test("tlsFingerprint strips whitespace; the empty reading is 'not set'", () => {
    const pin = field("tlsFingerprint");
    expect(pin.normalize!(`  ${VALID_PIN.slice(0, 8)}\n${VALID_PIN.slice(8)}  `)).toBe(VALID_PIN);
    expect(pin.normalize!("")).toBeUndefined();
    expect(pin.normalize!("   ")).toBeUndefined(); // the clear-on-write path's reading
  });

  test("proxy trims; the empty reading is 'not set' (a direct connection)", () => {
    const proxy = field("proxy");
    expect(proxy.normalize!("  http://proxy.internal:8080  ")).toBe("http://proxy.internal:8080");
    expect(proxy.normalize!("")).toBeUndefined();
    expect(proxy.normalize!("   ")).toBeUndefined();
  });
});

describe("the shipped grammar through the engine — FILE problem lines", () => {
  test("problems compose as `upstreams[i]: <key> <descriptor text>`, byte-identical", () => {
    const validated = validateGatewayConfig(
      config({
        baseUrl: "not-a-url",
        apiKey: "   ",
        tlsFingerprint: "   ",
        proxy: "https://proxy.internal:8443",
      }),
      MODULES,
    );
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.problems).toEqual([
      'upstreams[0]: baseUrl "not-a-url" must be an absolute http(s) URL including the API root with "/v1"',
      "upstreams[0]: apiKey must be a non-empty string",
      'upstreams[0]: tlsFingerprint must not be whitespace-only — omit the key, use null or "" for no value',
      "upstreams[0]: proxy must be an http: or socks5: URL with a non-empty host, an explicit port in 1-65535, no username/password, and no path, query or fragment",
    ]);
  });

  test("the pin's non-string and invalid formulations fire as declared", () => {
    const notString = validateGatewayConfig(config({ tlsFingerprint: 42 }), MODULES);
    const invalid = validateGatewayConfig(config({ tlsFingerprint: Buffer.from(new Uint8Array(31)).toString("base64") }), MODULES);
    expect(notString.ok).toBe(false);
    expect(invalid.ok).toBe(false);
    if (notString.ok || invalid.ok) return;
    expect(notString.problems).toEqual([
      "upstreams[0]: tlsFingerprint must be a string — base64 of the SHA-256 SPKI digest (32 bytes)",
    ]);
    expect(invalid.problems).toEqual([
      "upstreams[0]: tlsFingerprint must be base64 (standard alphabet) decoding to exactly 32 bytes — compute it with tools/tls-fingerprint.ts",
    ]);
  });

  test("a missing required key is the engine's formulation; the normalized entry is descriptor-projected", () => {
    const missing = validateGatewayConfig(
      { upstreams: [{ type: "openai-compatible", id: "main", baseUrl: "https://api.openai.com/v1" }] },
      MODULES,
    );
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.problems).toEqual(['upstreams[0]: missing required key "apiKey"']);

    const validated = validateGatewayConfig(
      config({ tlsFingerprint: VALID_PIN, proxy: "socks5://127.0.0.1:1080" }),
      MODULES,
    );
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(Object.keys(validated.config.upstreams[0] as object)).toEqual([
      "type",
      "id",
      "baseUrl",
      "apiKey",
      "tlsFingerprint",
      "proxy",
    ]);
    // the baseUrl normalization rode along
    expect((validated.config.upstreams[0] as { baseUrl: string }).baseUrl).toBe("https://api.openai.com/v1");
  });
});

describe("the shipped grammar through the engine — WIRE behavior (ADR-016)", () => {
  test("apiKey: keep on absent; refuse the mask, the clear signal and whitespace-only", () => {
    const existing = storedEntry();
    const update = { type: "openai-compatible", baseUrl: "https://api.openai.com/v1" };

    const keep = validateUpstreamWrite(update, { others: [], existing }, MODULES);
    expect(keep.ok).toBe(true);
    if (keep.ok) expect(keep.value.apiKey).toBe("sk-stored");

    const mask = validateUpstreamWrite({ ...update, apiKey: CONFIGURED_MASK }, { others: [], existing }, MODULES);
    const cleared = validateUpstreamWrite({ ...update, apiKey: "" }, { others: [], existing }, MODULES);
    const blank = validateUpstreamWrite({ ...update, apiKey: "   " }, { others: [], existing }, MODULES);
    expect(mask.ok).toBe(false);
    expect(cleared.ok).toBe(false);
    expect(blank.ok).toBe(false);
    if (mask.ok || cleared.ok || blank.ok) return;
    expect(mask.problems).toEqual([
      `upstream: apiKey must not be the literal "${CONFIGURED_MASK}" mask — send the real credential, or omit the field to keep the stored one`,
    ]);
    expect(cleared.problems).toEqual([
      "upstream: apiKey cannot be cleared — an upstream requires a credential; send a new value, or omit the field to keep the stored one",
    ]);
    expect(blank.problems).toEqual([
      "upstream: apiKey must not be whitespace-only — send the real credential, or omit the field to keep the stored one",
    ]);
  });

  test("tlsFingerprint/proxy: keep on absent, clear on null or \"\", refuse whitespace-only", () => {
    const existing = storedEntry();
    const update = { type: "openai-compatible", baseUrl: "https://api.openai.com/v1" };

    const keep = validateUpstreamWrite(update, { others: [], existing }, MODULES);
    expect(keep.ok).toBe(true);
    if (keep.ok) {
      expect(keep.value.tlsFingerprint).toBe(VALID_PIN);
      expect(keep.value.proxy).toBe("http://proxy.internal:8080");
    }

    const cleared = validateUpstreamWrite(
      { ...update, tlsFingerprint: null, proxy: "" },
      { others: [], existing },
      MODULES,
    );
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.value.tlsFingerprint).toBeUndefined();
      expect(cleared.value.proxy).toBeUndefined();
    }

    const blank = validateUpstreamWrite(
      { ...update, tlsFingerprint: "  ", proxy: "\t" },
      { others: [], existing },
      MODULES,
    );
    expect(blank.ok).toBe(false);
    if (blank.ok) return;
    expect(blank.problems).toEqual([
      "upstream: tlsFingerprint must not be whitespace-only — send null or an empty string to clear, or a real value",
      "upstream: proxy must not be whitespace-only — send null or an empty string to clear, or a real value",
    ]);
  });

  test("a create: apiKey is required (any placeholder), the pin-like empties are 'not set'", () => {
    const created = validateUpstreamWrite(
      {
        type: "openai-compatible",
        id: "local",
        baseUrl: "http://localhost:8080/v1",
        apiKey: "sk-local",
        tlsFingerprint: "",
        proxy: null,
      },
      { others: [] },
      MODULES,
    );
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.value.tlsFingerprint).toBeUndefined();
      expect(created.value.proxy).toBeUndefined();
    }

    const keyless = validateUpstreamWrite(
      { type: "openai-compatible", id: "local", baseUrl: "http://localhost:8080/v1" },
      { others: [] },
      MODULES,
    );
    expect(keyless.ok).toBe(false);
    if (keyless.ok) return;
    expect(keyless.problems).toEqual(['upstream: missing required key "apiKey"']);
  });
});
