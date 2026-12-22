import { type Address, zeroAddress } from "viem";
import { checkedRecord, warnLeftOut } from "./history-record";
import { lookStatus, lookTitle } from "./look-words";
import { gatheredAmount, paymentNeed, paymentStep } from "./payment";
import { missingText, paymentMayBeOut } from "./payment-topup";
import { hasToClaim, type Received, type RunOutcome, runOutcome, type StepOutcome, undoneOf } from "./run-outcome";
import { holderWord } from "./run-scope";
import { currentPhase, type RunTotals, runTotals, tokenText } from "./run-totals";
import { type SafeWait, safeRequestOf, waitTitle } from "./safe-wait";
import { chainNameOf } from "./step-progress";
import { consolidateTokenAmounts } from "./tokens";
import {
  type ConsolidationState,
  ERROR_CODES,
  type TokenAmount,
  type TransactionError,
  type TransactionStep,
} from "./types";

export type HistoryStatus =
  | "running"
  | "ready-to-continue"
  | "waiting-signatures"
  | "paused"
  | "partial"
  | "not-sent"
  | "unsure"
  | "completed";

export const STATUS_LABELS: Record<HistoryStatus, string> = {
  running: "In progress",
  "ready-to-continue": "Ready to continue",
  "waiting-signatures": "Waiting for signatures",
  paused: "Paused",
  partial: "Partial",
  "not-sent": "Not sent",
  unsure: "Not confirmed",
  completed: "Completed",
};

