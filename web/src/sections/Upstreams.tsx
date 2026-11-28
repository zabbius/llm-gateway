/**
 * Upstreams section — the upstreams collection's management surface
 * (ADR-013): every configured upstream in config order (id, type, probe
 * outcome, reason, baseUrl verbatim, the credential and pin masks exactly
 * as the redacted view serves them) plus create / edit / delete, and the
 * per-upstream live-model facility: "Load models" (`GET
 * /api/upstreams/:id/models?discover=1`, ADR-010 as amended by ADR-010 —
 * the live catalog, filterable by model id, every id click-to-copy: the
 * unprefixed provider name that `models[].routes[].model` in config
 * expects; the `discover=1` fetch also swaps the upstream's metadata
 * slice, visible in the Models section's `meta` rows on their next read,
 * retain-last-good on failure — the former standalone "Discover" button
 * is folded into this one affordance).
 *
 * The form is a modal pop-up over the table (the shared EditorModal; the
 * static backdrop and the disabled Esc keep a typed editing session —
 * closing is explicit via Cancel or the header close button): create
 * fills every field, edit
 * disables the immutable id and leaves the key fields empty — an empty
 * `apiKey` (after trimming) is omitted from the request body, which the
 * boundary reads as "keep the stored credential" (ADR-013 D7; sending the
 * `[Configured]` mask back is refused, so the field is never pre-filled;
 * a whitespace-only value is the store's `400`, so the field is trimmed
 * before the emptiness decision and a filled one is sent trimmed, like the
 * proxy). The outbound
 * `proxy` (ADR-015) is served verbatim — it is not secret, the grammar
 * admits no userinfo — so the edit form pre-fills it; an empty field is
 * omitted the same way (keep the stored proxy on edit, a direct connection
 * on create), and a filled one is grammar-checked client-side.
 * The `tlsFingerprint` field carries one affordance of its own (ADR-017):
 * Get — the gateway probes the form's current `baseUrl` with a bare TLS
 * handshake (`POST /api/tls-fingerprint`, https-only, direct connection,
 * the probe budget) and the answered SPKI pin fills the field. The pin is
 * not a secret — the view serves it verbatim (ADR-017) — so the edit form
 * pre-fills it and the save submits it always, trimmed: an emptied field
 * is the exact `""` the wire reads as the ADR-016 clear signal, and "keep"
 * is the stored value riding along untouched — no armed-clear affordance
 * exists. A probe failure lands in the shared in-modal alert. The
 * blocking
 * probe's outcome arrives as data in the create/update answer (D8) and is
 * rendered next to the save confirmation. Client-side checks mirror the
 * store's create grammar (the id pattern, the absolute http(s) baseUrl, the
 * non-empty create apiKey, the http:/socks5: proxy URL with its explicit
 * port) and surface their refusals as the in-modal
 * alert — a refused create is operator-readable, never a silent no-op.
 * Every failure — including a `409`
 * `resource_in_use` delete — surfaces as an alert carrying the OpenAI
 * envelope's message. Deletion is confirmed through the shared
 * ConfirmModal (Esc / backdrop / Cancel dismiss; only Delete proceeds).
 */
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Copy, Download, Fingerprint, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Alert, Badge, Button, Card, Form, Spinner, Table } from "react-bootstrap";
import {
  CONFIGURED_MASK,
  createUpstream,
  deleteUpstream,
  fetchUpstreamModels,
  fetchUpstreams,
  probeTlsFingerprint,
  updateUpstream,
  type ManagedUpstream,
  type UpstreamModel,
  type UpstreamWriteRequest,
  type UpstreamWriteResponse,
} from "../api.ts";
import { ConfirmModal, type ConfirmDialog } from "../ui/ConfirmModal.tsx";
import { EditorModal } from "../ui/EditorModal.tsx";

/** The one upstream implementation type the config grammar accepts today. */
const UPSTREAM_TYPES = ["openai-compatible"] as const;

