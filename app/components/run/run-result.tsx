import { CircleCheck, Info, Loader2, ShieldCheck, TriangleAlert } from "lucide-react";
import { Link } from "react-router";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { lookTitle } from "~/lib/look-words";
import { type Leftover, runOutcome, undoneOf } from "~/lib/run-outcome";
import { runScope } from "~/lib/run-scope";
import { tokenText } from "~/lib/run-totals";
import { consolidateTokenAmounts, getChainName } from "~/lib/tokens";
import type { ConsolidationState } from "~/lib/types";
import { formatAddress } from "~/lib/utils";
import { homeOf, RunLayout } from "./run-layout";
import { CopyTransactionLink, paidBeforeText, paymentLink, paymentResultTitle } from "./run-payment";
import { RunSteps } from "./run-steps";
import { RunSummary } from "./run-summary";

/** The screening takes about an hour, so after this the notice isn't true anymore. */
const SCREENING_MS = 2 * 60 * 60_000;

export function resultTitle(state: ConsolidationState): string {
  if (state.payment) return paymentResultTitle(state);
  if (undoneOf(runOutcome(state))) return "Not everything went through";
  return state.status === "completed" ? "Consolidation complete" : "Partly complete";
}

/** Whether the run did all it was for, and nothing of it was undone since. */
export function hasAllArrived(state: ConsolidationState): boolean {
  const outcome = runOutcome(state);
  if (undoneOf(outcome)) return false;
  if (state.payment) return outcome.payment?.fate === "done" && !state.payment.paidBefore;
  return state.status === "completed" && outcome.leftovers.length === 0;
}

/** Whether the chain is still being asked about a step. */
const isLooking = (state: ConsolidationState): boolean =>
  [...runOutcome(state).steps.values()].some(({ look }) => look === "checking");

/** The text under the title: about what is left over, not only about what was skipped. */
function outcomeText(state: ConsolidationState, leftovers: Leftover[]): string {
  const outcome = runOutcome(state);
  const undone = undoneOf(outcome)?.undone;
  if (undone) return undone === "open" ? "It may still go through" : "Another transaction took its place";
  if (state.payment) {
    const fate = outcome.payment?.fate;
    if (state.payment.paidBefore && fate !== "unsure") return "This run didn't pay them";
    return fate === "done"
      ? "Payment complete"
      : fate === "unsure"
        ? lookTitle(outcome.payment && outcome.steps.get(outcome.payment.step.id)?.look, "it")
        : state.payment.placeUnknown
          ? "This request sent nothing"
          : "Nothing was sent";
  }
  const looks = leftovers.flatMap((one) => (one.kind === "unsure" ? [one.look ?? "checking"] : []));
  if (looks.includes("checking")) return "Checking if everything arrived";
  if (looks.length > 0) return "Not everything has been sent yet";
  if (state.status !== "completed") return "Some steps were skipped";
  return leftovers.length > 0 ? "Some tokens were left out" : "Everything arrived";
}

const NOTICES = {
  stopped: "This didn't arrive",
  arriving: "Sent over the bridge",
  waiting: "Not sent yet",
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
        text: `${amount} left ${from} but wasn't claimed on ${chain}. To claim it, open support at the bottom of the screen and choose "Claim a stuck cross-chain transfer".`,
      };
    }
    case "arriving":
      return {
        about: "arriving",
        text: `${amount} left ${getChainName(leftover.fromChainId)} and arrives by itself on ${chain}.`,
      };
    case "unsure": {
      const { fromChainId, look = "checking" } = leftover;
      // Only for a moment, and the title says so.
      if (look === "checking") return null;
      const about = "waiting";
      if (look === "part") {
        const text = `Some of what gives ${amount} on ${chain} went through. The rest can still go through, so don't send it again yet.`;
        return { about, text };
      }
      if (fromChainId !== undefined) {
        const left = `${amount} left ${getChainName(fromChainId)}`;
        return { about, text: `${left}. It hasn't been claimed on ${chain} yet, but that can still go through.` };
      }
      return {
        about,
        text: `${amount} is on ${chain} in ${wallet}. It can still go through, so don't send it again yet.`,
      };
    }
  }
}

