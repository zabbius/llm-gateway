/**
 * The executor for a cascade plan (`web/src/cascade.ts`; see
 * specs/decisions/023-spa-cascade-delete.md): walks the steps in order as
 * ordinary management calls — a blocked plan sends nothing, a throwing step
 * stops the walk and leaves the applied prefix in the result.
 */
import {
  deleteModel,
  deleteUpstream,
  updateClient,
  updateModel,
} from "./api.ts";
import type { ClientWriteRequest, ModelAliasWriteRequest } from "./api.ts";
import type { CascadePlan, CascadeSnapshot, CascadeStep } from "./cascade.ts";

/** The management calls a cascade step maps to — the tests inject a fake. */
export interface CascadeExecutor {
  updateClient(name: string, body: ClientWriteRequest): Promise<unknown>;
  updateModel(alias: string, body: ModelAliasWriteRequest): Promise<unknown>;
  deleteModel(alias: string): Promise<unknown>;
  deleteUpstream(id: string): Promise<unknown>;
}

const API_EXECUTOR: CascadeExecutor = { updateClient, updateModel, deleteModel, deleteUpstream };

/** The outcome of one cascade run — what landed, and where it stopped. */
export interface CascadeRunResult {
  /** The steps that applied, in cascade order. */
  readonly applied: readonly CascadeStep[];
  /**
   * Present when the run stopped before completing: a step threw (`step`
   * names it) or the plan was blocked before the first call (`step` absent —
   * nothing was attempted).
   */
  readonly failure?: { readonly step?: CascadeStep; readonly message: string };
}

/** Run one plan. Never throws: every failure is returned in the result. */
export async function runCascade(
  plan: CascadePlan,
  executor: CascadeExecutor = API_EXECUTOR,
): Promise<CascadeRunResult> {
  // A blocked plan sends nothing (ADR-023 D3), but the outcome still says why:
  // the confirm button's disabled state is UI-only and must not be the only
  // thing standing between a blocked plan and a silent no-op run (D5).
  if (plan.blocked.length > 0) {
    return { applied: [], failure: { message: blockedFailureMessage(plan) } };
  }
  const applied: CascadeStep[] = [];
  for (const step of plan.steps) {
    try {
      await runStep(step, executor);
      applied.push(step);
    } catch (cause) {
      return {
        applied,
        failure: { step, message: cause instanceof Error ? cause.message : String(cause) },
      };
    }
  }
  return { applied };
}

/** The alert text for a failed run: how much already applied, then the
 * failure's envelope message (specs/decisions/023-spa-cascade-delete.md D5). */
export function cascadeFailureMessage(plan: CascadePlan, result: CascadeRunResult): string | null {
  if (result.failure === undefined) return null;
  const total = plan.steps.length;
  return result.applied.length === 0
    ? result.failure.message
    : `Applied ${result.applied.length} of ${total} steps, then failed: ${result.failure.message}`;
}

/** The failure text for a run stopped before anything applied because the
 * plan was blocked — every blocker, "; "-joined, so a confirm that slips
 * past the disabled button reports the whole refusal instead of silently
 * doing nothing (specs/decisions/023-spa-cascade-delete.md D4/D5). */
function blockedFailureMessage(plan: CascadePlan): string {
  return `Delete is blocked, nothing was applied: ${plan.blocked.join("; ")}`;
}

/** The alert text after a confirm: the section re-read (`refresh`) and the
 * cascade each fail independently, and the later message must not clobber the
 * earlier one — the operator needs both facts on one line. */
export function combineFailureMessages(
  refreshFailure: string | null,
  cascadeFailure: string | null,
): string | null {
  if (refreshFailure === null) return cascadeFailure;
  if (cascadeFailure === null) return refreshFailure;
  return `${refreshFailure} — the listing was not re-read after the cascade: ${cascadeFailure}`;
}

/** Confirm's outcome: run the plan, then re-read the section, and return one
 * alert message. The re-read runs after the cascade so the section's
 * alert-clearing lands before the combined message — and a failed re-read is
 * never overwritten by the cascade text. A throwing re-read propagates. */
export async function runCascadeThenRefresh(
  plan: CascadePlan,
  refresh: () => Promise<string | null>,
  executor: CascadeExecutor = API_EXECUTOR,
): Promise<string | null> {
  const result = await runCascade(plan, executor);
  const refreshFailure = await refresh();
  return combineFailureMessages(refreshFailure, cascadeFailureMessage(plan, result));
}

/** The alert text when the configuration changed between the previewed
 * snapshot and the confirm — the shown plan is stale, so nothing may run
 * (ADR-023 D2). */
const STALE_PREVIEW_MESSAGE =
  "The configuration changed while the dialog was open — the preview is stale, nothing was applied. Reopen the delete dialog to review the current plan.";

/** Confirm's pre-flight (ADR-023 D2): re-read the three-collection snapshot
 * and compare it with the one the preview was built over — any divergence
 * means the confirmed list no longer matches the configuration, so nothing
 * runs and the stale-preview line is the alert. An unchanged snapshot runs
 * the previewed plan and re-reads the section (runCascadeThenRefresh). A
 * throwing re-read propagates — the comparison precedes the first call, so
 * a failed pre-flight has sent nothing. */
export async function confirmCascadePlan(
  preview: { readonly snapshot: CascadeSnapshot; readonly plan: CascadePlan },
  readSnapshot: () => Promise<CascadeSnapshot>,
  refresh: () => Promise<string | null>,
  executor: CascadeExecutor = API_EXECUTOR,
): Promise<string | null> {
  const fresh = await readSnapshot();
  if (JSON.stringify(fresh) !== JSON.stringify(preview.snapshot)) {
    return STALE_PREVIEW_MESSAGE;
  }
  return runCascadeThenRefresh(preview.plan, refresh, executor);
}

async function runStep(step: CascadeStep, executor: CascadeExecutor): Promise<void> {
  switch (step.kind) {
    case "update-client":
      await executor.updateClient(step.name, step.body);
      return;
    case "update-model":
      await executor.updateModel(step.alias, step.body);
      return;
    case "delete-model":
      await executor.deleteModel(step.alias);
      return;
    case "delete-upstream":
      await executor.deleteUpstream(step.id);
      return;
    default: {
      // Exhaustiveness guard: a new CascadeStep variant must map to its
      // management call here — a silent fall-through would apply nothing
      // while the caller still counts the step as applied.
      const unhandled: never = step;
      throw new Error(`unhandled cascade step kind: ${JSON.stringify(unhandled)}`);
    }
  }
}