/** One open editor: `null` = closed, `NEW` = create, otherwise the id being edited. */
const NEW_UPSTREAM = Symbol("new");
type Editor = null | typeof NEW_UPSTREAM | string;

/** Which fields the create form starts with; edit pre-fills everything but the key field. */
interface FormState {
  type: string;
  id: string;
  baseUrl: string;
  apiKey: string;
  tlsFingerprint: string;
  proxy: string;
}

const EMPTY_FORM: FormState = {
  type: UPSTREAM_TYPES[0],
  id: "",
  baseUrl: "",
  apiKey: "",
  tlsFingerprint: "",
  proxy: "",
};

function formFor(upstream: ManagedUpstream): FormState {
  return {
    type: upstream.type,
    id: upstream.id,
    baseUrl: upstream.baseUrl,
    // Never pre-fill the key field: the mask is display fact, not a
    // credential (D7) — empty means "keep what is stored".
    apiKey: "",
    // The pin is served verbatim — public by construction (ADR-017) — so
    // the stored value is shown and editable; an emptied field is the
    // explicit `""` clear on submit.
    tlsFingerprint: upstream.tlsFingerprint ?? "",
    // The proxy is served verbatim (not secret — the grammar admits no
    // userinfo, ADR-015), so the current value is shown and editable;
    // empty still means "keep what is stored" on submit.
    proxy: upstream.proxy ?? "",
  };
}

/**
 * The upstream id grammar — mirrors `UPSTREAM_ID_PATTERN` in
 * src/config/schema.ts, where the store re-validates authoritatively:
 * lowercase letters, digits, hyphens; never "/" (ids ride URL paths).
 */