/** What became of a payment that didn't go out, or may have: where the money is, or where to look. */
function paymentNotice(state: ConsolidationState, leftovers: Leftover[]): { title: string; text: string } | null {
  const { payment } = state;
  const fate = runOutcome(state).payment?.fate;
  if (!payment || fate === "done" || fate === "open") return null;
  const to = formatAddress(payment.recipient);
  const undone = undoneOf(runOutcome(state))?.undone;
  const inSafe = runScope(state).kind === "safe";
  const holder = inSafe ? "this Safe" : "your wallet";
  if (payment.paidBefore) {
    const arrived = payment.paidBefore.map((one) => paidBeforeText(state, one)).join(" ");
    const more = fate === "unsure" ? " A try of this run may still go through too." : " This run didn't pay them.";
    return { title: "Paid before", text: `${arrived}${more}` };
  }
  if (undone) {
    const look = `check ${inSafe ? "the history of this Safe" : "your wallet's activity"} before you pay again.`;
    return undone === "open"
      ? {
          title: "The network undid this payment",
          text: `It had gone out to ${to}, but its block was undone. It may still go through, so ${look}`,
        }
      : {
          title: "The network undid this payment",
          text: `It had gone out to ${to}, but its block was undone, and another transaction took its place. If that one didn't pay ${to}, nothing was sent.`,
        };
  }
  if (fate === "unsure") {
    const pay = runOutcome(state).payment?.step.id ?? "";
    const look = runOutcome(state).steps.get(pay)?.look ?? "checking";
    if (look === "checking") return null;
    return { title: lookTitle(look, "this payment"), text: `It can still go out to ${to}, so don't pay again yet.` };
  }
  if (payment.placeUnknown) {
    // Proven is only that: the transaction that replaced it may have paid.
    return {
      title: "This request sent nothing",
      text: `We can't tell where the money is now. Another transaction may have used it, so check the history of ${holder} before you pay ${to} again.`,
    };
  }
  const known = leftovers.filter(
    ({ kind, isAmountUnknown }) => (kind === "kept" || kind === "halfway") && !isAmountUnknown,
  );
  const places = consolidateTokenAmounts(known.map(({ token }) => token)).map(
    (token) => `${tokenText(token, 2)} on ${getChainName(token.chainId)} in ${formatAddress(token.walletAddress)}`,
  );
  const where = places.length > 0 ? ` The money is in ${holder}: ${new Intl.ListFormat("en").format(places)}.` : "";
  // The wallet spent some of what was gathered elsewhere: only where the rest is can be said.
  const unknown = leftovers.find(
    ({ kind, isAmountUnknown }) => (kind === "kept" || kind === "halfway") && isAmountUnknown,
  );
  const rest = unknown
    ? ` What is left of it is in ${holder} on ${getChainName(unknown.token.chainId)} in ${formatAddress(unknown.token.walletAddress)}.`
    : "";
  return { title: "Not sent", text: `Nothing was sent to ${to}.${where}${rest}` };
}

export function RunResult({ state }: { state: ConsolidationState }) {
  const { leftovers } = runOutcome(state);
  const home = homeOf(state);
  const isPayment = state.payment !== undefined;
  const isWhole = hasAllArrived(state);
  // A payment's own notice says where what was gathered for it is.
  const notices = leftovers
    .filter(({ kind }) => !isPayment || (kind !== "kept" && kind !== "halfway" && kind !== "unsure"))
    .map((leftover) => noticeOf(leftover))
    .filter((notice) => notice !== null);
  const payment = paymentNotice(state, leftovers);
  const undone = payment ? undefined : undoneOf(runOutcome(state));
  const link = paymentLink(state);
  const isScreening =
    state.plan.some((step) => step.type === "shield" && step.status === "success") &&
    Date.now() - state.updatedAt < SCREENING_MS;

  return (
    <RunLayout
      steps={<RunSteps state={state} />}
      aside={
        <RunSummary
          state={state}
          tense="did"
          heading={
            <p className="mb-3 flex items-center gap-2.5 font-semibold">
              {isLooking(state) ? (
                <Loader2 aria-hidden className="size-5 shrink-0 animate-spin text-pink-700 dark:text-pink-400" />
              ) : isWhole ? (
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
              <Link to={home.to}>{home.back}</Link>
            </Button>
            {link && <CopyTransactionLink url={link} />}
            <Button asChild variant="outline" className="h-12 w-full md:h-[42px]">
              <Link to={home.history}>View in History</Link>
            </Button>
          </div>
        </RunSummary>
      }
    >
      {payment && (
        <Alert>
          <TriangleAlert />
          <AlertTitle className="line-clamp-none">{payment.title}</AlertTitle>
          <AlertDescription>
            <p>{payment.text}</p>
          </AlertDescription>
        </Alert>
      )}
      {undone && (
        <Alert>
          <TriangleAlert />
          <AlertTitle className="line-clamp-none">The network undid a finished step</AlertTitle>
          <AlertDescription>
            <p>
              {undone.undone === "open"
                ? "It may still go through, so check your wallet's activity before you send this again."
                : "Another transaction took its place, so that step moved nothing."}
            </p>
          </AlertDescription>
        </Alert>
      )}
      {(["stopped", "waiting", "arriving"] as const).map((about) => {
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
    </RunLayout>
  );
}
