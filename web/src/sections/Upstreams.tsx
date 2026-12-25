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
 * The create/edit form is descriptor-driven (ADR-018, ui-as-data): the
 * shell owns only the identity keys (`type` select over the registered
 * types, the immutable-on-edit `id`) and every per-type field — labels,
 * edit notes, placeholders, per-mode hints, input kinds, the client-side
 * validators and their check order, the prefill and submit semantics, the
 * ADR-017 Get-pin flag, the table columns — is rendered from the type's
 * UI descriptor (`upstreams/<type>/ui.ts`, reached through the registry in
 * `web/src/upstreams/index.ts`); the section hard-codes no per-type
 * fields. The submit semantics are the ADR-016 wire table as UI behavior:
 * an `omit-if-empty` field rides the body only when filled (the wire reads
 * absent as "keep the stored value" — D7/ADR-015), a `send-always-clear`
 * field is submitted trimmed on every save (an emptied field is the exact
 * `""` clear, ADR-017), a `send-always` field is required client-side.
 *
 * The form is a modal pop-up over the table (the shared EditorModal; the
 * static backdrop and the disabled Esc keep a typed editing session —
 * closing is explicit via Cancel or the header close button): create
 * fills every field, edit pre-fills per the descriptor — `blank` for the
 * masked credentials (the `[Configured]` mask is display fact, never a
 * value, and the boundary refuses it on write, D7), `stored` for the
 * verbatim-served values (the pin, ADR-017, and the `proxy`, ADR-015).
 * The `tlsFingerprint` field carries one affordance of its own (ADR-017,
 * the descriptor's `tlsProbe` flag): Get — the gateway probes the form's
 * current `baseUrl` with a bare TLS handshake (`POST
 * /api/tls-fingerprint`, https-only, direct connection, the probe budget)
 * and the answered SPKI pin fills the field. A probe failure lands in the
 * shared in-modal alert. The blocking probe's outcome arrives as data in
 * the create/update answer (D8) and is rendered next to the save
 * confirmation. Client-side checks mirror the store's create grammar —
 * the shell's id pattern plus the descriptor validators in field order —
 * and surface their refusals as the in-modal alert: a refused create is
 * operator-readable, never a silent no-op (the store re-validates the
 * submitted body authoritatively). Every failure — including a `409`
 * `resource_in_use` delete — surfaces as an alert carrying the OpenAI
 * envelope's message. Deletion is confirmed through the shared
 * ConfirmModal (Esc / backdrop / Cancel dismiss; only Delete proceeds).
 */
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Copy, Download, Fingerprint, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Alert, Badge, Button, Card, Form, Spinner, Table } from "react-bootstrap";
import {
  createUpstream,
  fetchClients,
  fetchModels,
  fetchUpstreamModels,
  fetchUpstreams,
  probeTlsFingerprint,
  updateUpstream,
  type ManagedUpstream,
  type UpstreamModel,
  type UpstreamWriteRequest,
  type UpstreamWriteResponse,
} from "../api.ts";
import {
  UPSTREAM_TYPES,
  isHttpsUrl,
  upstreamUiColumns,
  upstreamUiFor,
  type UpstreamUiColumn,
  type UpstreamUiDescriptor,
  type UpstreamUiField,
  type UpstreamUiModule,
  type UpstreamType,
} from "../upstreams/index.ts";
import { ConfirmModal, type ConfirmDialog } from "../ui/ConfirmModal.tsx";
import { CascadeSummary } from "../ui/CascadeSummary.tsx";
import { EditorModal } from "../ui/EditorModal.tsx";
import { planCascade, type CascadePlan } from "../cascade.ts";
import { runCascade } from "../cascade-runner.ts";

/**
 * The form key the descriptor's `tlsProbe` affordance probes (ADR-017):
 * the form's current `baseUrl` — the field every upstream grammar opens
 * with, named by the affordance's contract in the type's ui descriptor.
 */
const PROBE_SOURCE_KEY = "baseUrl";

