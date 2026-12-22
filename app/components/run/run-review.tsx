import { TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { PlanError } from "~/components/transaction-plan/loading-states/plan-error";
import { PlanningLoader } from "~/components/transaction-plan/loading-states/planning-loader";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import type { RunView } from "~/context/run-store";
import { createTransactionError } from "~/lib/errors";
import { runScope } from "~/lib/run-scope";
import { receiverTitle } from "~/lib/run-totals";
import { signatureNeeds } from "~/lib/safe-rounds";
import { type ConsolidationState, ERROR_CODES } from "~/lib/types";
import { RunAmounts } from "./run-amounts";
import { homeOf, Obstacles, RunLayout } from "./run-layout";
import { PlannedTooLittle, paymentText } from "./run-payment";
import { feePayersText, SignaturesNeeded } from "./run-signatures";
import { RunSteps } from "./run-steps";
import { RunSummary, receivedText } from "./run-summary";

interface RunReviewProps {
  view: Pick<
    RunView,
    | "phase"
    | "planningPhase"
    | "planError"
    | "planWarnings"
    | "attemptCount"
    | "missingSigners"
    | "startError"
    | "isStarting"
  > & {
    /** A payment that the quotes of now don't cover: by how much. */
    planMissing?: bigint | null;
  };
  /** The plan with the prices of now; without steps while there is no plan. */
  state: ConsolidationState;
  otherRun: { id: string } | null;
  onStart: () => void;
  onReplan: () => void;
  /** Raises what the dashboard picks for the payment by `missing`, before going back there. */
  onRaise?: (missing: bigint) => void;
}

/** The plan before it starts, also while it is being made. */
export function RunReview({ view, state, otherRun, onStart, onReplan, onRaise = () => {} }: RunReviewProps) {
  const { planError, planWarnings, missingSigners, startError, isStarting, planMissing } = view;
  const hasPlan = view.phase === "review";
  const isPayment = state.payment !== undefined;
  const needs = signatureNeeds(state);
  const holder = runScope(state).kind === "safe" ? "this Safe" : "your wallet";

  return (
    <RunLayout
      hasBottomBar={hasPlan}
      aside={
        hasPlan ? (
          <RunSummary state={state} tense="will">
            {needs.length > 0 && <SignaturesNeeded state={state} needs={needs} />}
            <ActionBar>
              {/* Below, the summary itself is off the screen. */}
              <p aria-hidden className="flex justify-between gap-4 text-sm md:hidden">
                <span className="text-muted-foreground">{receiverTitle(state, "will")}</span>
                <span className="font-semibold tabular-nums">{receivedText(state, "will")}</span>
              </p>
              <Obstacles
                history={homeOf(state).history}
                otherRun={otherRun}
                missingSigners={missingSigners}
                startError={startError}
              />
              <Button
                onClick={onStart}
                isLoading={isStarting}
                disabled={otherRun !== null || missingSigners.length > 0}
                // Leaves room for the shadow, and on mobile for the support button.
                className="h-12 w-[calc(100%-3px)] text-base font-semibold max-md:w-[calc(100%-62px)] md:h-[46px]"
              >
                {isStarting
                  ? "Starting…"
                  : needs.length > 0
                    ? "Sign and ask the others"
                    : isPayment
                      ? `Send ${paymentText(state)}`
                      : "Consolidate tokens"}
              </Button>
            </ActionBar>
            <p className="mt-3 text-[13px] text-muted-foreground">
              {isPayment
                ? `If prices move and there isn't enough, nothing is sent to them. The money stays in ${holder}.`
                : "Your wallet will ask you to confirm each transaction."}
            </p>
            {needs.length > 0 && <p className="mt-2 text-[13px] text-muted-foreground">{feePayersText(state)}</p>}
          </RunSummary>
        ) : (
          <div className="space-y-3 rounded-xl border border-border bg-card px-5 py-4 text-card-foreground">
            <Obstacles
              history={homeOf(state).history}
              otherRun={otherRun}
              missingSigners={[]}
              startError={startError}
            />
            {view.phase === "plan-error" && isPayment && planMissing ? (
              <PlannedTooLittle state={state} missing={planMissing} onRaise={onRaise} />
            ) : view.phase === "plan-error" ? (
              <PlanError
                error={planError}
                onRetry={onReplan}
                // Only what an outside service caused can pass by itself.
                autoRetry={createTransactionError(new Error(planError)).code === ERROR_CODES.EXTERNAL_API_ERROR}
                attemptNumber={view.attemptCount}
              />
            ) : (
              <PlanningLoader phase={view.planningPhase} />
            )}
          </div>
        )
      }
    >
      {planWarnings.length > 0 && (
        <Alert>
          <TriangleAlertIcon />
          <AlertTitle>Some tokens were left out</AlertTitle>
          <AlertDescription>
            {planWarnings.map((warning) => (
              <p key={warning}>{warning}</p>
            ))}
          </AlertDescription>
        </Alert>
      )}
      <RunAmounts state={state} tense="will" isPlanning={!hasPlan} isReview />
      {hasPlan && <RunSteps state={state} />}
    </RunLayout>
  );
}

/** In the summary card, and on mobile at the bottom of the screen, beside the support button. */
function ActionBar({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // Its height changes with what it says. The run bar of another run stays above it on mobile.
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement;
    const observer = new ResizeObserver(() => root.style.setProperty("--run-action-bar", `${bar.offsetHeight}px`));
    observer.observe(bar);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--run-action-bar");
    };
  }, []);
  return (
    <div
      ref={ref}
      data-slot="run-action-bar"
      className="mt-4 space-y-2.5 max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-40 max-md:mt-0 max-md:border-t max-md:border-border max-md:bg-card max-md:px-4 max-md:pt-3.5 max-md:pb-4 max-md:shadow-[0_-6px_16px_rgba(40,4,61,0.06)]"
    >
      {children}
    </div>
  );
}
