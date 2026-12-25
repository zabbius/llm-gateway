/**
 * Models section — the models collection's management surface (ADR-013,
 * the ADR-008 alias table): every configured alias in config order with its
 * metadata aggregate (`meta` — the effective context window / output limit,
 * the aggregated minima over the alias's routes, and the strict-AND
 * capability badges) plus create / edit / delete.
 *
 * The form is a modal pop-up over the table (the shared EditorModal; the
 * static backdrop and the disabled Esc keep a typed editing session —
 * closing is explicit via Cancel or the header close button): the alias is
 * immutable on edit —
 * the path parameter owns it; routes, balance strategy, limits and retry are
 * replaced wholesale by an update. Client-side checks mirror the store's
 * entry grammar (the alias pattern, at least one route, non-empty
 * provider-native model, no duplicate upstream/model pair, the
 * strategy/weight consistency, the limits rules, the retry rules — a block
 * without `retries` never validates); the store stays
 * authoritative — its value-free `400` problem lines surface as the
 * envelope's message in the alert, as do `404` (unknown alias) and the `409`
 * `resource_in_use` delete refusals naming the referencing clients. Deletion
 * is gated by the shared ConfirmModal (the styled replacement for the
 * native confirm dialog). A route's `model` takes no manual input: the row's select is
 * fed by the upstream's live catalog — opening the dropdown fires the one
 * `GET /api/upstreams/:id/models` fetch per upstream per editor visit
 * (ADR-010 semantics — fired only by the operator opening the select,
 * never on mount or form open), and picking a listed id sets the field; a
 * stored value renders as a plain option — the field never annotates it
 * with catalog provenance. The per-upstream live catalogs live on the
 * Upstreams section.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Alert, Badge, Button, Form, Spinner, Table } from "react-bootstrap";
import {
  createModel,
  fetchClients,
  fetchModels,
  fetchUpstreamModels,
  fetchUpstreams,
  updateModel,
  type AliasCapabilities,
  type ManagedModelAlias,
  type ManagedUpstream,
  type ModelAliasWriteRequest,
  type UpstreamModel,
} from "../api.ts";
import { ConfirmModal, type ConfirmDialog } from "../ui/ConfirmModal.tsx";
import { CascadeSummary } from "../ui/CascadeSummary.tsx";
import { EditorModal } from "../ui/EditorModal.tsx";
import { planCascade, type CascadePlan } from "../cascade.ts";
import { runCascade } from "../cascade-runner.ts";

/** The load-balancing strategies an entry's `balance` block may select
 * between — the config grammar's vocabulary (src/config/schema.ts). */
const BALANCE_STRATEGIES = ["round-robin", "weighted-round-robin", "priority"] as const;
type BalanceStrategy = (typeof BALANCE_STRATEGIES)[number];

/**
 * Model alias grammar: any non-empty string without whitespace and without
 * "/" — the client-facing model id, and "/" is reserved so the id stays a
 * single URL path segment (ADR-008; mirrors `MODEL_ALIAS_PATTERN` in
 * src/config/schema.ts, where the store re-validates authoritatively).
 */
const MODEL_ALIAS_PATTERN = /^[^\s/]+$/;

/** One editable route row of the form; the optional numbers stay raw input strings. */
interface RouteForm {
  upstream: string;
  model: string;
  weight: string;
  priority: string;
  errorCooldownSeconds: string;
}

/** The whole editor form; limits and retry stay raw input strings (empty = absent). */
interface FormState {
  alias: string;
  routes: RouteForm[];
  strategy: BalanceStrategy;
  context: string;
  output: string;
  retries: string;
  retryIntervalMs: string;
}

const emptyRoute = (): RouteForm => ({ upstream: "", model: "", weight: "", priority: "", errorCooldownSeconds: "" });

/** One open editor: `null` = closed, `NEW_ALIAS` = create, otherwise the alias being edited. */
const NEW_ALIAS = Symbol("new");

/** The retry grammar's bounds (src/config/schema.ts — the store re-validates
 * authoritatively): `retries` 1..MAX_MODEL_RETRIES repeat routing passes,
 * `intervalMs` 0..MAX_RETRY_INTERVAL_MS the pause before each repeat. */