/** One open editor: `null` = closed, `NEW` = create, otherwise the id being edited. */
const NEW_UPSTREAM = Symbol("new");
type Editor = null | typeof NEW_UPSTREAM | string;

/** Which fields the create form starts with; edit pre-fills per the descriptor. */
interface FormState {
  readonly type: UpstreamType;
  readonly id: string;
  /** One draft string per descriptor field key, keyed by `key`. */
  readonly fields: Readonly<Record<string, string>>;
}

const EMPTY_FORM: FormState = {
  type: UPSTREAM_TYPES[0],
  id: "",
  fields: {},
};

/** The edit draft for one upstream: the stored (redacted) values per the
 * descriptor's prefill rules — `blank` fields (the masked credentials, D7)
 * start empty, `stored` fields (the verbatim-served values, ADR-015/020)
 * pre-fill what the read returned. */
function formFor(upstream: ManagedUpstream, module: UpstreamUiModule): FormState {
  const view = upstream as unknown as Record<string, unknown>;
  const fields: Record<string, string> = {};
  for (const field of module.ui.fields) {
    const stored = view[field.key];
    fields[field.key] = field.editPrefill === "stored" && typeof stored === "string" ? stored : "";
  }
  return { type: module.type, id: upstream.id, fields };
}

/**
 * The upstream id grammar — mirrors `UPSTREAM_ID_PATTERN` in
 * src/config/schema.ts, where the store re-validates authoritatively:
 * lowercase letters, digits, hyphens; never "/" (ids ride URL paths).
 * Shell grammar: the id is the collection's identity key, shared by every
 * upstream type, so it is not a descriptor field.
 */
