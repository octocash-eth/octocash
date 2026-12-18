import { ExecutionStatusAlert } from "./execution-status-alert";
import { PlanList } from "./plan-list";
import type { ViewerProps } from "./types";

/**
 * Shows a stored run, read-only: its steps, and how it ended. Going on with it is done on its run page, which takes the
 * lock and checks what was already sent.
 */
export function TransactionPlanViewer({ state }: ViewerProps) {
  const isStopped = state.status === "completed" || state.status === "partial" || state.status === "paused";
  return (
    <div className="space-y-3 sm:space-y-4">
      <PlanList state={state} />
      {isStopped && <ExecutionStatusAlert status={state.status} error={state.plan[state.currentStepIndex]?.error} />}
    </div>
  );
}
