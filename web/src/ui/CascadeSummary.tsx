import type { ReactNode } from "react";
import { Alert } from "react-bootstrap";
import type { CascadePlan } from "../cascade.ts";

/**
 * The consequence preview a delete confirmation renders: every step the
 * cascade would run, in order, with its reason — and, when the plan is
 * `blocked`, the reasons the delete cannot proceed. A blocked plan keeps
 * its `steps`, so the operator still sees what would have been touched.
 */
export function CascadeSummary({ plan }: { plan: CascadePlan }): ReactNode {
  return (
    <>
      {plan.blocked.length > 0 ? (
        <Alert variant="danger" className="mb-3">
          <Alert.Heading as="h2" className="h6">
            This delete cannot proceed
          </Alert.Heading>
          <ul className="mb-0">
            {plan.blocked.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </Alert>
      ) : null}
      {plan.summary.length > 0 ? (
        <>
          {/* A blocked plan keeps its steps visible (D4) — the lead-in only
           * stops claiming that confirming will perform them. */}
          <p className="mb-2">
            {plan.blocked.length > 0
              ? "If the blockers were resolved, confirming would remove or rewrite the following, in this order:"
              : "Confirming removes or rewrites the following, in this order:"}
          </p>
          <ol className="mb-0">
            {plan.summary.map((line, index) => (
              <li key={`${index}-${line}`}>{line}</li>
            ))}
          </ol>
        </>
      ) : null}
    </>
  );
}