const UPSTREAM_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * The client-side pass over the store's entry grammar — convenience only,
 * exactly like the Models section's: the shell identity rules (the id
 * pattern, create only) first, then each descriptor field's own validator
 * in field order. Every violation surfaces as a visible in-modal alert,
 * never a silent refusal (a refused create stays operator-readable — the
 * SPA contract's "never silent" rule), and the store re-validates the
 * submitted body authoritatively (its value-free `400` problem lines land
 * as the alert through the same error state).
 */
function validateForm(form: FormState, editing: boolean, descriptor: UpstreamUiDescriptor): string | null {
  if (!editing) {
    const id = form.id.trim();
    if (id === "") return "id is required.";
    if (!UPSTREAM_ID_PATTERN.test(id)) {
      return `id "${id}" must match ^[a-z0-9][a-z0-9-]*$ (lowercase letters, digits, hyphens; never "/").`;
    }
  }
  for (const field of descriptor.fields) {
    const problem = field.validate(form.fields[field.key] ?? "", editing);
    if (problem !== null) return problem;
  }
  return null;
}

/**
 * The write body from the draft: the shell keys (`type`, the trimmed `id`)
 * plus one key per descriptor field under its submit semantics — the
 * ADR-016 wire table as UI behavior. `send-always` and `send-always-clear`
 * ride every body, trimmed (the pin's emptied field being the exact `""`
 * clear, ADR-017; on create `""` is simply "not set"), while
 * `omit-if-empty` rides the body only when filled — an absent field is
 * what the wire reads as "keep the stored value" (D7 for the credential,
 * ADR-015 for the proxy); "filled" is decided after trimming, so a
 * whitespace-only field is omitted, never sent as typed. The cast is the
 * descriptor→wire projection point: the union member is selected by the
 * registered `type`, and the descriptor guarantees the member's key set.
 */
function buildWriteBody(form: FormState, descriptor: UpstreamUiDescriptor): UpstreamWriteRequest {
  const body: Record<string, unknown> = {
    type: form.type,
    id: form.id.trim(),
  };
  for (const field of descriptor.fields) {
    const value = (form.fields[field.key] ?? "").trim();
    if (field.submit === "omit-if-empty") {
      if (value !== "") body[field.key] = value;
      continue;
    }
    body[field.key] = value;
  }
  return body as unknown as UpstreamWriteRequest;
}

/** One redacted view value through a descriptor column: a `<code>` literal
 * or plain text, "—" for a null when the column says so. */
function renderColumn(column: UpstreamUiColumn, upstream: ManagedUpstream): ReactNode {
  const value = (upstream as unknown as Record<string, unknown>)[column.key];
  if (value === null || value === undefined) {
    return column.dashOnNull ? "—" : null;
  }
  return column.render === "code" ? <code>{String(value)}</code> : String(value);
}

/** A descriptor hint rendered with `backtick` spans as `<code>` — the
 * markup convention of the descriptor's hint strings. */
function HintText({ text }: { text: string }): ReactNode {
  const parts = text.split("`");
  return (
    <>
      {parts.map((part, index) => (index % 2 === 1 ? <code key={index}>{part}</code> : part))}
    </>
  );
}

/** One descriptor field of the editor form: the label (+ the label note —
 * the edit form's; a `send-always-clear` field's note is its
 * empty-means-clear contract and shows on create too, ADR-016/020), the
 * input in its descriptor kind, the ADR-017 Get affordance when the field
 * carries `tlsProbe`, and the per-mode hint — all read from the
 * descriptor, none of it per-type. */
function DescriptorField({
  field,
  value,
  editing,
  busy,
  probing,
  probeReady,
  onChange,
  onProbe,
}: {
  field: UpstreamUiField;
  value: string;
  editing: boolean;
  busy: boolean;
  probing: boolean;
  probeReady: boolean;
  onChange: (value: string) => void;
  onProbe: () => void;
}): ReactNode {
  const placeholder =
    editing && field.editPlaceholder !== undefined ? field.editPlaceholder : field.placeholder;
  let control: ReactNode;
  switch (field.input) {
    case "password":
      control = (
        <Form.Control
          type="password"
          autoComplete={field.autoComplete}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
        />
      );
      break;
    case "monospace":
      control = (
        <Form.Control
          className="font-monospace"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
        />
      );
      break;
    default:
      control = (
        <Form.Control
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
        />
      );
  }
  return (
    <Form.Group as="div" className={field.width} controlId={`upstream-field-${field.key}`}>
      <Form.Label>
        {field.label}{" "}
        {(editing || field.submit === "send-always-clear") &&
          field.editLabelNote !== undefined && (
            <span className="text-body-secondary">{field.editLabelNote}</span>
          )}
      </Form.Label>
      {field.tlsProbe === true ? (
        <div className="d-flex gap-2">
          {control}
          {/* Get (ADR-017): the gateway probes the form's current
              baseUrl — saved or not — with a bare TLS handshake (no
              HTTP request, no credentials) and answers the SPKI pin;
              direct connection only, hence https-only input. */}
          <Button
            type="button"
            variant="outline-secondary"
            className="d-inline-flex align-items-center gap-1 text-nowrap"
            onClick={onProbe}
            disabled={!probeReady || probing || busy}
            title="Получить отпечаток с сервера: bare TLS handshake к baseUrl из формы (только https, прямое соединение)"
          >
            {probing ? <Spinner size="sm" aria-hidden="true" /> : <Fingerprint aria-hidden="true" size={14} />}
            Get
          </Button>
        </div>
      ) : (
        control
      )}
      {field.hint !== undefined && (
        <div className="form-text">
          <HintText text={editing ? field.hint.edit : field.hint.create} />
        </div>
      )}
    </Form.Group>
  );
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
    const module = upstreamUiFor(upstream.type);
    if (module === null) {
      // A redacted row of a type this build has no descriptor for —
      // refused visibly rather than opened half-wired (the registry is
      // complete for every type the boundary serves today).
      setError(`no editor UI is registered for upstream type "${upstream.type}".`);
      return;
    }
    setProbe(null);
    setError(null);
    setForm(formFor(upstream, module));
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
   * filled into the descriptor field that carries `tlsProbe`. The failure
   * lands in the same in-modal alert a refused save uses. */
  const getFingerprint = (): void => {
    const module = upstreamUiFor(form.type);
    const target = module?.ui.fields.find((field) => field.tlsProbe === true);
    if (target === undefined) return;
    const url = (form.fields[PROBE_SOURCE_KEY] ?? "").trim();
    if (!isHttpsUrl(url) || probing || busy) return;
    setError(null);
    setProbing(true);
    void (async (): Promise<void> => {
      try {
        const answer = await probeTlsFingerprint({ url });
        setForm((current) => ({ ...current, fields: { ...current.fields, [target.key]: answer.pin } }));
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
    const module = upstreamUiFor(form.type);
    if (module === null) return;
    // The client-side grammar pass — a refusal lands as the in-modal alert,
    // never a silent no-op; the store stays authoritative on the body.
    const problem = validateForm(form, editing, module.ui);
    if (problem !== null) {
      setError(problem);
      return;
    }
    const body = buildWriteBody(form, module.ui);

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

  /** The delete confirmation — a cascade plan over a fresh snapshot of all
   * three collections (ADR-013 D6: the boundary stays cascade-free; the SPA
   * walks the ordered CRUD steps the plan names). The dialog lists every
   * consequence before the confirm button; a blocked plan renders its
   * reasons with the confirm button disabled. */
  const remove = (upstream: ManagedUpstream): void => {
    setError(null);
    void (async (): Promise<void> => {
      let plan: CascadePlan;
      try {
        const [upstreamList, modelList, clientList] = await Promise.all([
          fetchUpstreams(),
          fetchModels(),
          fetchClients(),
        ]);
        plan = planCascade(
          { kind: "upstream", id: upstream.id },
          {
            upstreams: upstreamList.upstreams,
            models: modelList.models,
            clients: clientList.clients,
          },
        );
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        return;
      }
      const blocked = plan.blocked.length > 0;
      setDialog({
        title: "Delete upstream",
        body: (
          <>
            <p className="mb-3">
              Delete upstream <code>{upstream.id}</code>?
            </p>
            <CascadeSummary plan={plan} />
          </>
        ),
        confirmLabel: "Delete",
        destructive: true,
        confirmDisabled: blocked,
        onConfirm: () => {
          setDialog(null);
          setBusy(true);
          setError(null);
          void (async (): Promise<void> => {
            try {
              const result = await runCascade(plan);
              if (result.failure !== undefined) {
                setError(result.failure.message);
              }
              await refresh();
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : String(cause));
            } finally {
              setBusy(false);
            }
          })();
        },
      });
    })();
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
  /** The open editor's descriptor — always registered while the editor is
   * open (`form.type` only ever takes registry values), but read through
   * the same lookup the rows use. */
  const editorUi = editing || editor === NEW_UPSTREAM ? upstreamUiFor(form.type) : null;
  const probeReady = isHttpsUrl((form.fields[PROBE_SOURCE_KEY] ?? "").trim());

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
                {upstreamUiColumns().map((column) => (
                  <th key={column.key} scope="col">
                    {column.label}
                  </th>
                ))}
                <th scope="col">actions</th>
              </tr>
            </thead>
            <tbody>
              {upstreams.map((upstream) => {
                const rowUi = upstreamUiFor(upstream.type);
                return (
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
                    {(rowUi?.ui.columns ?? []).map((column) => (
                      <td key={column.key}>{renderColumn(column, upstream)}</td>
                    ))}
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
                );
              })}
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

      {/* The create/edit editor — the shared EditorModal shell over the table;
          every per-type field renders from the registered descriptor. */}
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
                onChange={(event) => {
                  const next = upstreamUiFor(event.target.value);
                  if (next !== null) setForm({ ...form, type: next.type, fields: {} });
                }}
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
            {editorUi?.ui.fields.map((field) => (
              <DescriptorField
                key={field.key}
                field={field}
                value={form.fields[field.key] ?? ""}
                editing={editing}
                busy={busy}
                probing={probing}
                probeReady={probeReady}
                onChange={(value) =>
                  setForm((current) => ({ ...current, fields: { ...current.fields, [field.key]: value } }))
                }
                onProbe={getFingerprint}
              />
            ))}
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