const MAX_MODEL_RETRIES = 10;
const MAX_RETRY_INTERVAL_MS = 60000;

const EMPTY_FORM: FormState = {
  alias: "",
  routes: [emptyRoute()],
  strategy: "round-robin",
  context: "",
  output: "",
  retries: "",
  retryIntervalMs: "",
};

/** Edit pre-fills everything; nothing here is secret (the block has no
 * credentials), so the entry's current values are the form's starting point. */
function formFor(entry: ManagedModelAlias): FormState {
  const limits = entry.limits;
  const retry = entry.retry;
  return {
    alias: entry.alias,
    routes: entry.routes.map((route) => ({
      upstream: route.upstream,
      model: route.model,
      weight: route.weight === null ? "" : String(route.weight),
      priority: route.priority === null ? "" : String(route.priority),
      errorCooldownSeconds: route.errorCooldownSeconds === null ? "" : String(route.errorCooldownSeconds),
    })),
    strategy: entry.balance.strategy,
    context: limits?.context == null ? "" : String(limits.context),
    output: limits?.output == null ? "" : String(limits.output),
    retries: retry?.retries == null ? "" : String(retry.retries),
    retryIntervalMs: retry?.intervalMs == null ? "" : String(retry.intervalMs),
  };
}

/** A positive integer, or null when the raw string is empty (absent). */
function positiveIntegerOrEmpty(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** A non-negative integer (0 allowed), or null when the raw string is empty (absent). */
function nonNegativeIntegerOrEmpty(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/** An integer in `min`..`max`, or null when the raw string is empty
 * (absent) — undefined marks a value the grammar refuses. */
function boundedIntegerOrEmpty(raw: string, min: number, max: number): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined;
}

/** One upstream's live-catalog fetch state; the state map never stores
 * `idle` — the render site substitutes it for a missing entry. */
type Catalog =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "loaded"; models: readonly UpstreamModel[]; fetchedAt: string };

/** The render-site idle substitution — the catalog state map never stores
 * `idle`; a route with no upstream (or no fetched state) renders this. */
const IDLE_CATALOG: Catalog = { kind: "idle" };

/** One route row's `model` select — no manual input: the options come from
 * the upstream's live catalog (fetched by the select's open gesture,
 * ADR-010); a stored value renders as a plain option (no catalog
 * annotation) until the loaded catalog supersedes it, and the loading /
 * error / empty states are options inside the dropdown. `Form.Select`
 * renders the native `<select>` (props pass straight through), so the open
 * gesture's handlers (`onMouseDown`/`onFocus`) ride the same DOM element
 * they always did. The loaded / error status text lives in
 * `RouteCatalogStatus`, below the row — this component renders the select
 * alone so its states never shift it. */
function RouteModelSelect({
  domId,
  route,
  catalog,
  onChange,
  onOpen,
}: {
  domId: string;
  route: RouteForm;
  catalog: Catalog;
  onChange: (model: string) => void;
  onOpen: () => void;
}): ReactNode {
  const catalogIds =
    catalog.kind === "loaded" ? [...new Set(catalog.models.map((model) => model.id))] : [];
  return (
    <Form.Select
      id={domId}
      value={route.model}
      onChange={(event) => onChange(event.target.value)}
      onMouseDown={onOpen}
      onFocus={onOpen}
      disabled={route.upstream === ""}
      required
      title={
        route.upstream === ""
          ? "Pick the upstream first — the model list comes from its live catalog"
          : "Provider-native model names from this upstream's live catalog"
      }
    >
      <option value="" disabled>
        {route.upstream === "" ? "— choose an upstream first —" : "— choose a model —"}
      </option>
      {route.model !== "" && !catalogIds.includes(route.model) && (
        <option value={route.model}>{route.model}</option>
      )}
      {catalog.kind === "loading" && <option disabled>loading the live catalog…</option>}
      {catalog.kind === "error" && <option disabled>failed to load — reopen to retry</option>}
      {catalog.kind === "loaded" && catalogIds.length === 0 && (
        <option disabled>the upstream reports no models</option>
      )}
      {catalogIds.map((id) => (
        <option key={id} value={id}>
          {id}
        </option>
      ))}
    </Form.Select>
  );
}

