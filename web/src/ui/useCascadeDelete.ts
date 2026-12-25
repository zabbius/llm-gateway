/**
 * The cascade-delete flow shared by the Models and Upstreams sections
 * (specs/decisions/024-spa-cascade-delete.md D2): reads a fresh
 * snapshot, exposes the pending plan for the section's ConfirmModal, and on
 * confirm re-checks the snapshot before running — the previewed plan only
 * ever runs over the configuration it previewed.
 */
import { useCallback, useRef, useState } from "react";
import { fetchClients, fetchModels, fetchUpstreams } from "../api.ts";
import {
  planCascade,
  type CascadePlan,
  type CascadeSnapshot,
  type CascadeTarget,
} from "../cascade.ts";
import { confirmCascadePlan } from "../cascade-runner.ts";

/** The section-owned state the cascade flow rides on. */
export interface CascadeDeleteDeps {
  /**
   * Re-reads the section's data after a run (it clears the section's alert).
   * Returns the failure it reported — null when the re-read succeeded — so the
   * confirm flow can combine it with the cascade outcome instead of clobbering
   * it.
   */
  readonly refresh: () => Promise<string | null>;
  readonly setError: (message: string | null) => void;
  /** Raised while the snapshot is read and while the steps run. */
  readonly setBusy: (busy: boolean) => void;
}

/** The plan awaiting the operator's confirmation: the target it was built
 * for, the plan, and the snapshot both were computed over — the confirm
 * re-reads and refuses to run when the live configuration has moved on
 * (ADR-024 D2). */
export interface CascadePending {
  readonly target: CascadeTarget;
  readonly snapshot: CascadeSnapshot;
  readonly plan: CascadePlan;
}

export interface CascadeDelete {
  /** The open confirmation's data, or null — the section composes its ConfirmDialog from this. */
  readonly pending: CascadePending | null;
  /** Read a fresh snapshot and plan the delete for one target. */
  readonly requestRemove: (target: CascadeTarget) => void;
  /** Run the pending plan; wire to the ConfirmDialog's onConfirm. */
  readonly confirm: () => void;
  readonly dismiss: () => void;
}

/** The fresh three-collection snapshot — the planner's input and the
 * confirm's comparison basis (ADR-024 D2). */
async function readSnapshot(): Promise<CascadeSnapshot> {
  const [upstreamList, modelList, clientList] = await Promise.all([
    fetchUpstreams(),
    fetchModels(),
    fetchClients(),
  ]);
  return {
    upstreams: upstreamList.upstreams,
    models: modelList.models,
    clients: clientList.clients,
  };
}

export function useCascadeDelete({ refresh, setError, setBusy }: CascadeDeleteDeps): CascadeDelete {
  const [pending, setPending] = useState<CascadePending | null>(null);
  const preparingRef = useRef(false);
  const runningRef = useRef(false);

  const requestRemove = useCallback(
    (target: CascadeTarget): void => {
      if (preparingRef.current || pending !== null) return;
      preparingRef.current = true;
      setBusy(true);
      setError(null);
      void (async (): Promise<void> => {
        let snapshot: CascadeSnapshot;
        try {
          snapshot = await readSnapshot();
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
          return;
        } finally {
          preparingRef.current = false;
          setBusy(false);
        }
        setPending({ target, snapshot, plan: planCascade(target, snapshot) });
      })();
    },
    [pending, setError, setBusy],
  );

  const confirm = useCallback((): void => {
    // Same re-entry guard as requestRemove: a proxied double click must not
    // start a second run (specs/domains/frontend.md).
    if (runningRef.current || pending === null) return;
    runningRef.current = true;
    const { snapshot, plan } = pending;
    setPending(null);
    setBusy(true);
    setError(null);
    void (async (): Promise<void> => {
      try {
        setError(await confirmCascadePlan({ snapshot, plan }, readSnapshot, refresh));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        runningRef.current = false;
        setBusy(false);
      }
    })();
  }, [pending, refresh, setError, setBusy]);

  const dismiss = useCallback(() => setPending(null), []);

  return { pending, requestRemove, confirm, dismiss };
}
