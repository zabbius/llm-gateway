/**
 * The executor for a cascade plan (`web/src/cascade.ts`; see
 * specs/decisions/024-spa-cascade-delete.md): walks the steps in order as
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
import type { CascadePlan, CascadeStep } from "./cascade.ts";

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
  /** Present when a step threw; the run stopped right before it. */
  readonly failure?: { readonly step: CascadeStep; readonly message: string };
}

/** Run one plan. Never throws: every failure is returned in the result. */
export async function runCascade(
  plan: CascadePlan,
  executor: CascadeExecutor = API_EXECUTOR,
): Promise<CascadeRunResult> {
  if (plan.blocked.length > 0) {
    return { applied: [] };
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
 * failure's envelope message (specs/decisions/024-spa-cascade-delete.md D5). */
export function cascadeFailureMessage(plan: CascadePlan, result: CascadeRunResult): string | null {
  if (result.failure === undefined) return null;
  const total = plan.steps.length;
  return result.applied.length === 0
    ? result.failure.message
    : `Applied ${result.applied.length} of ${total} steps, then failed: ${result.failure.message}`;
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
  }
}
