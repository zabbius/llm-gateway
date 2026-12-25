/**
 * The shared cascade-delete flow of the Models and Upstreams sections
 * (specs/decisions/024-spa-cascade-delete.md): reads a fresh snapshot, previews
 * the plan in the ConfirmModal, runs it and reports the outcome.
 */
import { useCallback, useRef, useState } from "react";
import { fetchClients, fetchModels, fetchUpstreams } from "../api.ts";
import { planCascade, type CascadePlan, type CascadeTarget } from "../cascade.ts";
import { cascadeFailureMessage, runCascade } from "../cascade-runner.ts";
import { CascadeSummary } from "./CascadeSummary.tsx";
import type { ConfirmDialog } from "./ConfirmModal.tsx";

/** The section-owned state the cascade flow rides on. */
export interface CascadeDeleteDeps {
  /** Re-reads the section's data after a run (it clears the section's alert). */
  readonly refresh: () => Promise<void>;
  readonly setError: (message: string | null) => void;
  /** Raised while the snapshot is read and while the steps run. */
  readonly setBusy: (busy: boolean) => void;
}

export interface CascadeDelete {
  /** The open confirmation, or null — pass to ConfirmModal. */
  readonly dialog: ConfirmDialog | null;
  /** Open the preview dialog for one delete target. */
  readonly requestRemove: (target: CascadeTarget) => void;
  readonly dismiss: () => void;
}

export function useCascadeDelete({ refresh, setError, setBusy }: CascadeDeleteDeps): CascadeDelete {
  const [dialog, setDialog] = useState<ConfirmDialog | null>(null);
  const preparingRef = useRef(false);

  const requestRemove = useCallback(
    (target: CascadeTarget): void => {
      if (preparingRef.current || dialog !== null) return;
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
        setDialog({
          title: target.kind === "upstream" ? "Delete upstream" : "Delete alias",
          body: (
            <>
              <p className="mb-3">
                {target.kind === "upstream" ? (
                  <>
                    Delete upstream <code>{target.id}</code>?
                  </>
                ) : (
                  <>Delete alias "{target.alias}"? The next /llm/v1 request naming it answers 404.</>
                )}
              </p>
              <CascadeSummary plan={plan} />
            </>
          ),
          confirmLabel: "Delete",
          destructive: true,
          confirmDisabled: plan.blocked.length > 0,
          onConfirm: () => {
            setDialog(null);
            setBusy(true);
            setError(null);
            void (async (): Promise<void> => {
              try {
                const result = await runCascade(plan);
                // refresh clears the alert first, so the failure message lands after it.
                await refresh();
                const message = cascadeFailureMessage(plan, result);
                if (message !== null) setError(message);
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : String(cause));
              } finally {
                setBusy(false);
              }
            })();
          },
        });
      })();
    },
    [dialog, refresh, setError, setBusy],
  );

  const dismiss = useCallback(() => setDialog(null), []);

  return { dialog, requestRemove, dismiss };
}
