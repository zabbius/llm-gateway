/**
 * Tests for the `openai-compatible` UI descriptor (ADR-017, ui-as-data):
 * the form fields, table columns, client-side validators and submit
 * semantics the management SPA renders from. The messages are pinned
 * verbatim — they are the refusals the operator reads in the in-modal
 * alert — and the submit/prefill flags pin the ADR-015/019 wire table as
 * UI behavior (apiKey omit-if-empty/keep, tlsFingerprint send-always/clear,
 * proxy omit-if-empty/keep).
 */
import { describe, expect, test } from "bun:test";
import { isHttpUrl, isHttpsUrl, isValidProxyUrl, openaiCompatibleUi, type UpstreamUiField } from "./ui.ts";

const field = (key: string): UpstreamUiField => openaiCompatibleUi.fields.find((f) => f.key === key) as UpstreamUiField;
const validate = (key: string) => (field(key) as { validate: (value: string, editing: boolean) => string | null }).validate;

describe("openaiCompatibleUi — descriptor shape", () => {
  test("fields render in form order with their labels and input kinds", () => {
    expect(openaiCompatibleUi.fields.map((f) => f.key)).toEqual(["baseUrl", "apiKey", "tlsFingerprint", "proxy"]);
    expect(openaiCompatibleUi.fields.map((f) => f.label)).toEqual(["baseUrl", "apiKey", "tlsFingerprint", "proxy"]);
    expect(openaiCompatibleUi.fields.map((f) => f.input)).toEqual(["text", "password", "monospace", "monospace"]);
  });

  test("apiKey is the only blank prefill; the pin and proxy pre-fill stored values", () => {
    expect(openaiCompatibleUi.fields.map((f) => f.editPrefill)).toEqual(["stored", "blank", "stored", "stored"]);
  });

  test("submit semantics follow the wire table: apiKey/proxy keep-on-empty, the pin always sends", () => {
    expect(openaiCompatibleUi.fields.map((f) => f.submit)).toEqual([
      "send-always",
      "omit-if-empty",
      "send-always-clear",
      "omit-if-empty",
    ]);
  });

  test("the pin field carries the ADR-016 Get affordance; the others do not", () => {
    expect(openaiCompatibleUi.fields.map((f) => f.tlsProbe === true)).toEqual([false, false, true, false]);
  });

  test("labels, notes, placeholders and hints are pinned", () => {
    expect(field("apiKey").editLabelNote).toBe("(пусто = не менять)");
    expect(field("tlsFingerprint").editLabelNote).toBe("(пусто = очистить)");
    expect(field("proxy").editLabelNote).toBe("(пусто = не менять)");
    expect(field("baseUrl").placeholder).toBe("https://api.example.com/v1");
    expect(field("apiKey").placeholder).toBe("provider API key");
    expect(field("apiKey").editPlaceholder).toBe("пусто = не менять (сейчас [Configured])");
    expect(field("tlsFingerprint").placeholder).toBe("optional SHA-256 pin");
    expect(field("proxy").placeholder).toBe("http://proxy.internal:8080 or socks5://127.0.0.1:1080");
    expect(field("apiKey").autoComplete).toBe("new-password");
    // per-mode hints
    expect(field("apiKey").hint?.create).toContain("Required on create");
    expect(field("apiKey").hint?.edit).toContain("Leave empty to keep the stored credential");
    expect(field("tlsFingerprint").hint?.edit).toContain("ADR-016");
    expect(field("proxy").hint?.create).toContain("Leave empty to connect directly");
    expect(field("proxy").hint?.edit).toContain("Leave empty to keep the stored proxy");
  });

  test("columns mirror the table: verbatim pins and proxy dash on null, the mask as text", () => {
    expect(openaiCompatibleUi.columns).toEqual([
      { key: "baseUrl", label: "baseUrl", render: "code", dashOnNull: false },
      { key: "apiKey", label: "apiKey", render: "text", dashOnNull: false },
      { key: "tlsFingerprint", label: "tls pin", render: "code", dashOnNull: true },
      { key: "proxy", label: "proxy", render: "code", dashOnNull: true },
    ]);
  });
});

describe("openaiCompatibleUi — client-side validators", () => {
  test("baseUrl: required, absolute http(s) only, refusals echo the rule", () => {
    const baseUrl = validate("baseUrl");
    expect(baseUrl("", false)).toBe("baseUrl is required.");
    expect(baseUrl("   ", false)).toBe("baseUrl is required.");
    expect(baseUrl("not-a-url", false)).toBe(
      'baseUrl "not-a-url" must be an absolute http(s) URL including the API root with "/v1" (e.g. http://localhost:8080/v1).',
    );
    expect(baseUrl("ftp://host/v1", true)).toContain("must be an absolute http(s) URL");
    expect(baseUrl("http://localhost:8080/v1", false)).toBeNull();
    expect(baseUrl("https://api.openai.com/v1", true)).toBeNull();
  });

  test("apiKey: required on create only — on edit an empty field keeps the stored credential", () => {
    const apiKey = validate("apiKey");
    expect(apiKey("", false)).toContain("apiKey is required on create");
    expect(apiKey("   ", false)).toContain("apiKey is required on create");
    expect(apiKey("", true)).toBeNull();
    expect(apiKey("sk-local", false)).toBeNull();
  });

  test("tlsFingerprint: no client-side grammar — the store re-validates authoritatively", () => {
    const pin = validate("tlsFingerprint");
    expect(pin("", false)).toBeNull();
    expect(pin("garbage", true)).toBeNull();
  });

  test("proxy: only a filled field is checked; the refusal names the rule, never the value", () => {
    const proxy = validate("proxy");
    expect(proxy("", false)).toBeNull(); // create: direct connection
    expect(proxy("   ", true)).toBeNull(); // edit: keep the stored proxy
    expect(proxy("http://user:pass@host:1", true)).toBe(
      "proxy must be an http:// or socks5:// URL with a non-empty host, an explicit port in 1–65535, and no username/password, path, query or fragment (e.g. http://proxy.internal:8080 or socks5://127.0.0.1:1080).",
    );
    expect(proxy("http://host", true)).not.toBeNull(); // no explicit port
    expect(proxy("socks5://127.0.0.1:1080", true)).toBeNull();
    expect(proxy("http://proxy.internal:8080", false)).toBeNull();
  });
});

describe("openaiCompatibleUi — browser-safe grammar mirrors", () => {
  test("isHttpUrl / isHttpsUrl / isValidProxyUrl mirror the store's helpers", () => {
    expect(isHttpUrl("http://host:1/v1")).toBe(true);
    expect(isHttpUrl("https://host:1/v1")).toBe(true);
    expect(isHttpUrl("ftp://host/v1")).toBe(false);
    expect(isHttpUrl("nope")).toBe(false);

    expect(isHttpsUrl("https://host:1/v1")).toBe(true);
    expect(isHttpsUrl("http://host:1/v1")).toBe(false);

    expect(isValidProxyUrl("http://p:8080")).toBe(true);
    expect(isValidProxyUrl("socks5://127.0.0.1:1080")).toBe(true);
    expect(isValidProxyUrl("http://p")).toBe(false);
    expect(isValidProxyUrl("http://u:x@p:8080")).toBe(false);
    expect(isValidProxyUrl("http://p:8080/x")).toBe(false);
    expect(isValidProxyUrl("https://p:8443")).toBe(false);
  });
});