/** A saved run, ready to show, search and group. */
export interface HistoryEntry {
  id: string;
  kind: "consolidation" | "payment";
  status: HistoryStatus;
  /** Only a run that stopped: it waits for the person, or for the other owners of a Safe. */
  isUnfinished: boolean;
  /** One that stopped with money to claim from a bridge. The others can wait. */
  needsAttention: boolean;
  /** Where its request stands in a Safe, when it stopped at one. */
  wait: SafeWait | null;
  /** One sentence about what stopped or what is going on. Null when completed. */
  statusLine: string | null;
  /** What the person put in, each token of each wallet once. */
  sources: TokenAmount[];
  /**
   * What the destination gets. For a payment that isn't finished: the exact amount the recipient will get. The
   * amount is only exact when `resultCertainty` says so.
   */
  result: TokenAmount;
  /** The run is over or the payment is done, so `result` isn't a plan anymore. */
  resultIsActual: boolean;
  resultCertainty: Received["certainty"];
  /** Without values when no price was saved that gives one. */
  totals: RunTotals;
  hasValues: boolean;
  /** Whose the destination is. Only "external" when the record says so. */
  owner: "own" | "external" | "unknown";
  /** The address that gets the money; a 0zk address for Railgun. */
  recipient: string;
  /** Chains and wallets of the sources. The destination is in `result` and `recipient`. */
  chainIds: number[];
  wallets: Address[];
  finishedAt: number;
  /**
   * Where to look: the payment's transaction, or the last step of a consolidation that was done. Having a hash doesn't
   * mean it was paid: a payment that isn't certain gives the hash it may have gone out with.
   */
  transactionHash?: string;
  state: ConsolidationState;
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const errorOf = (state: ConsolidationState, step: TransactionStep): TransactionError | undefined =>
  state.results[step.id]?.error ?? step.error;

/** The symbols a step takes in, each once. A step saved without inputs (the first version) names what it makes. */
function symbolsOf(step: TransactionStep): string {
  const tokens = step.inputTokens.length > 0 ? step.inputTokens : [step.outputToken];
  return [...new Set(tokens.map(({ symbol }) => symbol))].join(" + ");
}

/** The chains a gas top-up fills, not the one it is paid from. */
const topUpChains = (step: TransactionStep) =>
  [
    ...new Set((step.gasTopUpDestinations ?? [{ chainId: step.chainId }]).map(({ chainId }) => chainNameOf(chainId))),
  ].join(", ");

/** "Swap of WETH on Base": what a step does, as the start of a sentence. */
function stepName(step: TransactionStep): string {
  const chain = chainNameOf(step.chainId);
  const tokens = symbolsOf(step);
  switch (step.type) {
    case "swap":
    case "route":
      return `Swap of ${tokens} on ${chain}`;
    case "bridge":
    case "gnosis-bridge":
      return `Bridge of ${tokens} from ${chain}`;
    case "claim":
    case "gnosis-claim":
      return `Claim of ${tokens} on ${chain}`;
    case "transfer":
      return step.exactAmount !== undefined ? `Payment on ${chain}` : `Transfer of ${tokens} on ${chain}`;
    case "shield":
      return `Shielding of ${tokens} on ${chain}`;
    case "gas-topup":
      return `Gas top-up to ${topUpChains(step)}`;
    case "gas-topup-wait":
      return `Waiting for gas on ${topUpChains(step)}`;
    case "attestation":
      return `Waiting for the bridge attestation on ${chain}`;
    case "gnosis-wait":
      return `Waiting for the Omnibridge on ${chain}`;
    default:
      return `A step on ${chain}`;
  }
}

function statusOf(
  state: ConsolidationState,
  isRunning: boolean,
  fate: string | undefined,
  undone: StepOutcome["undone"],
): HistoryStatus {
  if (state.status === "executing" && isRunning) return "running";
  // Whatever was skipped on the way: they got the exact amount, and nobody may pay it again.
  if (fate === "done") return "completed";
  if (state.status !== "completed" && state.status !== "partial") return "paused";
  if (fate === undefined && undone) return undone === "open" ? "unsure" : "partial";
  // A payment that ended says what became of it.
  if (fate === undefined) return state.status;
  return fate === "unsure" ? "unsure" : "not-sent";
}

/** The status of a paused run whose request is in a Safe. */
function waitStatus(wait: SafeWait): HistoryStatus {
  switch (wait.kind) {
    case "ready":
      return wait.isRefused ? "paused" : "ready-to-continue";
    case "executed":
      return "ready-to-continue";
    case "checking":
    case "waiting":
    case "not-owner":
    case "unreachable":
      return "waiting-signatures";
    default:
      return "paused";
  }
}

/** Why a payment fell short: what the run gathered was enough, but the wallet holds less now, or too little arrived. */
function shortReason(state: ConsolidationState, pay: TransactionStep): string {
  return gatheredAmount(pay, state.results, state.plan) >= paymentNeed(pay)
    ? `the ${holderWord(state, pay.inputTokens[0].walletAddress)} now holds less than it needs`
    : "less arrived than it needs";
}

/** A payment that waits for more money: how much, and where what it has is. */
function shortLine(state: ConsolidationState, pay: TransactionStep): string {
  const missing = errorOf(state, pay)?.missing;
  const gathered = gatheredAmount(pay, state.results, state.plan);
  const hasArrived = gathered >= paymentNeed(pay);
  const why = missing
    ? `You need ${missingText(state, missing)} more${hasArrived ? `, because ${shortReason(state, pay)}` : ""}.`
    : `The payment is paused because ${shortReason(state, pay)}.`;
  // The wallet spent some of it elsewhere, so nobody knows how much is left there.
  const isPlaceKnown = !hasArrived && gathered > 0n;
  // A swap into a native coin is counted at its least, so that amount isn't certain.
  const { outputToken } = pay;
  const money =
    outputToken.token === zeroAddress ? "the money" : `your ${tokenText({ ...outputToken, amount: gathered })}`;
  const place = `${money} is in your ${holderWord(state, pay.inputTokens[0].walletAddress)} on ${chainNameOf(pay.chainId)}.`;
  if (paymentMayBeOut(state)) {
    const unsure = `${why} We can't tell if an earlier try was sent.`;
    return isPlaceKnown ? `${unsure} ${place[0].toUpperCase()}${place.slice(1)}` : unsure;
  }
  return isPlaceKnown ? `${why} Nothing has been sent, and ${place}` : `${why} Nothing has been sent.`;
}

/** The tokens that never left their wallet. Null when it is about something else as well, or not certain. */
function notMovedLine(
  state: ConsolidationState,
  leftovers: RunOutcome["leftovers"],
  failed: TransactionError | undefined,
): string | null {
  if (leftovers.length === 0 || !leftovers.every(({ kind, isAmountUnknown }) => kind === "kept" && !isAmountUnknown))
    return null;
  const tokens = consolidateTokenAmounts(leftovers.map(({ token }) => token));
  const names = new Intl.ListFormat("en").format(tokens.map((token) => tokenText(token)));
  // "Stayed", not "is still": the person can have moved it since.
  if (tokens.length === 1) {
    const why = failed ? `: ${failed.title}` : "";
    return `${names} wasn't moved${why}. It stayed in your ${holderWord(state, tokens[0].walletAddress)} on ${chainNameOf(tokens[0].chainId)}.`;
  }
  const wallets = unique(tokens.map(({ walletAddress }) => walletAddress));
  const holder = wallets.every((wallet) => holderWord(state, wallet) === "Safe") ? "Safe" : "wallet";
  return `${names} weren't moved. They stayed in your ${holder}${wallets.length === 1 ? "" : "s"}.`;
}

function statusLineOf(
  state: ConsolidationState,
  status: HistoryStatus,
  outcome: RunOutcome,
  pay: TransactionStep | undefined,
  wait: SafeWait | null,
): string | null {
  const request = wait && safeRequestOf(state);
  if (request) {
    const title = waitTitle(wait);
    return `${stepName(request.step)}: ${title[0].toLowerCase()}${title.slice(1)}.`;
  }
  const undone = undoneOf(outcome);
  if (undone && status !== "running") {
    const end = undone.undone === "open" ? "It may still go through" : "Another transaction took its place";
    return `${stepName(undone.step)}: the network undid it. ${end}.`;
  }
  const { leftovers } = outcome;
  const stopped = state.plan.find((step) => step.status === "failed");
  switch (status) {
    case "completed":
      return null;
    case "unsure":
      return `${lookTitle(pay && outcome.steps.get(pay.id)?.look, "this payment")}.`;
    case "running":
      return `${currentPhase(state)}.`;
    case "not-sent": {
      if (state.payment?.paidBefore) return "This run didn't pay them: the same payment had already arrived.";
      if (state.payment?.placeUnknown) return "This request sent nothing.";
      const error = pay && errorOf(state, pay);
      if (!error) return "The payment wasn't sent.";
      if (error.code === ERROR_CODES.PAYMENT_SHORTFALL) return `The payment wasn't sent: ${shortReason(state, pay)}.`;
      return `The payment wasn't sent: ${error.title}.`;
    }
    case "partial": {
      const fateOf = (step: TransactionStep) => outcome.steps.get(step.id);
      const unsure = state.plan.find((step) => fateOf(step)?.fate === "unsure");
      if (unsure) return `${stepName(unsure)}: ${lookStatus(fateOf(unsure)?.look)}.`;
      const left = state.plan.filter((step) => {
        return (step.status === "skipped" || step.status === "failed") && fateOf(step)?.fate !== "done";
      });
      const failed = left.find((step) => errorOf(state, step) && state.answers?.[step.id] === undefined);
      const notMoved = notMovedLine(state, leftovers, failed && errorOf(state, failed));
      if (notMoved) return notMoved;
      if (failed) return `${stepName(failed)}: ${errorOf(state, failed)?.title}.`;
      return left.length === 1 ? "1 step was skipped." : `${left.length} steps were skipped.`;
    }
    case "ready-to-continue":
    case "waiting-signatures":
    case "paused": {
      const error = stopped && errorOf(state, stopped);
      if (stopped && error) {
        if (error.code === ERROR_CODES.PAYMENT_SHORTFALL && stopped === pay) return shortLine(state, stopped);
        return `${stepName(stopped)}: ${error.title}.`;
      }
      if (stopped) return `${stepName(stopped)} didn't finish.`;
      if (!hasTried(state)) return "It hasn't started yet.";
      return "It stopped before it finished, for example when the tab was closed.";
    }
  }
}

/** Whether anything was tried: a retry, a skip or a top-up also leave a run ready, in the middle. */
function hasTried(state: ConsolidationState): boolean {
  return (
    state.status === "executing" ||
    Object.keys(state.results).length > 0 ||
    (state.payment?.earlierTries?.length ?? 0) > 0 ||
    state.plan.some(
      (step) =>
        step.status !== "pending" ||
        step.attempt !== undefined ||
        step.earlierTries !== undefined ||
        step.transactionHash !== undefined ||
        step.retryHints !== undefined,
    )
  );
}

function ownerOf(state: ConsolidationState, recipient: string, connected: readonly Address[]): HistoryEntry["owner"] {
  // A payment's `destinationIsOwn` is about its holding wallet; whoever is paid has their own mark.
  const mark = state.payment ? state.payment.recipientIsOwn : state.destinationIsOwn;
  if (mark !== undefined) return mark ? "own" : "external";
  // Without a mark we only know it from the wallets connected now. Nobody can tell whose a 0zk address is.
  return !state.destinationToken.railgunAddress && connected.some((wallet) => sameAddress(wallet, recipient))
    ? "own"
    : "unknown";
}

function unique<T extends string | number>(values: T[]): T[] {
  return values.filter(
    (value, index) =>
      values.findIndex((other) => String(other).toLowerCase() === String(value).toLowerCase()) === index,
  );
}

/**
 * One saved run as one entry. Null for a record that can't be read; a record that is only old gives an entry, without
 * the values it never saved. `waits` says where runs stand in their Safe; without it nobody has looked yet.
 */
export function toHistoryEntry(
  saved: ConsolidationState,
  ctx: {
    connected: readonly Address[];
    isRunning: (id: string) => boolean;
    waits?: ReadonlyMap<string, SafeWait>;
  },
): HistoryEntry | null {
  let state: ConsolidationState;
  try {
    state = checkedRecord(saved);
  } catch (error) {
    warnLeftOut(saved?.id, error);
    return null;
  }
  // Outside the try: a failure of the caller's own function is not a damaged record.
  const isRunning = state.status === "executing" && ctx.isRunning(state.id);
  try {
    const isPayment = state.kind === "payment" || state.payment !== undefined;
    const outcome = runOutcome(state);
    const pay = isPayment ? paymentStep(state) : undefined;
    if (isPayment && (!pay || !state.payment)) throw new Error("Missing: the payment or its step");

    const fate = outcome.payment?.fate;
    const isOver = state.status === "completed" || state.status === "partial" || fate === "done";
    const undone = undoneOf(outcome);
    const savedStatus = statusOf(state, isRunning, fate, undone?.undone);
    const request = savedStatus === "paused" ? safeRequestOf(state) : null;
    const wait = !request ? null : ctx.waits ? (ctx.waits.get(state.id) ?? null) : ({ kind: "checking" } as const);
    const status = wait ? waitStatus(wait) : savedStatus;
    const { received } = outcome;
    // A payment's destination is the holding wallet; the result is what the recipient gets.
    const result: TokenAmount =
      isPayment && pay
        ? { ...pay.outputToken, amount: received.amount }
        : { ...state.destinationToken, amount: received.amount };

    const totals = runTotals(state);
    // Without saved prices there is no value: an amount of zero is worth 0 with or without one.
    const hasPrices = Object.keys(state.prices ?? {}).length > 0;
    const hasValues = hasPrices && (totals.usedUsd !== undefined || totals.receivedUsd !== undefined);
    const recipient =
      state.payment?.recipient ?? state.destinationToken.railgunAddress ?? state.destinationToken.walletAddress;
    // A payment gives the hash that is known, also when it isn't certain that it was paid.
    const lastDone = [...state.plan]
      .reverse()
      .find((step) => outcome.steps.get(step.id)?.fate === "done" && outcome.steps.get(step.id)?.hash);
    const hashStep = pay ?? lastDone;
    const hash = hashStep && outcome.steps.get(hashStep.id)?.hash;
    const sources = outcome.sources.map(({ token }) => token);

    return {
      id: state.id,
      kind: isPayment ? "payment" : "consolidation",
      status,
      isUnfinished: savedStatus === "paused",
      needsAttention: savedStatus === "paused" && hasToClaim(state, outcome),
      wait,
      statusLine: statusLineOf(state, status, outcome, pay, wait),
      sources,
      result,
      resultIsActual: isOver,
      resultCertainty: received.certainty,
      totals: hasValues ? totals : {},
      hasValues,
      owner: ownerOf(state, recipient, ctx.connected),
      recipient,
      chainIds: unique(sources.map(({ chainId }) => chainId)),
      wallets: unique(sources.map(({ walletAddress }) => walletAddress)),
      finishedAt: state.updatedAt,
      ...(hash ? { transactionHash: hash } : {}),
      state,
    };
  } catch (error) {
    warnLeftOut(state.id, error);
    return null;
  }
}
