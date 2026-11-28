/**
 * The `openai-compatible` upstream's UI descriptor (ADR-018, ui-as-data):
 * the per-type form fields, table columns, labels, hints, client-side
 * validators and submit semantics of the management SPA's Upstreams section,
 * migrated verbatim from `web/src/sections/Upstreams.tsx` — where the SPA
 * still hard-codes them until the renderer consumes this descriptor
 * (temporary mirroring; the descriptor is the source of truth afterward).
 *
 * React-free, dependency-free, browser-safe pure TypeScript: the SPA bundle
 * imports this module directly, so nothing here may reach into
 * `src/config/` — the client-side grammar mirrors are declared locally,
 * exactly as the section used to declare them, and the store re-validates
 * every submission authoritatively.
 *
 * Submit semantics are the ADR-016 wire table as UI behavior: `apiKey` and
 * `proxy` ride the body only when filled (an emptied field is omitted, the
 * wire reads that as "keep the stored value"; the `[Configured]` mask is
 * never submitted and never pre-filled), while `tlsFingerprint` is always
 * submitted trimmed — an emptied field is the exact `""` clear signal
 * (ADR-017/020: the pin is served verbatim, pre-filled, no armed-clear
 * affordance exists).
 */

/** How one field's value is submitted (the wire grammar as UI behavior). */
export type UpstreamUiSubmit =
  /** Required field — rides every body, trimmed; an emptied field is refused client-side. */
  | "send-always"
  /** Emptied → omitted from the body → the wire keeps the stored value (absent on create = not set). */
  | "omit-if-empty"
  /** Always sent, trimmed; an emptied field is the exact `""` the wire reads as the clear signal. */
  | "send-always-clear";

/** How the edit form pre-fills a field from the redacted read. */
export type UpstreamUiEditPrefill =
  /** Left empty on edit — the stored value is never served back (credentials, ADR-013 D7). */
  | "blank"
  /** Pre-filled with the stored (redacted) value — verbatim, not secret (ADR-015/020). */
  | "stored";

/** One per-type form field of the editor modal. */
export interface UpstreamUiField {
  /** The config key the field edits (a descriptor field key, never `type`/`id` — the shell). */
  readonly key: string;
  /** The label text. */
  readonly label: string;
  /** The secondary label note shown on edit, e.g. "(пусто = не менять)". */
  readonly editLabelNote?: string;
  /** Input kind: plain text, a password-style masked input, or a monospace literal field. */
  readonly input: "text" | "password" | "monospace";
  /** The autocomplete hint for password inputs. */
  readonly autoComplete?: string;
  /** The placeholder on create. */
  readonly placeholder: string;
  /** The placeholder on edit (defaults to `placeholder`). */
  readonly editPlaceholder?: string;
  /** The bootstrap grid width class of the field's column. */
  readonly width: string;
  /** The under-field hint text, per mode; absent → no hint. */
  readonly hint?: { readonly create: string; readonly edit: string };
  /** The edit pre-fill behavior. */
  readonly editPrefill: UpstreamUiEditPrefill;
  /** The submit semantics. */
  readonly submit: UpstreamUiSubmit;
  /**
   * The client-side grammar pass over the raw field input (convenience
   * only — the store re-validates authoritatively): a refusal message, or
   * `null` when the input is acceptable. Field order is the check order.
   */
  readonly validate: (value: string, editing: boolean) => string | null;
  /**
   * The ADR-017 Get affordance: the gateway probes the form's current
   * `baseUrl` with a bare TLS handshake and fills the field with the
   * answered SPKI pin (https-only input — see {@linkcode isHttpsUrl}).
   */
  readonly tlsProbe?: boolean;
}

/** One per-type table column of the upstreams table. */
export interface UpstreamUiColumn {
  /** The redacted view key the column reads (a descriptor field key). */
  readonly key: string;
  /** The column header text. */
  readonly label: string;
  /** How a non-null value renders: plain text or a `<code>` literal. */
  readonly render: "text" | "code";
  /** A null (absent) redacted value renders as "—" instead of empty. */
  readonly dashOnNull: boolean;
}

