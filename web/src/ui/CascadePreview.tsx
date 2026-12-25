import type { ReactNode } from "react";
import type { CascadePlan, CascadeTarget } from "../cascade.ts";
import { CascadeSummary } from "./CascadeSummary.tsx";

/**
 * The body a delete confirmation renders (specs/decisions/024-spa-cascade-delete.md
 * D2): the target prompt, then the ordered plan preview.
 */
export function CascadePreview({
  target,
  plan,
}: {
  readonly target: CascadeTarget;
  readonly plan: CascadePlan;
}): ReactNode {
  return (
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
  );
}
