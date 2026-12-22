import { Loader2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { Hex } from "viem";
import { ExecutionStatusAlert } from "~/components/transaction-plan/execution-status-alert";
import { Button } from "~/components/ui/button";
import { safeAppQueueUrl } from "~/data/safe-contracts";
import type { LiveProgress } from "~/hooks/use-consolidation-execution";
import { canReadRecords } from "~/lib/consolidation-store";
import { getErrorMessage, RUNS_UNREADABLE } from "~/lib/errors";
import { paymentStep } from "~/lib/payment";
import { paymentMayBeOut } from "~/lib/payment-topup";
import { isReplacedInSafe, moneyPlace, runOutcome, unsureAbout } from "~/lib/run-outcome";
import { holderWord } from "~/lib/run-scope";
import { currentPhase, tokenText } from "~/lib/run-totals";
import { lastTryText, type SafeWait, safeRequestOf } from "~/lib/safe-wait";
import { mayOutliveNumber } from "~/lib/settle-proposal";
import { getChainName } from "~/lib/tokens";
import { type ConsolidationState, ERROR_CODES, type TransactionError } from "~/lib/types";
import { formatAddress } from "~/lib/utils";
import { RunAmounts } from "./run-amounts";
import { homeOf, InfoCard, Obstacles, RunLayout, withHistoryLink } from "./run-layout";
import {
  PaidBeforeChoices,
  PaidBeforeList,
  type PaymentActions,
  paymentPauseOf,
  paymentPauseText,
  ShortChoices,
  UnsureChoices,
} from "./run-payment";
import { CHECK_PAID_ELSEWHERE, RunSignatures, SafeLink, WaitPhase, waitInfo } from "./run-signatures";
import { RunSteps } from "./run-steps";
import { RunSummary } from "./run-summary";

interface RunProgressProps {
  state: ConsolidationState;
  liveProgress?: LiveProgress;
  /** Another tab is busy with it; this one shows what that tab stored. */
  isElsewhere?: boolean;
}

export function RunProgress({ state, liveProgress, isElsewhere = false }: RunProgressProps) {
  const phase = (
    <>
      <Loader2 aria-hidden className="size-5 shrink-0 animate-spin text-pink-700 dark:text-pink-400" />
      {currentPhase(state)}
    </>
  );
  return (
    <RunLayout
      aside={
        <>
          <RunSummary
            state={state}
            tense="will"
            heading={<h2 className="mb-3 hidden items-center gap-2.5 font-semibold lg:flex">{phase}</h2>}
          />
          <InfoCard>
            {isElsewhere
              ? "This is running in another tab. Keep that tab open until it's done."
              : "You can leave this page. Keep Octocash open until it's done."}
          </InfoCard>
        </>
      }
    >
      {/* Below the desktop layout the summary is at the bottom. Screen readers get the phase from the announcement. */}
      <p
        aria-hidden="true"
        data-testid="run-phase"
        className="flex items-center gap-2.5 rounded-xl border border-border bg-card px-4 py-3.5 font-semibold lg:hidden"
      >
        {phase}
      </p>
      <RunAmounts state={state} tense="will" />
      <RunSteps state={state} liveProgress={liveProgress} />
    </RunLayout>
  );
}

const INTERRUPTED = {
  title: "This run was interrupted",
  message:
    "It stopped before it was done, for example because the tab was closed. Resume first checks what was already sent.",
};

/** These say to go to History to resume, and that is here. */
const MESSAGES_HERE: Partial<Record<string, string>> = {
  [ERROR_CODES.ATTESTATION_TIMEOUT]: "Circle hasn't confirmed the transfer yet. Retry to keep waiting.",
  [ERROR_CODES.OMNIBRIDGE_TIMEOUT]: "The bridge may still be processing. Retry to keep waiting.",
};

/** These say that nothing was sent, which is only about the last try. */
const MESSAGES_AFTER_A_TRY: Partial<Record<string, string>> = {
  [ERROR_CODES.SWAP_ROUTE_FAILED]:
    "A liquidity source on the quoted route is failing right now. Retry for a new quote.",
  [ERROR_CODES.PLAN_OUTDATED]: "The swap route or contract this plan was made for has changed.",
};

/**
 * Why it couldn't be saved, as it is now: older records have another text. Only the last try sent nothing, so that is
 * left out when an earlier one may have sent something.
 */
function notSavedHere(mayBeSent: boolean): string {
  const message = canReadRecords() ? getErrorMessage(ERROR_CODES.RUN_NOT_SAVED)[1] : RUNS_UNREADABLE;
  return mayBeSent ? message.replace(", so nothing was sent", "") : message;
}

function errorHere(
  error: TransactionError,
  mayBeSent: boolean,
  isShared = false,
  history = "/history",
): { title: string; message: ReactNode } {
  if (isShared && error.code === ERROR_CODES.SEND_UNCERTAIN) {
    return { title: error.title, message: "A request may have gone to the other owners. Sign or reject it in Safe." };
  }
  if (error.code === ERROR_CODES.RUN_NOT_SAVED) {
    return { title: error.title, message: withHistoryLink(notSavedHere(mayBeSent), history) };
  }
  const message = (mayBeSent ? MESSAGES_AFTER_A_TRY[error.code] : undefined) ?? MESSAGES_HERE[error.code];
  return { title: error.title, message: message ?? error.message };
}

/** The text of these already says that it may have been sent. */
const SAYS_MAYBE_SENT = new Set<string>([
  ERROR_CODES.NONCE_IGNORED,
  ERROR_CODES.SEND_UNCERTAIN,
  ERROR_CODES.TIMEOUT,
  ERROR_CODES.BUNDLE_NOT_CONFIRMED,
  ERROR_CODES.SAFE_CONFIRMATION_TIMEOUT,
]);

/** These are answered with "Continue anyway". */
const EARLIER_QUESTIONS = new Set<string>([
  ERROR_CODES.EARLIER_SEND_OPEN,
  ERROR_CODES.EARLIER_SEND_LANDED,
  ERROR_CODES.WOULD_CANCEL_EARLIER,
  ERROR_CODES.EARLIER_SENDS_UNREADABLE,
]);

/** What the step itself sent can still go through. These are answered with "Send again anyway". */
const UNSURE_SENDS = new Set<string>([ERROR_CODES.SEND_UNCERTAIN, ERROR_CODES.NONCE_IGNORED]);
/** Then there is something to look for, so the main button says that it looks. */
const LOOKS_AGAIN = new Set<string>([...UNSURE_SENDS, ERROR_CODES.TIMEOUT, ERROR_CODES.TX_NOT_BROADCAST]);

const UNSURE_ABOUT = { this: "this", earlier: "an earlier try", part: "part of this" };

/** Where the money of the step that stopped is, when we know. */
function placeText(state: ConsolidationState): string | null {
  const place = moneyPlace(state);
  if (!place) return null;
  const names = (chainIds: number[]) => new Intl.ListFormat("en").format(chainIds.map(getChainName));
  if (place.kind === "on-its-way") {
    const from = place.fromChainIds.length > 0 ? ` from ${names(place.fromChainIds)}` : "";
    return `${tokenText(place.token)} is on its way${from} to ${names(place.toChainIds)}.`;
  }
  const [first] = place.tokens;
  if (!first) return null;
  const amounts = new Intl.ListFormat("en").format(place.tokens.map((token) => tokenText(token)));
  return `The money is in your ${holderWord(state, first.walletAddress)}: ${amounts} on ${getChainName(first.chainId)} in ${formatAddress(first.walletAddress)}.`;
}

interface RunPausedProps {
  state: ConsolidationState;
  missingSigners: string[];
  /** Whether the rest can go on without the missing wallets. */
  canSkip: boolean;
  startError: string | null;
  isStarting: boolean;
  /** The wallets are still connecting, so we can't say which are missing. */
  isConnecting: boolean;
  /** A tab of an older version may still be running it: going on asks for a second click. */
  mayRunInOlderTab?: boolean;
  otherRun: { id: string } | null;
  onResume: () => void;
  onRetry: () => void;
  /** Makes a new request for the one with this hash, which was replaced or failed in its Safe. */
  onAskAgain?: (safeTxHash: Hex) => void;
  /** Goes on although something sent before can still go through as well, or gets cancelled by it. */
  onGoOnAnyway?: () => void;
  /** Goes on, and never asks again about what it stopped for: that isn't in the wallet. */
  onForgetEarlier?: () => void;
  onSkip: () => void;
  /** The ways out of a payment that paused: without them only Retry is offered. */
  payment?: PaymentActions;
  /** Where its request stands in a Safe, when it stopped at one that others may have. */
  wait?: SafeWait | null;
}

const NO_PAYMENT_ACTIONS: PaymentActions = {
  addTopUp: () => {},
  keepMoney: () => {},
  sendAgain: () => {},
  confirmPaid: async () => false,
  closeWithoutOutcome: () => {},
  closeAsPaid: () => {},
};

export function RunPaused({
  state,
  missingSigners,
  canSkip,
  startError,
  isStarting,
  isConnecting,
  mayRunInOlderTab = false,
  otherRun,
  onResume,
  onRetry,
  onAskAgain = () => {},
  onGoOnAnyway = () => {},
  onForgetEarlier = () => {},
  onSkip,
  payment = NO_PAYMENT_ACTIONS,
  wait = null,
}: RunPausedProps) {
  const [isConfirmed, setIsConfirmed] = useState(false);
  const mustConfirm = mayRunInOlderTab && !isConfirmed;
  const anyway = mustConfirm ? "" : mayRunInOlderTab ? " anyway" : "";
  const confirmFirst = (action: () => void) => () => {
    if (mustConfirm) setIsConfirmed(true);
    else action();
  };
  const failed = state.plan.find(({ status }) => status === "failed");
  const isUncertain = UNSURE_SENDS.has(failed?.error?.code ?? "");
  // When it couldn't be sent again, asking once more helps nobody: first something has to change.
  const isPartUnknown = failed?.error?.isPartUnknown === true;
  const canSendAgain = isUncertain && !failed?.error?.isRepeated && !isPartUnknown;
  const mayBeSent = failed !== undefined && runOutcome(state).steps.get(failed.id)?.mayBeSent === true;
  const request = safeRequestOf(state);
  // Stopped because of something else that was sent: that has its own answer, also for a request in a Safe.
  const isEarlierOpen = EARLIER_QUESTIONS.has(failed?.error?.code ?? "");
  // The same payment went through. Retry isn't offered for that: it would only ask again.
  const paidBefore = failed?.error?.paidBefore;
  const canForget = isEarlierOpen && failed?.error?.areUntraceable === true;
  if (wait && request && !isEarlierOpen && !paidBefore) {
    const { error } = failed ?? {};
    const said = lastTryText(wait, error?.code);
    const own = error && said === "own-text" ? errorHere(error, true, false, homeOf(state).history) : null;
    return (
      <RunLayout
        aside={
          <>
            <RunSummary state={state} tense="will" heading={<WaitPhase wait={wait} />} />
            <InfoCard>{waitInfo(state, wait)}</InfoCard>
          </>
        }
      >
        <RunSignatures
          state={state}
          request={request}
          wait={wait}
          lastTry={
            own ? (
              <>
                {own.title}. {own.message}
              </>
            ) : (
              said
            )
          }
          missingSigners={missingSigners}
          canSkip={canSkip}
          startError={startError}
          isStarting={isStarting}
          isConnecting={isConnecting}
          otherRun={otherRun}
          onContinue={failed ? onRetry : onResume}
          onAskAgain={() => onAskAgain(request.record.safeTxHash)}
          onSkip={onSkip}
          payment={payment}
        />
        <RunAmounts state={state} tense="will" />
        <RunSteps state={state} isStopped wait={wait} />
      </RunLayout>
    );
  }

  const place = placeText(state);
  const safeStep = failed?.execution?.via === "safe" ? failed.execution : null;
  // With one signature nothing is shared: the owner's own wallet sends it, so that is the place to look.
  const isShared = safeStep !== null && safeStep.threshold > 1;
  const queueUrl = failed && safeStep ? safeAppQueueUrl(failed.chainId, safeStep.safeAddress) : undefined;
  const isBlocked = failed?.error?.code === ERROR_CODES.SAFE_QUEUE_BLOCKED;
  // What this run would be a second one of.
  const waiting = isEarlierOpen ? failed?.error?.inSafe : undefined;
  const waitingUrl = waiting && safeAppQueueUrl(waiting.chainId, waiting.address);
  const missing = isConnecting ? [] : missingSigners;
  // The others can still execute a request that is in the Safe, so leaving it out could pay twice.
  const isInQueue = request !== null && request.record.status !== "superseded";
  const isSkipShown = failed !== undefined && (canSkip || isConnecting) && !isInQueue;
  const stepRecord = safeStep && state.metadata?.safe?.proposals?.[safeStep.batchId];
  const mayStillLand = failed && stepRecord ? mayOutliveNumber(failed, stepRecord, state) : false;
  const isDisabled = isConnecting || otherRun !== null;
  // The payment itself never goes on by Retry alone: it is short, it may be out, or Retry only looks for it.
  // "Check again" isn't for a request to other owners: with a saved one Retry looks it up, without one it can't.
  const paymentPause = paymentPauseOf(state, failed);
  const pause = isShared && paymentPause === "maybe-out" ? null : paymentPause;
  const isLooking = pause === "maybe-out" || LOOKS_AGAIN.has(failed?.error?.code ?? "");
  const isPaymentAnswer = pause === "short" || pause === "unsure" || paidBefore !== undefined;
  // A payment that stopped on its own after a try that may have gone out: its money may be with the recipient.
  const pay = paymentStep(state);
  // A saved request has one number in the Safe, so it can't be paid twice.
  const hasRequest = isShared && state.metadata?.safe?.proposals?.[safeStep.batchId] !== undefined;
  const isEarlierPaymentOut =
    !pause &&
    failed !== undefined &&
    failed.id === pay?.id &&
    paymentMayBeOut(state) &&
    (!hasRequest || (state.payment?.earlierTries?.length ?? 0) > 0);
  // A newer question (another try, or one from another tab) gets fresh answers.
  const unsureKey = `${state.payment?.earlierTries?.length ?? 0}:${pay?.attempt?.nonce ?? ""}:${pay?.attempt?.startedAt ?? ""}`;
  const error = paidBefore
    ? { title: failed?.error?.title ?? "", message: "Nothing new was sent." }
    : pause
      ? paymentPauseText(state, pause)
      : failed
        ? failed.error && errorHere(failed.error, mayBeSent, isShared, homeOf(state).history)
        : INTERRUPTED;
  const choices = {
    state,
    actions: payment,
    isDisabled,
    isStarting,
    otherRun,
    missingSigners: missing,
    startError,
  };

  return (
    <div className="space-y-6">
      <ExecutionStatusAlert
        status="paused"
        error={error}
        className="rounded-xl border-yellow-600 bg-yellow-50 px-5 py-4 text-violet-500 dark:border-yellow-700 dark:bg-yellow-500/10 dark:text-foreground max-md:px-4 [&_[data-slot=alert-description]]:text-inherit [&_[data-slot=alert-title]]:line-clamp-none [&_[data-slot=alert-title]]:text-base [&_[data-slot=alert-title]]:font-semibold [&>svg]:translate-y-1 [&>svg]:text-yellow-900 dark:[&>svg]:text-yellow-500"
      >
        {mayRunInOlderTab && (
          <p className="font-medium">
            This may still be running in another tab with an older version of Octocash. Close other Octocash tabs, then
            resume.
          </p>
        )}
        {paidBefore && <PaidBeforeList state={state} paidBefore={paidBefore} />}
        {place && !pause && !paidBefore && !isEarlierPaymentOut && <p>{place}</p>}
        {failed?.exactAmount !== undefined && isReplacedInSafe(state, failed) && <p>{CHECK_PAID_ELSEWHERE}</p>}
        {isEarlierPaymentOut && (
          <p>
            An earlier try of this payment may have gone out, so check{" "}
            {isShared ? "the queue and history of this Safe" : "your wallet's activity"} first.
          </p>
        )}
        {mayBeSent && !pause && isShared && !isEarlierPaymentOut && !isEarlierOpen && (
          <p>Look in this Safe's queue first: the request may be waiting there.</p>
        )}
        {waitingUrl && (
          <p>
            <SafeLink url={waitingUrl}>View the waiting request in Safe</SafeLink>
          </p>
        )}
        {!waitingUrl && ((mayBeSent && isShared) || isBlocked) && pause !== "short" && queueUrl && (
          <p>
            <SafeLink url={queueUrl}>View it in Safe</SafeLink>
          </p>
        )}
        {mayBeSent && !pause && !isShared && !SAYS_MAYBE_SENT.has(failed.error?.code ?? "") && (
          <p>We can't tell if {UNSURE_ABOUT[unsureAbout(failed)]} was sent, so check your wallet's activity first.</p>
        )}
        {paidBefore && <PaidBeforeChoices {...choices} onPayAgain={confirmFirst(onGoOnAnyway)} />}
        {pause === "short" && <ShortChoices {...choices} />}
        {pause === "unsure" && <UnsureChoices key={unsureKey} {...choices} onCheckAgain={onRetry} />}
        {isPaymentAnswer ? null : isUncertain && missing.length === 0 ? (
          <p>
            {isPartUnknown
              ? "Part of this step went through, but we can't tell which part is left, so it can't be sent again. Skip it, and start a new run for what is left in your wallet. "
              : !canSendAgain
                ? "We couldn't send it again, so nothing new was sent. Check again keeps looking. "
                : isShared
                  ? "Check again looks for the request. Send again anyway makes a new one, next to one that may be there already, and then the owners can execute both. "
                  : "Check again looks if it went through, and never sends a second one next to it. If you choose Send again anyway, both can go through. "}
            {isShared
              ? "Skip and continue leaves this step out, and every step that needs it, but the owners can still execute a request that is there."
              : "Skip and continue leaves out this step and every step that needs it."}
            {!isShared && mayStillLand && " What was sent may still go through, also after you skip this step."}
          </p>
        ) : (
          isSkipShown && (
            <p>
              Skip and continue leaves this step out, and every step that needs it.
              {mayStillLand && " What was sent may still go through, also after you skip this step."}
            </p>
          )
        )}
        {!isPaymentAnswer && (
          <div className="mt-2 w-full space-y-3">
            <Obstacles
              history={homeOf(state).history}
              otherRun={otherRun}
              missingSigners={missing}
              neededTo={isSkipShown ? "retry this step" : "continue"}
              startError={startError}
            />
            {(missing.length === 0 || isSkipShown) && (
              <div className="flex flex-wrap gap-3 max-sm:flex-col max-sm:pr-[3px]">
                {missing.length === 0 && (
                  <Button
                    onClick={confirmFirst(failed ? onRetry : onResume)}
                    isLoading={isStarting}
                    disabled={isDisabled}
                    className="h-11 px-6 max-sm:h-12"
                  >
                    {isStarting
                      ? "Starting…"
                      : isEarlierOpen || isEarlierPaymentOut || isLooking
                        ? `Check again${anyway}`
                        : `${failed ? "Retry" : "Resume"}${anyway}`}
                  </Button>
                )}
                {canSendAgain && missing.length === 0 && (
                  <Button
                    variant="outline"
                    onClick={confirmFirst(onGoOnAnyway)}
                    disabled={isDisabled || isStarting}
                    className="h-11 px-6 max-sm:h-12"
                  >
                    {mustConfirm ? "Send again" : "Send again anyway"}
                  </Button>
                )}
                {isEarlierOpen && missing.length === 0 && (
                  <Button
                    variant="outline"
                    onClick={confirmFirst(onGoOnAnyway)}
                    disabled={isDisabled || isStarting}
                    className="h-11 px-6 max-sm:h-12"
                  >
                    {mustConfirm ? "Continue" : "Continue anyway"}
                  </Button>
                )}
                {canForget && missing.length === 0 && (
                  <Button
                    variant="outline"
                    onClick={confirmFirst(onForgetEarlier)}
                    disabled={isDisabled || isStarting}
                    className="h-11 px-6 max-sm:h-auto max-sm:min-h-12 max-sm:whitespace-normal"
                  >
                    It isn't in my wallet, don't ask again
                  </Button>
                )}
                {isSkipShown && (
                  <Button
                    variant="outline"
                    onClick={confirmFirst(onSkip)}
                    disabled={isDisabled || isStarting}
                    className="h-11 px-6 max-sm:h-12"
                  >
                    {`Skip and continue${anyway}`}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </ExecutionStatusAlert>
      <RunLayout
        aside={
          <>
            <RunSummary state={state} tense="will" />
            <InfoCard>
              {state.payment
                ? "You can also finish this payment later from History."
                : "You can also finish this later from History."}
            </InfoCard>
          </>
        }
      >
        <RunAmounts state={state} tense="will" />
        <RunSteps state={state} isStopped />
      </RunLayout>
    </div>
  );
}