/** The complete UI descriptor of the type: form fields, then table columns. */
export interface UpstreamUiDescriptor {
  readonly fields: readonly UpstreamUiField[];
  readonly columns: readonly UpstreamUiColumn[];
}

// ---------------------------------------------------------------------------
// client-side grammar mirrors (browser-safe, store re-validates)
// ---------------------------------------------------------------------------

/** The fixed mask replacing every credential in the management read — the display literal the wire refuses (mirrors `CONFIGURED_MASK`). */
const CONFIGURED_MASK = "[Configured]";

/** An absolute http(s) URL — the store's `baseUrl` rule (schema's `isHttpUrl`). */
export function isHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "http:" || url.protocol === "https:";
}

/** An absolute https URL — the fingerprint probe's input rule (ADR-017: the
 * probe IS a TLS handshake, so a plain-http endpoint has no pin to take). */
export function isHttpsUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:";
}

/** The proxy schemes the config grammar admits (ADR-015) — `https:` is not
 * among them; mirrors `PROXY_SCHEMES` in src/config/schema.ts. */
const PROXY_SCHEMES = ["http:", "socks5:"] as const;

/**
 * The port written in a proxy URL's authority, or `undefined` when none was
 * — read from the string rather than `URL.port`, which drops a port equal to
 * the scheme's default (`http://proxy:80` → `port === ""`); the grammar
 * requires the port to be stated explicitly. Mirrors the schema's helper.
 */
function explicitPort(value: string): string | undefined {
  const schemeEnd = value.indexOf("://");
  if (schemeEnd === -1) return undefined;
  const authority = value.slice(schemeEnd + 3).split(/[/?#]/, 1)[0] ?? "";
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  return /^(.*):([0-9]+)$/.exec(hostPort)?.[2];
}

/**
 * The outbound proxy grammar — mirrors `isValidProxyUrl` in
 * src/config/schema.ts, where the store re-validates authoritatively: an
 * absolute `http:` or `socks5:` URL with a non-empty host, an explicit port
 * in 1–65535, and no username/password, path (beyond `/`), query or
 * fragment (ADR-015).
 */
export function isValidProxyUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!(PROXY_SCHEMES as readonly string[]).includes(url.protocol)) return false;
  if (url.hostname === "") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.pathname !== "" && url.pathname !== "/") return false;
  if (url.search !== "" || url.hash !== "") return false;
  const port = Number(explicitPort(value));
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

// ---------------------------------------------------------------------------
// the descriptor
// ---------------------------------------------------------------------------

/**
 * The `openai-compatible` UI descriptor: the editor-modal fields (form
 * order = client-side check order) and the upstreams-table columns, byte
 * for byte the labels, hints, validators and semantics the SPA section
 * hard-codes today.
 */