/** The route row's catalog status — loaded (the unique-model count and the
 * fetch time) or failed (the error; reopening the select retries) —
 * rendered BELOW the row, in a grid column aligned under the model field:
 * it moves only what follows the row, never the row's own columns (the
 * select's open gesture must not shift the label, the input, or their
 * neighbors). */
function RouteCatalogStatus({ catalog }: { catalog: Catalog }): ReactNode {
  if (catalog.kind === "loaded") {
    const catalogIds = [...new Set(catalog.models.map((model) => model.id))];
    return (
      <div className="row">
        <div className="col-md-4 offset-md-4">
          <div className="form-text">
            {catalogIds.length} model{catalogIds.length === 1 ? "" : "s"} · fetched{" "}
            {new Date(catalog.fetchedAt).toLocaleTimeString()}
          </div>
        </div>
      </div>
    );
  }
  if (catalog.kind === "error") {
    return (
      <div className="row">
        <div className="col-md-4 offset-md-4">
          <div className="form-text text-danger">Failed to load models: {catalog.message}</div>
        </div>
      </div>
    );
  }
  return null;
}

/**
 * The client-side pass over the store's entry grammar — convenience only:
 * every violation here is a visible alert, and the store re-validates the
 * submitted body authoritatively (its `400` problem lines land as alerts).
 */
function validateForm(form: FormState, aliases: readonly string[], editing: boolean): string | null {
  if (!editing) {
    const alias = form.alias.trim();
    if (alias === "") return "alias is required.";
    if (!MODEL_ALIAS_PATTERN.test(alias)) {
      return `alias "${alias}" must be a non-empty string without whitespace or "/" ("/" is the upstream-prefix separator).`;
    }
    if (aliases.includes(alias)) return `duplicate alias "${alias}" — aliases are unique across the table.`;
  }
  if (form.routes.length === 0) return "at least one route is required.";
  const seen = new Set<string>();
  for (const [index, row] of form.routes.entries()) {
    const label = `route ${index + 1}`;
    const model = row.model.trim();
    if (row.upstream === "") return `${label}: pick the upstream.`;
    if (model === "") return `${label}: model is required (the provider-native model name).`;
    const pair = `${row.upstream}/${model}`;
    if (seen.has(pair)) return `duplicate route "${pair}" in the routes array.`;
    seen.add(pair);
    const weight = positiveIntegerOrEmpty(row.weight);
    const tier = nonNegativeIntegerOrEmpty(row.priority);
    const cooldown = nonNegativeIntegerOrEmpty(row.errorCooldownSeconds);
    if (form.strategy === "weighted-round-robin") {
      if (weight === undefined || weight === null) {
        return `${label}: weight must be a positive integer — the weighted strategy requires one on every route.`;
      }
    }
    if (form.strategy === "priority") {
      // Only non-numeric text is a violation — the grammar requires the
      // tier nowhere: an empty field is absent, the store's default tier 0.
      if (tier === undefined) {
        return `${label}: priority must be a non-negative integer (empty = tier 0).`;
      }
    }
    if (cooldown === undefined) {
      return `${label}: errorCooldownSeconds must be a non-negative integer (seconds; empty keeps the default threshold health).`;
    }
  }
  for (const [name, raw] of [["context", form.context], ["output", form.output]] as const) {
    if (positiveIntegerOrEmpty(raw) === undefined) return `limits.${name} must be a positive integer.`;
  }
  const retries = boundedIntegerOrEmpty(form.retries, 1, MAX_MODEL_RETRIES);
  const retryIntervalMs = boundedIntegerOrEmpty(form.retryIntervalMs, 0, MAX_RETRY_INTERVAL_MS);
  if (retries === undefined) return `retry.retries must be an integer in 1..${MAX_MODEL_RETRIES}.`;
  if (retries === null && retryIntervalMs !== null) {
    return "retry.intervalMs without retry.retries — a retry block states retries.";
  }
  if (retryIntervalMs === undefined) {
    return `retry.intervalMs must be an integer in 0..${MAX_RETRY_INTERVAL_MS}.`;
  }
  return null;
}