const UPSTREAM_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** An absolute http(s) URL — the store's `baseUrl` rule (schema's `isHttpUrl`). */
function isHttpUrl(value: string): boolean {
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
function isHttpsUrl(value: string): boolean {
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
function isValidProxyUrl(value: string): boolean {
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

/**
 * The client-side pass over the store's entry grammar — convenience only,
 * exactly like the Models section's: every violation surfaces as a visible
 * in-modal alert, never a silent refusal (a refused create stays
 * operator-readable — the SPA contract's "never silent" rule), and the
 * store re-validates the submitted body authoritatively (its value-free
 * `400` problem lines land as the alert through the same error state).
 */
function validateForm(form: FormState, editing: boolean): string | null {
  if (!editing) {
    const id = form.id.trim();
    if (id === "") return "id is required.";
    if (!UPSTREAM_ID_PATTERN.test(id)) {
      return `id "${id}" must match ^[a-z0-9][a-z0-9-]*$ (lowercase letters, digits, hyphens; never "/").`;
    }
  }
  const baseUrl = form.baseUrl.trim();
  if (baseUrl === "") return "baseUrl is required.";
  if (!isHttpUrl(baseUrl)) {
    return `baseUrl "${baseUrl}" must be an absolute http(s) URL including the API root with "/v1" (e.g. http://localhost:8080/v1).`;
  }
  // The grammar demands a non-empty apiKey on create even for a keyless
  // local server — the value rides upstream as the Bearer credential only,
  // so any placeholder works, but whitespace alone does not (the store's
  // own classification trims first); on edit an empty field means "keep the
  // stored credential" (D7) and needs no check.
  if (!editing && form.apiKey.trim() === "") {
    return 'apiKey is required on create — even a keyless local server needs a non-empty value; any placeholder (e.g. "sk-local") works.';
  }
  // An empty proxy field is valid — on create it means a direct connection,
  // on edit it keeps the stored proxy (the field is omitted from the body)
  // — so only a filled field is checked. The refusal names the rule and
  // never the typed value, like the store's own proxy problem line
  // (ADR-015: a pasted `user:pass@` URL must not reach an error line).
  const proxy = form.proxy.trim();
  if (proxy !== "" && !isValidProxyUrl(proxy)) {
    return "proxy must be an http:// or socks5:// URL with a non-empty host, an explicit port in 1–65535, and no username/password, path, query or fragment (e.g. http://proxy.internal:8080 or socks5://127.0.0.1:1080).";
  }
  return null;
}

/** One upstream's live listing state within this section visit. */
type Listing =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "loaded"; models: readonly UpstreamModel[]; fetchedAt: string };

/** Clipboard write with a plain-DOM fallback for non-secure contexts. */
async function copyText(text: string): Promise<void> {
  if (navigator.clipboard !== undefined) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    if (!document.execCommand("copy")) throw new Error("copy unavailable");
  } finally {
    document.body.removeChild(textarea);
  }
}

/** A model id rendered as a click-to-copy control with transient feedback. */
function CopyableModelId({ id }: { id: string }): ReactNode {
  const [copied, setCopied] = useState(false);

  const copy = useCallback(async (): Promise<void> => {
    try {
      await copyText(id);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }, [id]);

  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      className="p-0 text-start align-baseline"
      onClick={() => void copy()}
      title={`Copy model id "${id}"`}
    >
      <Copy aria-hidden="true" className="me-1 align-middle" size={12} />
      <code>{copied ? "copied ✓" : id}</code>
    </Button>
  );
}

/** The filtered, click-to-copy model table of one loaded listing. */
function ModelList({ models, upstreamId }: { models: readonly UpstreamModel[]; upstreamId: string }): ReactNode {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const visible = needle === ""
    ? models
    : models.filter((model) => typeof model.id === "string" && model.id.toLowerCase().includes(needle));

  return (
    <>
      <Form.Control
        type="search"
        size="sm"
        className="mb-2"
        placeholder="Filter by model id…"
        aria-label={`Filter models of upstream ${upstreamId}`}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {models.length === 0 ? (
        <p className="text-body-secondary small mb-0">The upstream reports no models.</p>
      ) : visible.length === 0 ? (
        <p className="text-body-secondary small mb-0">No models match “{query.trim()}”.</p>
      ) : (
        <Table size="sm" className="align-middle mb-2">
          <thead>
            <tr>
              <th scope="col">model id</th>
              <th scope="col">owned_by</th>
              <th scope="col">created</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((model) => (
              <tr key={model.id}>
                <td>
                  <CopyableModelId id={model.id} />
                </td>
                <td>{model.owned_by}</td>
                <td>
                  {typeof model.created === "number"
                    ? new Date(model.created * 1000).toLocaleString()
                    : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <p className="text-body-secondary small mb-0">
        Click a model id to copy it — paste it as a route’s <code>model</code> on the Models
        form, with <code>routes[].upstream</code> = <code>{upstreamId}</code>.
      </p>
    </>
  );
}

/** One upstream card: probe state and its on-demand live listing — the one
 * "Load models" affordance (its fetch carries `?discover=1`, so every load
 * also refreshes the metadata slice, ADR-010). */
function UpstreamCard({
  upstream,
  listing,
  onLoad,
}: {
  upstream: ManagedUpstream;
  listing: Listing;
  onLoad: (upstreamId: string) => void;
}): ReactNode {
  const loading = listing.kind === "loading";
  return (
    <Card className="mb-3">
      <Card.Header className="d-flex align-items-center justify-content-between gap-2">
        <span className="d-flex align-items-center gap-2">
          <code>{upstream.id}</code>
          <span className="text-body-secondary">{upstream.type}</span>
          {upstream.probe !== undefined && (
            <Badge bg={upstream.probe === "ok" ? "success" : "danger"} text="white">
              {upstream.probe}
            </Badge>
          )}
        </span>
        <span className="d-flex align-items-center gap-2">
          <Button
            type="button"
            variant="outline-primary"
            size="sm"
            className="d-inline-flex align-items-center gap-1"
            onClick={() => onLoad(upstream.id)}
            disabled={loading}
          >
            {loading && <Spinner as="span" size="sm" aria-hidden="true" />}
            <Download aria-hidden="true" size={14} />
            {listing.kind === "loaded" ? "Reload models" : "Load models"}
          </Button>
        </span>
      </Card.Header>
      <Card.Body>
        {listing.kind === "idle" && (
          <p className="text-body-secondary small mb-0">
            Not loaded yet — “Load models” fetches the upstream’s current catalog live.
          </p>
        )}
        {listing.kind === "error" && (
          <Alert variant="danger" className="py-2 small mb-0">
            Failed to load models: {listing.message}
          </Alert>
        )}
        {listing.kind === "loaded" && (
          <>
            <p className="text-body-secondary small mb-2">
              {listing.models.length} model{listing.models.length === 1 ? "" : "s"} · fetched{" "}
              {new Date(listing.fetchedAt).toLocaleString()}
            </p>
            <ModelList models={listing.models} upstreamId={upstream.id} />
          </>
        )}
      </Card.Body>
    </Card>
  );
}

export function UpstreamsSection(): ReactNode {
  const [upstreams, setUpstreams] = useState<readonly ManagedUpstream[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [editor, setEditor] = useState<Editor>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  /** The saved entry's probe verdict (D8) — data next to the confirmation. */
  const [probe, setProbe] = useState<UpstreamWriteResponse["probe"] | null>(null);
  /** The Get button's in-flight probe (POST /api/tls-fingerprint, ADR-017). */
  const [probing, setProbing] = useState(false);
  /** Per-upstream live listing state ("Load models", ADR-010 as amended by
   * ADR-010 — the fetch carries `?discover=1` and refreshes the slice). */
  const [listings, setListings] = useState<Record<string, Listing>>({});
  /** The pending delete confirmation — open exactly while non-null (ConfirmModal). */
  const [dialog, setDialog] = useState<ConfirmDialog | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setUpstreams((await fetchUpstreams()).upstreams);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openCreate = (): void => {
    setProbe(null);
    setError(null);
    setForm(EMPTY_FORM);
    setProbing(false);
    setEditor(NEW_UPSTREAM);
  };

  const openEdit = (upstream: ManagedUpstream): void => {
    setProbe(null);
    setError(null);
    setForm(formFor(upstream));
    setProbing(false);
    setEditor(upstream.id);
  };

  const close = (): void => {
    setEditor(null);
    setForm(EMPTY_FORM);
    setProbe(null);
    setError(null);
    setProbing(false);
  };

  /** The editor's Get affordance (ADR-017): the gateway probes the form's
   * current `baseUrl` with a bare TLS handshake and answers the SPKI pin,
   * filled into the field. The failure lands in the same in-modal alert a
   * refused save uses. */
  const getFingerprint = (): void => {
    const url = form.baseUrl.trim();
    if (!isHttpsUrl(url) || probing || busy) return;
    setError(null);
    setProbing(true);
    void (async (): Promise<void> => {
      try {
        const answer = await probeTlsFingerprint({ url });
        setForm((current) => ({ ...current, tlsFingerprint: answer.pin }));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setProbing(false);
      }
    })();
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (busy) return;
    const editing = typeof editor === "string";
    const body: UpstreamWriteRequest = {
      type: form.type,
      id: form.id.trim(),
      baseUrl: form.baseUrl.trim(),
      // Empty = unchanged (D7) for the masked, keep-on-empty fields: apiKey
      // and proxy ride the body only when filled — an absent field keeps
      // the stored value, the mask literal is never submitted, and a filled
      // one is sent trimmed (the store's own normalization); "empty" is
      // decided after trimming, so a whitespace-only field is omitted,
      // never sent as typed. The pin is the deliberate exception (ADR-017):
      // the view serves it honestly and the form pre-fills it, so the field
      // carries its content verbatim — trimmed, always present; an emptied
      // field is the exact `""` the wire reads as the ADR-016 clear signal
      // (on create `""` is simply "not set"), and "keep" is the stored
      // value riding along untouched.
      ...(form.apiKey.trim() !== "" ? { apiKey: form.apiKey.trim() } : {}),
      tlsFingerprint: form.tlsFingerprint.trim(),
      // The proxy follows the same rule (ADR-015): filled → submitted
      // (trimmed, the store's own normalization); empty → omitted, so
      // create means a direct connection and edit keeps the stored proxy.
      ...(form.proxy.trim() !== "" ? { proxy: form.proxy.trim() } : {}),
    };
    // The client-side grammar pass — a refusal lands as the in-modal alert,
    // never a silent no-op; the store stays authoritative on the body.
    const problem = validateForm(form, editing);
    if (problem !== null) {
      setError(problem);
      return;
    }

    setBusy(true);
    setProbe(null);
    void (async (): Promise<void> => {
      try {
        const answer = editing
          ? await updateUpstream(editor as string, body)
          : await createUpstream(body);
        setProbe(answer.probe);
        setEditor(null);
        setForm(EMPTY_FORM);
        await refresh();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    })();
  };

  const remove = (upstream: ManagedUpstream): void => {
    setDialog({
      title: "Delete upstream",
      body: (
        <>
          Delete upstream <code>{upstream.id}</code>?
        </>
      ),
      confirmLabel: "Delete",
      destructive: true,
      onConfirm: () => {
        setDialog(null);
        setBusy(true);
        setError(null);
        void (async (): Promise<void> => {
          try {
            await deleteUpstream(upstream.id);
            await refresh();
          } catch (cause) {
            // The 409 resource_in_use envelope's message (the referencing
            // models) and every other refusal land here, as an alert.
            setError(cause instanceof Error ? cause.message : String(cause));
          } finally {
            setBusy(false);
          }
        })();
      },
    });
  };

  /** One live listing per upstream, on the explicit "Load models" click —
   * the fetch carries `?discover=1` (ADR-010): a successful load also swaps
   * the upstream's metadata slice, so the refreshed minima fold into the
   * Models section's `meta` rows on their next read (no re-read on this
   * tab); a failure answers the 502 envelope, and retain-last-good keeps
   * the previous slice serving. */
  const load = useCallback((upstreamId: string): void => {
    setListings((current) => ({ ...current, [upstreamId]: { kind: "loading" } }));
    void (async (): Promise<void> => {
      try {
        const listing = await fetchUpstreamModels(upstreamId, { discover: true });
        setListings((current) => ({
          ...current,
          [upstreamId]: {
            kind: "loaded",
            models: listing.models,
            fetchedAt: listing.fetchedAt,
          },
        }));
      } catch (cause) {
        setListings((current) => ({
          ...current,
          [upstreamId]: {
            kind: "error",
            message: cause instanceof Error ? cause.message : String(cause),
          },
        }));
      }
    })();
  }, []);

  const editing = typeof editor === "string";

  return (
    <section aria-labelledby="upstreams-heading">
      <div className="d-flex align-items-center justify-content-between mb-2">
        <h1 className="h3 mb-0" id="upstreams-heading">
          Upstreams
        </h1>
        <span className="d-flex align-items-center gap-2">
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="d-inline-flex align-items-center gap-1"
            onClick={openCreate}
            disabled={editor !== null}
          >
            <Plus aria-hidden="true" size={14} />
            Add upstream
          </Button>
          <Button
            type="button"
            variant="outline-secondary"
            size="sm"
            className="d-inline-flex align-items-center gap-1"
            onClick={() => void refresh()}
            disabled={loading || editor !== null}
          >
            <RefreshCw aria-hidden="true" size={14} />
            Refresh
          </Button>
        </span>
      </div>
      <p className="text-body-secondary">
        Every configured upstream, in config order — create, edit, or delete;
        changes write through to config.json and hot-apply without a restart.
        Each card loads the upstream’s live model catalog on demand — the
        load also refreshes that upstream’s metadata slice.
      </p>

      {/* Page-level failures (refresh, delete) — submit errors render inside the editor modal. */}
      {editor === null && error !== null && <Alert variant="danger">{error}</Alert>}

      {probe !== null && (
        <Alert variant={probe.ok ? "success" : "warning"} className="py-2" role="status">
          Saved. Probe: {probe.ok ? "ok" : `failed — ${probe.reason ?? "unknown reason"}`}
        </Alert>
      )}

      {loading && (
        <div className="d-flex justify-content-center py-5" role="status">
          <Spinner animation="border" aria-hidden="true" />
          <span className="visually-hidden">Loading…</span>
        </div>
      )}

      {!loading && upstreams !== null && (
        upstreams.length === 0 ? (
          <p className="text-body-secondary">No upstreams configured — add the first one.</p>
        ) : (
          <Table className="align-middle">
            <thead>
              <tr>
                <th scope="col">id</th>
                <th scope="col">type</th>
                <th scope="col">probe</th>
                <th scope="col">reason</th>
                <th scope="col">baseUrl</th>
                <th scope="col">apiKey</th>
                <th scope="col">tls pin</th>
                <th scope="col">proxy</th>
                <th scope="col">actions</th>
              </tr>
            </thead>
            <tbody>
              {upstreams.map((upstream) => (
                <tr key={upstream.id}>
                  <td>
                    <code>{upstream.id}</code>
                  </td>
                  <td>{upstream.type}</td>
                  <td>
                    {upstream.probe === undefined ? (
                      "—"
                    ) : (
                      <Badge bg={upstream.probe === "ok" ? "success" : "danger"} text="white">
                        {upstream.probe}
                      </Badge>
                    )}
                  </td>
                  <td>{upstream.reason ?? "—"}</td>
                  <td>
                    <code>{upstream.baseUrl}</code>
                  </td>
                  {/* The mask renders exactly as the read returned it. */}
                  <td>{upstream.apiKey}</td>
                  {/* Verbatim, not masked: a pin is publicly derivable from
                      the upstream's own certificate (ADR-017); null is no pin. */}
                  <td>{upstream.tlsFingerprint === null ? "—" : <code>{upstream.tlsFingerprint}</code>}</td>
                  {/* Verbatim, not masked: the proxy carries no credentials
                      (ADR-015); null is a direct connection. */}
                  <td>{upstream.proxy === null ? "—" : <code>{upstream.proxy}</code>}</td>
                  <td>
                    <span className="d-inline-flex gap-1">
                      <Button
                        type="button"
                        variant="outline-secondary"
                        size="sm"
                        className="d-inline-flex align-items-center gap-1"
                        onClick={() => openEdit(upstream)}
                        disabled={editor !== null}
                      >
                        <Pencil aria-hidden="true" size={14} />
                        Edit
                      </Button>
                      <Button
                        type="button"
                        variant="outline-danger"
                        size="sm"
                        className="d-inline-flex align-items-center gap-1"
                        onClick={() => remove(upstream)}
                        disabled={busy || editor !== null}
                      >
                        <Trash2 aria-hidden="true" size={14} />
                        Delete
                      </Button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )
      )}

      {!loading && upstreams !== null && upstreams.length > 0 && (
        <>
          {upstreams.map((upstream) => (
            <UpstreamCard
              key={upstream.id}
              upstream={upstream}
              listing={listings[upstream.id] ?? { kind: "idle" }}
              onLoad={load}
            />
          ))}
        </>
      )}

      {/* The create/edit editor — the shared EditorModal shell over the table. */}
      <EditorModal
        show={editor !== null}
        title={editing ? `Edit upstream ${editor}` : "Add upstream"}
        editing={editing}
        busy={busy}
        onClose={close}
        onSubmit={submit}
      >
          {error !== null && <Alert variant="danger">{error}</Alert>}
          <div className="row g-3">
            <Form.Group as="div" className="col-md-4" controlId="upstream-type">
              <Form.Label>type</Form.Label>
              <Form.Select
                value={form.type}
                onChange={(event) => setForm({ ...form, type: event.target.value })}
              >
                {UPSTREAM_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </Form.Select>
            </Form.Group>
            <Form.Group as="div" className="col-md-4" controlId="upstream-id">
              <Form.Label>id</Form.Label>
              <Form.Control
                value={form.id}
                onChange={(event) => setForm({ ...form, id: event.target.value })}
                disabled={editing}
              />
              {editing && (
                <div className="form-text">The id is immutable — the path parameter owns it.</div>
              )}
            </Form.Group>
            <Form.Group as="div" className="col-md-4" controlId="upstream-base-url">
              <Form.Label>baseUrl</Form.Label>
              <Form.Control
                value={form.baseUrl}
                onChange={(event) => setForm({ ...form, baseUrl: event.target.value })}
                placeholder="https://api.example.com/v1"
              />
            </Form.Group>
            <Form.Group as="div" className="col-md-6" controlId="upstream-api-key">
              <Form.Label>
                apiKey {editing && <span className="text-body-secondary">(пусто = не менять)</span>}
              </Form.Label>
              <Form.Control
                type="password"
                autoComplete="new-password"
                value={form.apiKey}
                onChange={(event) => setForm({ ...form, apiKey: event.target.value })}
                placeholder={editing ? `пусто = не менять (сейчас ${CONFIGURED_MASK})` : "provider API key"}
              />
              <div className="form-text">
                {editing
                  ? "Leave empty to keep the stored credential — the stored value is never served back."
                  : 'Required on create — even a keyless local server takes any placeholder (e.g. "sk-local"); stored once, served back only as the mask.'}
              </div>
            </Form.Group>
            <Form.Group as="div" className="col-md-6" controlId="upstream-tls-pin">
              <Form.Label>
                tlsFingerprint <span className="text-body-secondary">(пусто = очистить)</span>
              </Form.Label>
              <div className="d-flex gap-2">
                <Form.Control
                  className="font-monospace"
                  value={form.tlsFingerprint}
                  onChange={(event) => setForm({ ...form, tlsFingerprint: event.target.value })}
                  placeholder="optional SHA-256 pin"
                />
                {/* Get (ADR-017): the gateway probes the form's current
                    baseUrl — saved or not — with a bare TLS handshake (no
                    HTTP request, no credentials) and answers the SPKI pin;
                    direct connection only, hence https-only input. */}
                <Button
                  type="button"
                  variant="outline-secondary"
                  className="d-inline-flex align-items-center gap-1 text-nowrap"
                  onClick={getFingerprint}
                  disabled={!isHttpsUrl(form.baseUrl.trim()) || probing || busy}
                  title="Получить отпечаток с сервера: bare TLS handshake к baseUrl из формы (только https, прямое соединение)"
                >
                  {probing ? <Spinner size="sm" aria-hidden="true" /> : <Fingerprint aria-hidden="true" size={14} />}
                  Get
                </Button>
              </div>
              <div className="form-text">
                {editing
                  ? "Показан сохранённый пин — он публичен и выводится без маски (ADR-017). Очистите поле и сохраните, чтобы удалить пин."
                  : "Необязательный SPKI-пин (ADR-004); пусто = без пина."}
              </div>
            </Form.Group>
            <Form.Group as="div" className="col-md-12" controlId="upstream-proxy">
              <Form.Label>
                proxy {editing && <span className="text-body-secondary">(пусто = не менять)</span>}
              </Form.Label>
              <Form.Control
                className="font-monospace"
                value={form.proxy}
                onChange={(event) => setForm({ ...form, proxy: event.target.value })}
                placeholder="http://proxy.internal:8080 or socks5://127.0.0.1:1080"
              />
              <div className="form-text">
                Optional outbound proxy (ADR-015): an <code>http://</code> or <code>socks5://</code> URL
                with an explicit port, no username/password.{" "}
                {editing
                  ? "Shown as stored — it is not secret. Leave empty to keep the stored proxy."
                  : "Leave empty to connect directly."}
              </div>
            </Form.Group>
          </div>
          <p className="form-text mb-0">
            Saving probes the upstream synchronously (within the probe budget) — a failed
            probe is reported, not cancelled: the change still lands.
          </p>
      </EditorModal>

      <ConfirmModal dialog={dialog} onDismiss={() => setDialog(null)} />
    </section>
  );
}