export const openaiCompatibleUi: UpstreamUiDescriptor = {
  fields: [
    {
      key: "baseUrl",
      label: "baseUrl",
      input: "text",
      placeholder: "https://api.example.com/v1",
      width: "col-md-4",
      editPrefill: "stored",
      submit: "send-always",
      validate: (value: string): string | null => {
        const baseUrl = value.trim();
        if (baseUrl === "") return "baseUrl is required.";
        if (!isHttpUrl(baseUrl)) {
          return `baseUrl "${baseUrl}" must be an absolute http(s) URL including the API root with "/v1" (e.g. http://localhost:8080/v1).`;
        }
        return null;
      },
    },
    {
      key: "apiKey",
      label: "apiKey",
      editLabelNote: "(пусто = не менять)",
      input: "password",
      autoComplete: "new-password",
      placeholder: "provider API key",
      editPlaceholder: `пусто = не менять (сейчас ${CONFIGURED_MASK})`,
      width: "col-md-6",
      hint: {
        create:
          'Required on create — even a keyless local server takes any placeholder (e.g. "sk-local"); stored once, served back only as the mask.',
        edit: "Leave empty to keep the stored credential — the stored value is never served back.",
      },
      // Never pre-filled on edit: the mask is display fact, not a credential
      // (ADR-013 D7) — an empty field means "keep what is stored".
      editPrefill: "blank",
      submit: "omit-if-empty",
      validate: (value: string, editing: boolean): string | null => {
        // The grammar demands a non-empty apiKey on create even for a keyless
        // local server — the value rides upstream as the Bearer credential
        // only, so any placeholder works, but whitespace alone does not (the
        // store's own classification trims first); on edit an empty field
        // means "keep the stored credential" (D7) and needs no check.
        if (!editing && value.trim() === "") {
          return 'apiKey is required on create — even a keyless local server needs a non-empty value; any placeholder (e.g. "sk-local") works.';
        }
        return null;
      },
    },
    {
      key: "tlsFingerprint",
      label: "tlsFingerprint",
      editLabelNote: "(пусто = очистить)",
      input: "monospace",
      placeholder: "optional SHA-256 pin",
      width: "col-md-6",
      hint: {
        create: "Необязательный SPKI-пин (ADR-004); пусто = без пина.",
        edit:
          "Показан сохранённый пин — он публичен и выводится без маски (ADR-017). Очистите поле и сохраните, чтобы удалить пин.",
      },
      // The pin is served verbatim — public by construction (ADR-017) — so
      // the stored value is shown and editable; an emptied field is the
      // explicit `""` clear on submit.
      editPrefill: "stored",
      submit: "send-always-clear",
      tlsProbe: true,
      validate: (): string | null => null,
    },
    {
      key: "proxy",
      label: "proxy",
      editLabelNote: "(пусто = не менять)",
      input: "monospace",
      placeholder: "http://proxy.internal:8080 or socks5://127.0.0.1:1080",
      width: "col-md-12",
      hint: {
        create:
          "Optional outbound proxy (ADR-015): an `http://` or `socks5://` URL with an explicit port, no username/password. Leave empty to connect directly.",
        edit:
          "Optional outbound proxy (ADR-015): an `http://` or `socks5://` URL with an explicit port, no username/password. Shown as stored — it is not secret. Leave empty to keep the stored proxy.",
      },
      // The proxy is served verbatim (not secret — the grammar admits no
      // userinfo, ADR-015), so the current value is shown and editable;
      // empty still means "keep what is stored" on submit.
      editPrefill: "stored",
      submit: "omit-if-empty",
      validate: (value: string): string | null => {
        // An empty proxy field is valid — on create it means a direct
        // connection, on edit it keeps the stored proxy (the field is
        // omitted from the body) — so only a filled field is checked. The
        // refusal names the rule and never the typed value, like the
        // store's own proxy problem line (ADR-015: a pasted `user:pass@`
        // URL must not reach an error line).
        const proxy = value.trim();
        if (proxy !== "" && !isValidProxyUrl(proxy)) {
          return "proxy must be an http:// or socks5:// URL with a non-empty host, an explicit port in 1–65535, and no username/password, path, query or fragment (e.g. http://proxy.internal:8080 or socks5://127.0.0.1:1080).";
        }
        return null;
      },
    },
  ],
  columns: [
    { key: "baseUrl", label: "baseUrl", render: "code", dashOnNull: false },
    // The mask renders exactly as the read returned it.
    { key: "apiKey", label: "apiKey", render: "text", dashOnNull: false },
    // Verbatim, not masked: a pin is publicly derivable from the upstream's
    // own certificate (ADR-017); null is no pin.
    { key: "tlsFingerprint", label: "tls pin", render: "code", dashOnNull: true },
    // Verbatim, not masked: the proxy carries no credentials (ADR-015);
    // null is a direct connection.
    { key: "proxy", label: "proxy", render: "code", dashOnNull: true },
  ],
};