/** The strict-AND capability declaration as one badge per flag. */
function CapabilityBadges({ capabilities }: { capabilities: AliasCapabilities }): ReactNode {
  const flags: ReadonlyArray<{ label: string; on: boolean }> = [
    { label: "attachment", on: capabilities.attachment },
    { label: "reasoning", on: capabilities.reasoning },
    { label: "temperature", on: capabilities.temperature },
    { label: "toolCall", on: capabilities.toolCall },
  ];
  return (
    <span className="d-inline-flex flex-wrap gap-1">
      {flags.map((flag) => (
        <Badge key={flag.label} bg={flag.on ? "success" : "light"} text={flag.on ? "white" : "dark"} className={flag.on ? undefined : "border"}>
          {flag.label}
        </Badge>
      ))}
    </span>
  );
}

/**
 * The alias table: one row per configured alias (`GET /api/models`) with
 * the effective context window / output limit (the `meta` aggregate —
 * aggregated minima over the alias's routes; unknown → “—”), the capability
 * badges, the configured route set, and the row actions.
 */
function AliasTable({
  models,
  onEdit,
  onDelete,
  locked,
}: {
  models: readonly ManagedModelAlias[];
  onEdit: (entry: ManagedModelAlias) => void;
  onDelete: (entry: ManagedModelAlias) => void;
  locked: boolean;
}): ReactNode {
  return (
    <Table size="sm" className="align-middle">
      <thead>
        <tr>
          <th scope="col">alias</th>
          <th scope="col">context window</th>
          <th scope="col">output limit</th>
          <th scope="col">capabilities</th>
          <th scope="col">routes</th>
          <th scope="col">actions</th>
        </tr>
      </thead>
      <tbody>
        {models.map((entry) => (
          <tr key={entry.alias}>
            <td>
              <code>{entry.alias}</code>
            </td>
            <td>{entry.meta.contextWindow === null ? "—" : entry.meta.contextWindow.toLocaleString()}</td>
            <td>{entry.meta.outputLimit === null ? "—" : entry.meta.outputLimit.toLocaleString()}</td>
            <td>
              {entry.meta.capabilities === null ? "—" : <CapabilityBadges capabilities={entry.meta.capabilities} />}
            </td>
            <td>
              {entry.routes.map((route) => (
                <span key={`${route.upstream}/${route.model}`} className="d-block small">
                  <code>{route.upstream}</code>
                  {" → "}
                  <code>{route.model}</code>
                  {route.weight !== null && <span className="text-body-secondary"> · w{route.weight}</span>}
                  {route.priority !== null && <span className="text-body-secondary"> · p{route.priority}</span>}
                  {route.errorCooldownSeconds !== null && (
                    <span className="text-body-secondary"> · cd {route.errorCooldownSeconds}s</span>
                  )}
                </span>
              ))}
            </td>
            <td>
              <span className="d-inline-flex gap-1">
                <Button
                  type="button"
                  variant="outline-secondary"
                  size="sm"
                  className="d-inline-flex align-items-center gap-1"
                  onClick={() => onEdit(entry)}
                  disabled={locked}
                >
                  <Pencil aria-hidden="true" size={14} />
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="outline-danger"
                  size="sm"
                  className="d-inline-flex align-items-center gap-1"
                  onClick={() => onDelete(entry)}
                  disabled={locked}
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
  );
}

export function ModelsSection(): ReactNode {
  const [models, setModels] = useState<readonly ManagedModelAlias[] | null>(null);
  const [upstreams, setUpstreams] = useState<readonly ManagedUpstream[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [editor, setEditor] = useState<null | typeof NEW_ALIAS | string>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  /** The one pending delete confirmation; open exactly while non-null. */
  const [dialog, setDialog] = useState<ConfirmDialog | null>(null);
  /** Per-upstream live-catalog state within this editor visit (ADR-010). */
  const [catalogs, setCatalogs] = useState<Record<string, Catalog>>({});
  /** Synchronous snapshot of `catalogs` for the open-gesture guard, and the
   * upstreams with a fetch in flight (mousedown and focus fire together). */
  const catalogsRef = useRef(catalogs);
  const fetchingRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    catalogsRef.current = catalogs;
  }, [catalogs]);

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      // The upstream ids feed the route editor's select; aliases ride along.
      const [aliasList, upstreamList] = await Promise.all([fetchModels(), fetchUpstreams()]);
      setModels(aliasList.models);
      setUpstreams(upstreamList.upstreams);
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
    setError(null);
    setForm(EMPTY_FORM);
    setEditor(NEW_ALIAS);
  };

  const openEdit = (entry: ManagedModelAlias): void => {
    setError(null);
    setForm(formFor(entry));
    setEditor(entry.alias);
  };

  const close = (): void => {
    setEditor(null);
    setForm(EMPTY_FORM);
    setError(null);
    setCatalogs({});
  };

  /** The model select's open gesture (mousedown or focus) fires the one
   * live-catalog fetch per upstream per editor visit (ADR-010 — never on
   * mount or form open). A loaded catalog is reused for the visit; a
   * failed one retries on the next open. Errors stay select state, not
   * alerts. */
  const ensureCatalog = useCallback((upstreamId: string): void => {
    if (upstreamId === "" || fetchingRef.current.has(upstreamId)) return;
    const existing = catalogsRef.current[upstreamId];
    if (existing !== undefined && existing.kind !== "error") return;
    fetchingRef.current.add(upstreamId);
    setCatalogs((current) => ({ ...current, [upstreamId]: { kind: "loading" } }));
    void (async (): Promise<void> => {
      try {
        const listing = await fetchUpstreamModels(upstreamId);
        setCatalogs((current) => ({
          ...current,
          [upstreamId]: {
            kind: "loaded",
            models: listing.models,
            fetchedAt: listing.fetchedAt,
          },
        }));
      } catch (cause) {
        setCatalogs((current) => ({
          ...current,
          [upstreamId]: {
            kind: "error",
            message: cause instanceof Error ? cause.message : String(cause),
          },
        }));
      } finally {
        fetchingRef.current.delete(upstreamId);
      }
    })();
  }, []);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (busy) return;
    const editing = typeof editor === "string";
    const problem = validateForm(form, (models ?? []).map((entry) => entry.alias), editing);
    if (problem !== null) {
      setError(problem);
      return;
    }
    const routes = form.routes.map((row) => {
      // validateForm has passed — the parse results below are numbers, not
      // the `undefined` non-numeric marker.
      const tier = form.strategy === "priority" ? nonNegativeIntegerOrEmpty(row.priority) : null;
      const cooldown = nonNegativeIntegerOrEmpty(row.errorCooldownSeconds);
      return {
        upstream: row.upstream,
        model: row.model.trim(),
        // The weight rides only with the weighted strategy (the grammar
        // rejects weights under round-robin and requires them otherwise).
        ...(form.strategy === "weighted-round-robin"
          ? { weight: positiveIntegerOrEmpty(row.weight) as number }
          : {}),
        // The priority tier rides only with the priority strategy and only
        // when set — an empty field is absent (the grammar requires the tier
        // nowhere; the store reads the missing key as tier 0); the error
        // cooldown is strategy-independent (empty = the default 0, no mark).
        ...(tier !== null ? { priority: tier } : {}),
        ...(cooldown === null ? {} : { errorCooldownSeconds: cooldown }),
      };
    });
    const limits: { context?: number; output?: number } = {};
    const context = positiveIntegerOrEmpty(form.context);
    const output = positiveIntegerOrEmpty(form.output);
    if (typeof context === "number") limits.context = context;
    if (typeof output === "number") limits.output = output;
    // The retry block rides only with a stated `retries` (the grammar
    // refuses a block without it); `intervalMs` joins when filled. Both
    // fields empty = no retry key — an update removes the block wholesale.
    const retries = boundedIntegerOrEmpty(form.retries, 1, MAX_MODEL_RETRIES);
    const retryIntervalMs = boundedIntegerOrEmpty(form.retryIntervalMs, 0, MAX_RETRY_INTERVAL_MS);
    const retry: { retries: number; intervalMs?: number } | null =
      typeof retries === "number"
        ? { retries, ...(typeof retryIntervalMs === "number" ? { intervalMs: retryIntervalMs } : {}) }
        : null;
    const body: ModelAliasWriteRequest = {
      routes,
      balance: { strategy: form.strategy },
      // A present limits block always carries at least one key (the grammar
      // refuses an empty one); absent block = no limits.
      ...(Object.keys(limits).length > 0 ? { limits } : {}),
      ...(retry !== null ? { retry } : {}),
      // The path parameter owns the alias on update — it rides the body on
      // create only.
      ...(editing ? {} : { alias: form.alias.trim() }),
    };

    setBusy(true);
    void (async (): Promise<void> => {
      try {
        if (editing) {
          await updateModel(editor as string, body);
        } else {
          await createModel(body);
        }
        close();
        await refresh();
      } catch (cause) {
        // 400 problem lines (grammar, duplicates, unknown route upstream),
        // 404 on an unknown alias — the envelope's message, as an alert.
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    })();
  };

  /** The delete affordance — opens the shared ConfirmModal instead of the
   * native confirm dialog; Esc / backdrop / Cancel merely dismiss. The
   * dialog lists every consequence of the cascade the plan computed over a
   * fresh snapshot of the three collections (ADR-013 D6: the boundary stays
   * cascade-free; the SPA walks the ordered CRUD steps), and a blocked plan
   * renders its reasons with the confirm button disabled. */
  const requestRemove = (entry: ManagedModelAlias): void => {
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
          { kind: "model", alias: entry.alias },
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
        title: "Delete alias",
        body: (
          <>
            <p className="mb-3">
              Delete alias "{entry.alias}"? The next /llm/v1 request naming it answers 404.
            </p>
            <CascadeSummary plan={plan} />
          </>
        ),
        destructive: true,
        confirmLabel: "Delete",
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

  const editing = typeof editor === "string";
  const weighted = form.strategy === "weighted-round-robin";
  const prioritized = form.strategy === "priority";

  return (
    <section aria-labelledby="models-heading">
      <div className="d-flex align-items-center justify-content-between mb-2">
        <h1 className="h3 mb-0" id="models-heading">
          Models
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
            Add alias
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
        Every configured alias with its effective token budgets and capability
        badges, in config order — create, edit, or delete; changes rebuild the
        routing table and hot-apply without a restart (a deleted alias answers
        404 on the next request). The per-upstream live catalogs live on the
        Upstreams section.
      </p>

      {/* Page-level failures (refresh, delete) — submit errors render inside the editor modal. */}
      {editor === null && error !== null && <Alert variant="danger">{error}</Alert>}

      {loading && (
        <div className="d-flex justify-content-center py-5" role="status">
          <Spinner animation="border" aria-hidden="true" />
          <span className="visually-hidden">Loading…</span>
        </div>
      )}

      {!loading && models !== null && (
        models.length === 0 ? (
          <p className="text-body-secondary">No aliases configured — add the first one.</p>
        ) : (
          <AliasTable models={models} onEdit={openEdit} onDelete={requestRemove} locked={editor !== null || busy} />
        )
      )}

      {/* The create/edit editor — the shared EditorModal shell over the table. */}
      <EditorModal
        show={editor !== null}
        title={editing ? `Edit alias ${editor}` : "Add alias"}
        editing={editing}
        busy={busy}
        onClose={close}
        onSubmit={submit}
      >
          {error !== null && <Alert variant="danger">{error}</Alert>}
          <div className="row g-3">
            <Form.Group className="col-md-4" controlId="model-alias">
              <Form.Label>alias</Form.Label>
              <Form.Control
                value={form.alias}
                onChange={(event) => setForm({ ...form, alias: event.target.value })}
                disabled={editing}
                required={!editing}
                placeholder="client-facing model id"
              />
              {editing ? (
                <div className="form-text">The alias is immutable — the path parameter owns it.</div>
              ) : (
                <div className="form-text">No whitespace, no “/” (the upstream-prefix separator); unique.</div>
              )}
            </Form.Group>
            <Form.Group className="col-md-4" controlId="model-strategy">
              <Form.Label>balance.strategy</Form.Label>
              <Form.Select
                value={form.strategy}
                onChange={(event) =>
                  setForm({ ...form, strategy: event.target.value as BalanceStrategy })
                }
              >
                {BALANCE_STRATEGIES.map((strategy) => (
                  <option key={strategy} value={strategy}>
                    {strategy}
                  </option>
                ))}
              </Form.Select>
              <div className="form-text">
                {weighted
                  ? "Weighted rotation — every route needs a positive integer weight."
                  : prioritized
                    ? "Priority failover — the highest tier serves; lower tiers take over on failure (an empty tier = 0)."
                    : "Routes rotate in config order; weights and priorities are not allowed."}
              </div>
            </Form.Group>
          </div>

          <label className="form-label mt-3">routes</label>
          <div className="d-flex flex-column gap-2">
            {form.routes.map((route, index) => {
              const catalog: Catalog =
                route.upstream === "" ? IDLE_CATALOG : (catalogs[route.upstream] ?? IDLE_CATALOG);
              return (
                <div key={index}>
                  <div className="row g-2 align-items-end">
                    <Form.Group className="col-md-3" controlId={`route-upstream-${index}`}>
                      <Form.Label className="small text-body-secondary">upstream {index + 1}</Form.Label>
                      <Form.Select
                        value={route.upstream}
                        onChange={(event) =>
                          // a model belongs to its upstream — switching resets the pick
                          setForm({
                            ...form,
                            routes: form.routes.map((row, i) =>
                              i === index ? { ...row, upstream: event.target.value, model: "" } : row,
                            ),
                          })
                        }
                        required
                      >
                        <option value="" disabled>
                          — choose upstream —
                        </option>
                        {upstreams.map((upstream) => (
                          <option key={upstream.id} value={upstream.id}>
                            {upstream.id}
                          </option>
                        ))}
                      </Form.Select>
                    </Form.Group>
                    <Form.Group className="col-md-3" controlId={`route-model-${index}`}>
                      <Form.Label className="small text-body-secondary">model</Form.Label>
                      <RouteModelSelect
                        domId={`route-model-${index}`}
                        route={route}
                        catalog={catalog}
                        onChange={(model) =>
                          setForm({
                            ...form,
                            routes: form.routes.map((row, i) =>
                              i === index ? { ...row, model } : row,
                            ),
                          })
                        }
                        onOpen={() => ensureCatalog(route.upstream)}
                      />
                    </Form.Group>
                    <Form.Group className={weighted ? "col-md-2" : "col-md-2 d-none"} controlId={`route-weight-${index}`}>
                      <Form.Label className="small text-body-secondary">weight</Form.Label>
                      <Form.Control
                        type="number"
                        min={1}
                        step={1}
                        value={route.weight}
                        onChange={(event) =>
                          setForm({
                            ...form,
                            routes: form.routes.map((row, i) =>
                              i === index ? { ...row, weight: event.target.value } : row,
                            ),
                          })
                        }
                        required={weighted}
                        placeholder="w"
                      />
                    </Form.Group>
                    <Form.Group className={prioritized ? "col-md-2" : "col-md-2 d-none"} controlId={`route-priority-${index}`}>
                      <Form.Label className="small text-body-secondary">priority</Form.Label>
                      <Form.Control
                        type="number"
                        min={0}
                        step={1}
                        value={route.priority}
                        onChange={(event) =>
                          setForm({
                            ...form,
                            routes: form.routes.map((row, i) =>
                              i === index ? { ...row, priority: event.target.value } : row,
                            ),
                          })
                        }
                        placeholder="tier"
                      />
                    </Form.Group>
                    <Form.Group className="col-md-2" controlId={`route-cooldown-${index}`}>
                      <Form.Label className="small text-body-secondary">cooldown (s)</Form.Label>
                      <Form.Control
                        type="number"
                        min={0}
                        step={1}
                        value={route.errorCooldownSeconds}
                        onChange={(event) =>
                          setForm({
                            ...form,
                            routes: form.routes.map((row, i) =>
                              i === index ? { ...row, errorCooldownSeconds: event.target.value } : row,
                            ),
                          })
                        }
                        placeholder="0"
                      />
                    </Form.Group>
                    <div className="col-md-2">
                      {/* the control-only column: the row's bottom
                          alignment pins the button to the selects'
                          bottoms; mb-1 (4px) lifts it by half the 7px
                          btn-sm height gap so its center stays on theirs */}
                      <Button
                        type="button"
                        variant="outline-danger"
                        size="sm"
                        className="d-inline-flex align-items-center gap-1 mb-1"
                        onClick={() =>
                          setForm({ ...form, routes: form.routes.filter((_, i) => i !== index) })
                        }
                        disabled={form.routes.length === 1}
                        title={form.routes.length === 1 ? "At least one route is required" : "Remove route"}
                      >
                        <Trash2 aria-hidden="true" size={14} />
                        Remove
                      </Button>
                    </div>
                  </div>
                  {/* the catalog status renders below the row — it moves
                      only what follows the row, never the row's columns */}
                  <RouteCatalogStatus catalog={catalog} />
                </div>
              );
            })}
          </div>
          <Button
            type="button"
            variant="outline-secondary"
            size="sm"
            className="mt-2 d-inline-flex align-items-center gap-1"
            onClick={() => setForm({ ...form, routes: [...form.routes, emptyRoute()] })}
          >
            <Plus aria-hidden="true" size={14} />
            Add route
          </Button>
          {upstreams.length === 0 && (
            <div className="form-text">
              No upstreams configured — add one under Upstreams first; every route names a configured upstream id.
            </div>
          )}

          <div className="row g-3 mt-1">
            <Form.Group className="col-md-3" controlId="model-limits-context">
              <Form.Label>limits.context</Form.Label>
              <Form.Control
                type="number"
                min={1}
                step={1}
                value={form.context}
                onChange={(event) => setForm({ ...form, context: event.target.value })}
                placeholder="optional"
              />
            </Form.Group>
            <Form.Group className="col-md-3" controlId="model-limits-output">
              <Form.Label>limits.output</Form.Label>
              <Form.Control
                type="number"
                min={1}
                step={1}
                value={form.output}
                onChange={(event) => setForm({ ...form, output: event.target.value })}
                placeholder="optional"
              />
              <div className="form-text">Optional manual budgets; both empty = no limits block.</div>
            </Form.Group>
            <Form.Group className="col-md-3" controlId="model-retry-retries">
              <Form.Label>retry.retries</Form.Label>
              <Form.Control
                type="number"
                min={1}
                max={MAX_MODEL_RETRIES}
                step={1}
                value={form.retries}
                onChange={(event) => setForm({ ...form, retries: event.target.value })}
                placeholder="optional"
              />
            </Form.Group>
            <Form.Group className="col-md-3" controlId="model-retry-intervalMs">
              <Form.Label>retry.intervalMs</Form.Label>
              <Form.Control
                type="number"
                min={0}
                max={MAX_RETRY_INTERVAL_MS}
                step={1}
                value={form.retryIntervalMs}
                onChange={(event) => setForm({ ...form, retryIntervalMs: event.target.value })}
                placeholder="optional"
              />
              <div className="form-text">
                Optional retry policy (repeat routing passes and the pause
                before each); both empty = no retry block.
              </div>
            </Form.Group>
          </div>

          <p className="form-text mb-0">
            Saving validates and persists to config.json, then hot-applies —
            update replaces routes, balance, limits and retry wholesale; the
            alias itself is immutable.
          </p>
      </EditorModal>

      <ConfirmModal dialog={dialog} onDismiss={() => setDialog(null)} />
    </section>
  );
}
