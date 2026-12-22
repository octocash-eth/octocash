import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { PlanError } from "~/components/transaction-plan/loading-states/plan-error";
import { PlanningLoader } from "~/components/transaction-plan/loading-states/planning-loader";
import { Button } from "~/components/ui/button";
import { WarningBox } from "~/components/ui/warning-box";
import type { RunView } from "~/context/run-store";
import { createTransactionError } from "~/lib/errors";
import type { RunRequest } from "~/lib/run-record";
import { runScope } from "~/lib/run-scope";
import { receiverTitle } from "~/lib/run-totals";
import { signatureNeeds } from "~/lib/safe-rounds";
import { type ConsolidationState, ERROR_CODES, type TokenAmount } from "~/lib/types";
import type { AmountStatus } from "./edit-amount";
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
    request?: RunRequest | null;
  };
  /** The plan with the prices of now; without steps while there is no plan. */
  state: ConsolidationState;
  otherRun: { id: string } | null;
  onStart: () => void;
  onReplan: () => void;
  /** To change the destination of a consolidation. */
  change?: ReactNode;
  /** To use another amount of one of the tokens, see `getTokenId`. */
  onChangeAmount?: (tokenId: string, amount: string) => void;
  /** Plans a payment that is `missing` short again, with `more` added. */
  onAddMore?: (more: TokenAmount[], missing: bigint) => void;
  /** Raises what the dashboard picks for the payment by `missing`, before going back there. */
  onRaise?: (missing: bigint) => void;
}

/** The plan before it starts, also while it is being made. */
export function RunReview({
  view,
  state,
  otherRun,
  onStart,
  onReplan,
  change,
  onChangeAmount,
  onAddMore = () => {},
  onRaise = () => {},
}: RunReviewProps) {
  const [editedId, setEditedId] = useState<string | null>(null);
  const [amountStatus, setAmountStatus] = useState<AmountStatus>("same");
  const editing = onChangeAmount && {
    tokenId: editedId,
    setTokenId: (id: string | null) => {
      setEditedId(id);
      setAmountStatus("same");
    },
    onStatus: setAmountStatus,
    onSave: onChangeAmount,
  };
  // The plan on screen is still that of the amount from before.
  const isOutdated = editing !== undefined && editedId !== null && amountStatus !== "same";
  const isAmountInvalid = isOutdated && amountStatus === "invalid";
  const editNoteId = useId();
  const { planError, planWarnings, missingSigners, startError, isStarting, planMissing } = view;
  const hasPlan = view.phase === "review";
  const isPayment = state.payment !== undefined;
  const needs = signatureNeeds(state);
  const holder = runScope(state).kind === "safe" ? "this Safe" : "your wallet";

  return (
    <RunLayout
      hasBottomBar={hasPlan}
      steps={hasPlan && <RunSteps state={state} />}
      aside={
        hasPlan ? (
          <RunSummary state={state} tense="will" isReview change={change} editing={editing}>
            {needs.length > 0 && <SignaturesNeeded state={state} needs={needs} />}
          </RunSummary>
        ) : (
          <RunSummary state={state} tense="will" isPlanning isReview change={change} editing={editing} />
        )
      }
    >
      {planWarnings.length > 0 && (
        <WarningBox title="Some tokens were left out">
          {planWarnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
        </WarningBox>
      )}
      {!hasPlan && (view.phase !== "plan-error" || otherRun || startError) && (
        <div className="space-y-3 rounded-xl border border-border bg-card px-5 py-4 text-card-foreground">
          <Obstacles history={homeOf(state).history} otherRun={otherRun} missingSigners={[]} startError={startError} />
          {view.phase !== "plan-error" && <PlanningLoader phase={view.planningPhase} />}
        </div>
      )}
      {view.phase === "plan-error" &&
        (isPayment && planMissing ? (
          <PlannedTooLittle
            state={state}
            missing={planMissing}
            form={view.request?.form}
            onAdd={(more) => onAddMore(more, planMissing)}
            onRaise={() => onRaise(planMissing)}
          />
        ) : (
          <PlanError
            error={planError}
            onRetry={onReplan}
            // Only what an outside service caused can pass by itself.
            autoRetry={createTransactionError(new Error(planError)).code === ERROR_CODES.EXTERNAL_API_ERROR}
            attemptNumber={view.attemptCount}
          />
        ))}
      {hasPlan && (
        <div className="md:flex md:flex-col md:items-center md:gap-3">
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
            {isAmountInvalid && (
              <p id={editNoteId} className="text-[13px] text-muted-foreground">
                Fix the new amount first.
              </p>
            )}
            <Button
              aria-describedby={isAmountInvalid ? editNoteId : undefined}
              onClick={() => {
                // Leaving the field saves it, but not every browser leaves it for a click here.
                if (isOutdated) (document.activeElement as HTMLElement | null)?.blur();
                else onStart();
              }}
              isLoading={isStarting}
              disabled={isAmountInvalid || otherRun !== null || missingSigners.length > 0}
              // Leaves room for the shadow, and on mobile for the support button.
              className="h-12 w-[calc(100%-3px)] px-8 text-base font-semibold max-md:w-[calc(100%-62px)]"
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
          <div className="space-y-2 text-[13px] text-muted-foreground md:text-center">
            <p>
              {isPayment
                ? `If prices move and there isn't enough, nothing is sent to them. The money stays in ${holder}.`
                : "Your wallet will ask you to confirm each transaction."}
            </p>
            {needs.length > 0 && <p>{feePayersText(state)}</p>}
          </div>
        </div>
      )}
    </RunLayout>
  );
}

/** Below the steps, and on mobile at the bottom of the screen, beside the support button. */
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
      className="space-y-2.5 md:w-80 md:max-w-full max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-40 max-md:border-t max-md:border-border max-md:bg-card max-md:px-4 max-md:pt-3.5 max-md:pb-4 max-md:shadow-[0_-6px_16px_rgba(40,4,61,0.06)]"
    >
      {children}
    </div>
  );
}
