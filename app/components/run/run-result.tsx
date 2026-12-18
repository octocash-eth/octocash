import { CircleCheck, Info, ShieldCheck, TriangleAlert } from "lucide-react";
import { Link } from "react-router";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { type Leftover, runOutcome } from "~/lib/run-outcome";
import { tokenText } from "~/lib/run-totals";
import { getChainName } from "~/lib/tokens";
import type { ConsolidationState } from "~/lib/types";
import { formatAddress } from "~/lib/utils";
import { RunAmounts } from "./run-amounts";
import { RunLayout } from "./run-layout";
import { RunSteps } from "./run-steps";
import { RunSummary } from "./run-summary";

/** The screening takes about an hour, so after this the notice isn't true anymore. */
const SCREENING_MS = 2 * 60 * 60_000;

export function resultTitle(state: ConsolidationState): string {
  return state.status === "completed" ? "Consolidation complete" : "Partly complete";
}

/** The text under the title: about what is left over, not only about what was skipped. */
function outcomeText(state: ConsolidationState, leftovers: Leftover[]): string {
  if (leftovers.some(({ kind }) => kind === "unsure")) return "We can't tell if everything arrived";
  if (state.status !== "completed") return "Some steps were skipped";
  return leftovers.length > 0 ? "Some tokens were left out" : "Everything arrived";
}

const NOTICES = {
  stopped: "This didn't arrive",
  arriving: "Sent over the bridge",
  unsure: "We can't tell if this was sent",
};

/** What to say about money that didn't arrive, when the list of what was used doesn't say it already. */
function noticeOf(leftover: Leftover): { about: keyof typeof NOTICES; text: string } | null {
  const { token, isAmountUnknown } = leftover;
  const amount = isAmountUnknown ? `Some ${token.symbol}` : tokenText(token);
  const chain = getChainName(token.chainId);
  const wallet = formatAddress(token.walletAddress);
  switch (leftover.kind) {
    case "kept":
      return null;
    case "halfway":
      return { about: "stopped", text: `${amount} is on ${chain} in ${wallet}.` };
    case "short":
      return {
        about: "stopped",
        text: `${amount} was needed on ${chain}, but ${wallet} held less, so that step was skipped.`,
      };
    case "in-bridge": {
      const from = getChainName(leftover.fromChainId);
      return {
        about: "stopped",
        text: `${amount} left ${from} but wasn't claimed on ${chain}. To claim it, open support at the bottom right and choose "Claim a stuck cross-chain transfer".`,
      };
    }
    case "arriving":
      return {
        about: "arriving",
        text: `${amount} left ${getChainName(leftover.fromChainId)} and arrives by itself on ${chain}.`,
      };
    case "unsure": {
      if (leftover.fromChainId !== undefined) {
        const from = getChainName(leftover.fromChainId);
        return { about: "unsure", text: `${amount} left ${from}, but we can't tell if it was claimed on ${chain}.` };
      }
      return {
        about: "unsure",
        text: `${amount} on ${chain} in ${wallet} may have been sent. Check that wallet's activity.`,
      };
    }
  }
}

export function RunResult({ state }: { state: ConsolidationState }) {
  const { leftovers } = runOutcome(state);
  const hasAllArrived = state.status === "completed" && leftovers.length === 0;
  const notices = leftovers.map(noticeOf).filter((notice) => notice !== null);
  const isScreening =
    state.plan.some((step) => step.type === "shield" && step.status === "success") &&
    Date.now() - state.updatedAt < SCREENING_MS;

  return (
    <RunLayout
      aside={
        <RunSummary
          state={state}
          tense="did"
          heading={
            <p className="mb-3 flex items-center gap-2.5 font-semibold">
              {hasAllArrived ? (
                <CircleCheck aria-hidden className="size-5 shrink-0 text-green-700 dark:text-green-500" />
              ) : (
                <TriangleAlert aria-hidden className="size-5 shrink-0 text-yellow-900 dark:text-yellow-500" />
              )}
              {outcomeText(state, leftovers)}
            </p>
          }
        >
          <div className="mt-4 space-y-2.5">
            <Button asChild className="h-12 w-[calc(100%-3px)] text-base font-semibold md:h-[46px]">
              <Link to="/dashboard">Back to dashboard</Link>
            </Button>
            <Button asChild variant="outline" className="h-12 w-full md:h-[42px]">
              <Link to="/history">View in History</Link>
            </Button>
          </div>
        </RunSummary>
      }
    >
      {(["stopped", "unsure", "arriving"] as const).map((about) => {
        const texts = notices.filter((notice) => notice.about === about).map(({ text }) => text);
        return (
          texts.length > 0 && (
            <Alert key={about}>
              {about === "arriving" ? <Info /> : <TriangleAlert />}
              <AlertTitle>{NOTICES[about]}</AlertTitle>
              <AlertDescription>
                {texts.map((text) => (
                  <p key={text}>{text}</p>
                ))}
              </AlertDescription>
            </Alert>
          )
        );
      })}
      {isScreening && (
        <Alert>
          <ShieldCheck />
          <AlertTitle className="line-clamp-none">Privacy screening in progress</AlertTitle>
          <AlertDescription>
            <p>
              Shielded funds go through Railgun's Private Proof of Innocence screening, which takes about 1 hour. Until
              it completes, they may show as pending in your Railgun wallet and can't be spent privately.
            </p>
          </AlertDescription>
        </Alert>
      )}
      <RunAmounts state={state} tense="did" />
      <RunSteps state={state} />
    </RunLayout>
  );
}
