/**
 * The executor for a cascade plan (`web/src/cascade.ts`): walks the ordered
 * steps and runs each as an ordinary management CRUD call from
 * `web/src/api.ts`.
 *
 * The runner is deliberately dumb and sequential:
 *
 *   - a blocked plan (non-empty `blocked`) never sends anything — it comes
 *     back with the reasons unchanged, so the dialog can render them;
 *   - a step that throws stops the walk — the result carries the steps that
 *     already applied and the failure's message (the OpenAI envelope's
 *     `message`, via `ApiFetchError`, when the gateway produced one);
 *   - it never retries: a refusal is a state the operator has to see, and
 *     the sections re-read the three collections after the run anyway.
 *
 * The runner owns no React state and no snapshot — the plan is the input.
 */
import {
  deleteModel,
  deleteUpstream,
  updateClient,
  updateModel,
} from "./api.ts";
import type { CascadePlan, CascadeStep } from "./cascade.ts";

/** The outcome of one cascade run — what landed, and where it stopped. */
export interface CascadeRunResult {
  /** The steps that applied, in cascade order. */
  readonly applied: readonly CascadeStep[];
  /** Present when a step threw; the run stopped right before it. */
  readonly failure?: { readonly step: CascadeStep; readonly message: string };
}

/** Run one plan. Never throws: every failure is returned in the result. */
export async function runCascade(plan: CascadePlan): Promise<CascadeRunResult> {
  if (plan.blocked.length > 0) {
    return { applied: [] };
  }
  const applied: CascadeStep[] = [];
  for (const step of plan.steps) {
    try {
      await runStep(step);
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

async function runStep(step: CascadeStep): Promise<void> {
  switch (step.kind) {
    case "update-client":
      await updateClient(step.name, step.body);
      return;
    case "update-model":
      await updateModel(step.alias, step.body);
      return;
    case "delete-model":
      await deleteModel(step.alias);
      return;
    case "delete-upstream":
      await deleteUpstream(step.id);
      return;
  }
}
