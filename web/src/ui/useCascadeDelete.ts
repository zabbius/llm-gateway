/**
 * The cascade-delete flow shared by the Models and Upstreams sections
 * (specs/decisions/024-spa-cascade-delete.md): reads a fresh snapshot, exposes
 * the pending plan for the section's ConfirmModal, runs it on confirm and
 * reports the outcome.
 */
import { useCallback, useRef, useState } from "react";
import { fetchClients, fetchModels, fetchUpstreams } from "../api.ts";
import { planCascade, type CascadePlan, type CascadeTarget } from "../cascade.ts";
import { cascadeFailureMessage, combineFailureMessages, runCascade } from "../cascade-runner.ts";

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

/** The plan awaiting the operator's confirmation, with the target it was built for. */
export interface CascadePending {
  readonly target: CascadeTarget;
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

export function useCascadeDelete({ refresh, setError, setBusy }: CascadeDeleteDeps): CascadeDelete {
  const [pending, setPending] = useState<CascadePending | null>(null);
  const preparingRef = useRef(false);

  const requestRemove = useCallback(
    (target: CascadeTarget): void => {
      if (preparingRef.current || pending !== null) return;
      preparingRef.current = true;
      setBusy(true);
      setError(null);
      void (async (): Promise<void> => {
        let plan: CascadePlan;
        try {
          const [upstreamList, modelList, clientList] = await Promise.all([
            fetchUpstreams(),
            fetchModels(),
            fetchClients(),
          ]);
          plan = planCascade(target, {
            upstreams: upstreamList.upstreams,
            models: modelList.models,
            clients: clientList.clients,
          });
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
          return;
        } finally {
          preparingRef.current = false;
          setBusy(false);
        }
        setPending({ target, plan });
      })();
    },
    [pending, setError, setBusy],
  );

  const confirm = useCallback((): void => {
    if (pending === null) return;
    const { plan } = pending;
    setPending(null);
    setBusy(true);
    setError(null);
    void (async (): Promise<void> => {
      try {
        const result = await runCascade(plan);
        // refresh clears the alert first, so the combined outcome lands after
        // it — and a failed re-read is never overwritten by the cascade text.
        const refreshFailure = await refresh();
        setError(combineFailureMessages(refreshFailure, cascadeFailureMessage(plan, result)));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    })();
  }, [pending, refresh, setError, setBusy]);

  const dismiss = useCallback(() => setPending(null), []);

  return { pending, requestRemove, confirm, dismiss };
}
