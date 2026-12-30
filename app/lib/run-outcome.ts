import { isAddressEqual, zeroAddress } from "viem";
import { gnosis } from "viem/chains";
import { isSmartAccount, toAccountsMap } from "./accounts";
import { fromProducer } from "./move-fees";
import { allSends, isPosted, mayTryLand, type OpenSend, openSends, undoneIn } from "./open-sends";
import { isHeldLess } from "./payment";
import { priceKey, WAIT_STEPS } from "./run-record";
import { mayBePosted } from "./safe";
import { attemptSender, bundleKey, depositOrder, maySendPartly, surelyNothingPaid } from "./step-sends";
import { consolidateTokenAmounts, isSameToken } from "./tokens";
import {
  type ConsolidationState,
  ERROR_CODES,
  type SendAttempt,
  type StepAnswer,
  type TokenAmount,
  type TransactionStep,
} from "./types";

/**
 * What became of the money of a run, per step and per source. The totals, the cards, the list of steps and the text of a
 * paused run are all read from here. An amount or a place is only given when it is certain.
 */
export interface RunOutcome {
  steps: ReadonlyMap<string, StepOutcome>;
  /** In the order of `state.sourceTokens`. The same token of the same wallet listed twice is one source. */
  sources: SourceOutcome[];
  received: Received;
  /** The money that doesn't reach the destination, and how far it came. */
  leftovers: Leftover[];
  /** Only for a payment. Its `received` is what the recipient gets: the exact amount, or nothing. */
  payment?: PaymentOutcome;
}

/** The payment step of a run, and what stays with the person once it is out. */
export interface PaymentOutcome {
  step: TransactionStep;
  fate: StepFate;
  /**
   * What the run gathered beyond the amount, which stays in the wallet that gathered it. Only while the payment is done
   * or will run, and when it is known.
   */
  stays?: bigint;
  /** `stays` isn't final: the payment isn't done, or it is a native coin whose fee comes out of it. */
  isEstimate: boolean;
}

/**
 * - `done`
 * - `open`: it will run, or stopped and can be tried again
 * - `not-sent`: left out, and certain to have sent nothing
 * - `short`: left out because the wallet held less than it needed
 * - `unsure`: left out, but it may have been sent
 */
export type StepFate = "done" | "open" | "not-sent" | "short" | "unsure";

export type Look = Exclude<StepAnswer["kind"], "sent" | "not-sent">;

export interface StepOutcome {
  fate: StepFate;
  /** It may have been sent, also when it can still be tried again. */
  mayBeSent: boolean;
  /** How far looking it up came, for one that nobody can tell about. Absent when nobody looks. */
  look?: Look;
  /** It was done, and the network undid that: it may still go through (`open`), or something else took its place. */
  undone?: "open" | "lost";
  /** Where to look, also when the step isn't done. */
  hash?: string;
  /** Gas was paid for it, or will be. */
  paysGas: boolean;
  /** To show: what is left of its inputs and what those give. Amounts that aren't known are 0; see the next two. */
  step: TransactionStep;
  areInputsKnown: boolean;
  isOutputKnown: boolean;
}

/** One selected token, divided over what happened with it. Together that is its whole amount. */
export interface SourceOutcome {
  token: TokenAmount;
  /** Went into a step that is done or will run. */
  used: bigint;
  /** Is at the destination already, and stays there. */
  there: bigint;
  kept: bigint;
  /** Native coin that is kept back to pay for gas here. */
  forFees: bigint;
  /** Goes to other chains to pay for gas there. */
  forFeesElsewhere: bigint;
  feeChainIds: number[];
  unsure: bigint;
  /** About what is `unsure`. */
  look?: Look;
  short: bigint;
  /** It isn't known whether what is kept is still in the wallet. */
  isPlaceUnknown?: true;
}

/**
 * `at-least`: something that was skipped may still arrive as well. `less-than-planned`: something was skipped, and what
 * the rest gives isn't known yet. `unknown`: both.
 */
export interface Received {
  amount: bigint;
  certainty: "exact" | "at-least" | "less-than-planned" | "unknown";
}

export type Leftover = {
  token: TokenAmount;
  /** The amount isn't known. */
  isAmountUnknown?: true;
  /** Nor whether any of it is still in the wallet. */
  isPlaceUnknown?: true;
} & (
  | { /** Never left the wallet. */ kind: "kept" }
  | { /** Moved or swapped, but the step after that was skipped. */ kind: "halfway" }
  | { /** Left on one chain and not claimed on the other. */ kind: "in-bridge"; fromChainId: number }
  | { /** On its way over a bridge that delivers by itself. */ kind: "arriving"; fromChainId: number }
  | {
      /** Was to go into a skipped step that may have been sent. For a claim with the chain it left. */ kind: "unsure";
      fromChainId?: number;
      look?: Look;
    }
  | { /** Was to go into a step that was skipped because the wallet held less. */ kind: "short" }
);

// ---------------------------------------------------------------------------
// Whether a step sent anything
// ---------------------------------------------------------------------------

/** These come before the wallet is asked, or are its refusal. */
const NOTHING_SENT = new Set<string>([
  ERROR_CODES.USER_REJECTED,
  ERROR_CODES.PAYMENT_SHORTFALL,
  ERROR_CODES.INSUFFICIENT_INPUT_BALANCE,
  ERROR_CODES.SWAP_ROUTE_FAILED,
  ERROR_CODES.RUN_NOT_SAVED,
  ERROR_CODES.PLAN_OUTDATED,
  ERROR_CODES.UNSUPPORTED_ROUTE,
  ERROR_CODES.EXTERNAL_API_ERROR,
  ERROR_CODES.SAFE_NOT_DEPLOYED,
  ERROR_CODES.SAFE_NOT_OWNER,
  ERROR_CODES.SAFE_QUEUE_BLOCKED,
  ERROR_CODES.EARLIER_SEND_OPEN,
  ERROR_CODES.EARLIER_SEND_LANDED,
  ERROR_CODES.WOULD_CANCEL_EARLIER,
  ERROR_CODES.EARLIER_SENDS_UNREADABLE,
  ERROR_CODES.NOT_FINAL,
  ERROR_CODES.SMART_ACCOUNT_NOT_DEPLOYED,
]);
/** These are about something that was sent or proposed. */
const MAYBE_SENT = new Set<string>([
  ERROR_CODES.SEND_UNCERTAIN,
  ERROR_CODES.PAYMENT_UNCERTAIN,
  ERROR_CODES.NONCE_IGNORED,
  ERROR_CODES.TIMEOUT,
  ERROR_CODES.TX_NOT_BROADCAST,
  ERROR_CODES.BUNDLE_NOT_CONFIRMED,
  ERROR_CODES.SAFE_CONFIRMATION_TIMEOUT,
  ERROR_CODES.SAFE_TX_SUPERSEDED,
  ERROR_CODES.SAFE_SIGNATURE_REFUSED,
  ERROR_CODES.SAFE_SERVICE_ERROR,
]);

/** These are about something else that was sent, which may have spent the money of this step. */
const ABOUT_AN_EARLIER_SEND = new Set<string>([
  ERROR_CODES.EARLIER_SEND_OPEN,
  ERROR_CODES.EARLIER_SEND_LANDED,
  ERROR_CODES.WOULD_CANCEL_EARLIER,
  ERROR_CODES.EARLIER_SENDS_UNREADABLE,
  ERROR_CODES.NOT_FINAL,
]);

/** The hash that a step or its result names, without those that only the attempt knows. */
const sentHash = (state: ConsolidationState, step: TransactionStep): string | undefined =>
  state.results[step.id]?.transactionHash ?? step.transactionHash;

function hashOf(state: ConsolidationState, step: TransactionStep): string | undefined {
  const sent = [...(step.attempt?.earlier ?? []), ...(step.attempt?.sent ?? [])].filter((entry) => !entry.cancelled);
  const last = sent.filter((entry) => entry.isFinalCall).at(-1) ?? sent.at(-1);
  return sentHash(state, step) ?? last?.hash ?? step.earlierTries?.at(-1)?.hashes.at(-1);
}

/** Whether it is certain that another transaction used the number of the step's request in its Safe. */
export function isReplacedInSafe(state: ConsolidationState, step: TransactionStep): boolean {
  const { execution } = step;
  return execution?.via === "safe" && state.metadata?.safe?.proposals?.[execution.batchId]?.outcome === "replaced";
}

/** Another tab can have sent it, with a storage that had no room to say so in the run. */
const isOnList = (state: ConsolidationState, step: TransactionStep): boolean =>
  allSends().some(
    (send) =>
      send.runId === state.id &&
      send.stepIds.includes(step.id) &&
      !isPosted(send) &&
      !send.isOver &&
      (send.hashes.length > 0 || send.bundleId !== undefined),
  );

/** Whether it is certain that nothing of a step that isn't done was sent. When in doubt it isn't. */
function isSurelyUnsent(state: ConsolidationState, step: TransactionStep): boolean {
  if (WAIT_STEPS.has(step.type) || step.status === "pending") return true;
  if (step.status === "executing") return false;
  // What became of the last try says nothing about one before it.
  if (mayTryLand(step.earlierTries)) return false;

  // Any trace of a request. One that the wallet refused is taken off the step again.
  const { safe, smart } = state.metadata ?? {};
  // The chain showed that its request did nothing, and never can. A payment sent again has tries from before it.
  const wasSentAgain = step.exactAmount !== undefined && (state.payment?.earlierTries?.length ?? 0) > 0;
  if (step.execution?.via === "safe" && safe?.proposals?.[step.execution.batchId]?.outcome && !wasSentAgain)
    return true;
  const items = step.type === "gas-topup" ? [...depositOrder(step).keys()] : [0];
  const isSubmitted =
    safe?.proposals?.[step.execution?.batchId ?? step.id] !== undefined ||
    items.some((item) => smart?.bundles?.[bundleKey(step, item)] !== undefined);
  const code = step.error?.code;
  const isNormalWallet =
    !step.execution &&
    !isSmartAccount(toAccountsMap(state.accounts), (step.inputTokens[0] ?? step.outputToken).walletAddress);
  // Every version that saves prices also saves each request of a normal wallet before making it, for a Safe too.
  const savesRequests = state.prices !== undefined;

  if (step.attempt) return isNormalWallet && isAttemptUnpaid(state, step, step.attempt);
  if (step.retryHints || hashOf(state, step) || isOnList(state, step)) return false;
  const isNotAsked = code === ERROR_CODES.USER_REJECTED || code === ERROR_CODES.SAFE_QUEUE_BLOCKED;
  if (step.execution?.via === "safe" && isNotAsked) {
    // Only a request to the wallet can have executed a proposal that was never posted. The last one was refused, or
    // never made because it wasn't the proposal's turn.
    const proposal = safe?.proposals?.[step.execution.batchId];
    // One posted earlier for this nonce, with our signature, anybody can execute now.
    const isOnlyOne = !proposal?.replacedTxHashes?.length;
    if (proposal && !mayBePosted(proposal) && isOnlyOne && savesRequests) return true;
  }
  if (isSubmitted) return false;

  // Skipped without ever being tried, because what it needed was skipped.
  if (code === undefined) return step.status === "skipped";
  if (MAYBE_SENT.has(code)) return false;
  if (savesRequests && isNormalWallet) return true;
  // An earlier version can have sent the first of several payments without a trace.
  return NOTHING_SENT.has(code) && (step.tracked === true || !maySendPartly(step));
}

/**
 * What failed can go through after all, when the network undoes its block. Another run can be the one that saw it. Or
 * another tab did the step, and this one has the run from before.
 */
function wentThroughLater(state: ConsolidationState, step: TransactionStep): boolean {
  if (step.attempt === undefined) return false;
  const isOwn = (send: OpenSend) => send.runId === state.id && send.stepIds.includes(step.id);
  return (
    openSends().some((send) => isOwn(send) && send.toldHash) ||
    allSends().some((send) => isOwn(send) && send.isRunDone && !send.doneBy?.isMissing)
  );
}

/** Whether the attempt of a normal wallet shows that its money didn't move. */
function isAttemptUnpaid(state: ConsolidationState, step: TransactionStep, attempt: SendAttempt): boolean {
  // A request that never got an answer can still go through: what failed at its nonce can be undone.
  if (attempt.reported || attempt.unanswered || attempt.mayMiss) return false;
  // A claim can fail because somebody else claimed first. Then the money has arrived.
  const isApproval = attempt.sent.every((entry) => !entry.isFinalCall);
  if (CLAIMS.has(step.type) && !isApproval) return false;
  // Everything else the step knows about has to be part of it.
  const known = [...(attempt.reverted ?? []), ...attempt.sent.map(({ hash }) => hash)] as string[];
  const hashes = [state.results[step.id]?.transactionHash, step.transactionHash];
  if (hashes.some((hash) => hash !== undefined && !known.includes(hash))) return false;
  if (step.retryHints && step.retryHints.nonce !== attempt.nonce) return false;
  return surelyNothingPaid(
    step,
    attempt,
    (entry) => entry.cancelled === true || attempt.reverted?.includes(entry.hash) === true,
  );
}

/**
 * What to say we can't tell about a step that may have been sent: the try that just stopped, one before it, or only a
 * part of what the step sends.
 */
export function unsureAbout(step: TransactionStep): "this" | "earlier" | "part" {
  const { attempt, earlierTries } = step;
  if (!NOTHING_SENT.has(step.error?.code ?? "")) return attempt && maySendPartly(step) ? "part" : "this";
  if (maySendPartly(step)) return "part";
  return attempt || earlierTries || step.transactionHash || step.retryHints ? "earlier" : "this";
}

/** The first step that was done and that the network undid, as far as somebody looked. */
export function undoneOf({ steps }: RunOutcome): StepOutcome | undefined {
  const undone = [...steps.values()].filter((outcome) => outcome.undone);
  return undone.find((outcome) => outcome.undone === "open") ?? undone[0];
}

const isShort = (step: TransactionStep) => step.error?.code === ERROR_CODES.INSUFFICIENT_INPUT_BALANCE;

// ---------------------------------------------------------------------------
// Following the money
// ---------------------------------------------------------------------------

const BRIDGES = new Set<TransactionStep["type"]>(["bridge", "gnosis-bridge"]);
const CLAIMS = new Set<TransactionStep["type"]>(["claim", "gnosis-claim"]);
const isGasTopUp = (step: TransactionStep) => step.type === "gas-topup" || step.type === "gas-topup-wait";
const isBurn = (step: TransactionStep) => step.type === "route" && step.route?.ending?.kind === "burn";
const goesAcross = (step: TransactionStep) =>
  (BRIDGES.has(step.type) || isBurn(step)) && step.chainId !== step.outputToken.chainId;
/** The first version saved its claims without inputs: such a claim takes what the bridges to its token made. */
const feedsUnnoted = (bridge: TransactionStep, claim: TransactionStep) =>
  claim.inputTokens.length === 0 &&
  CLAIMS.has(claim.type) &&
  goesAcross(bridge) &&
  isSameToken(bridge.outputToken, claim.outputToken);
/** Whether money left over a bridge, or may have, and waits for a claim that is still to be made. */
export function hasToClaim({ plan }: ConsolidationState, { steps }: RunOutcome): boolean {
  const hasLeft = (bridge: TransactionStep) => {
    const outcome = steps.get(bridge.id);
    return goesAcross(bridge) && (outcome?.fate === "done" || outcome?.mayBeSent === true);
  };
  return plan.some(
    (claim) =>
      CLAIMS.has(claim.type) &&
      steps.get(claim.id)?.fate === "open" &&
      plan.some(
        (bridge) =>
          hasLeft(bridge) &&
          (claim.inputTokens.some((input) => input.provenance === bridge.outputToken.provenance) ||
            feedsUnnoted(bridge, claim)),
      ),
  );
}
const total = (tokens: TokenAmount[]) => tokens.reduce((sum, { amount }) => sum + amount, 0n);

/** These give exactly what goes in. */
function givesItsInputs({ type, inputTokens, outputToken }: TransactionStep): boolean {
  return (
    (type === "transfer" || CLAIMS.has(type)) &&
    inputTokens.every(
      (input) => input.chainId === outputToken.chainId && input.token.toLowerCase() === outputToken.token.toLowerCase(),
    )
  );
}

/** The steps that move money. A wait in front of a claim doesn't: the claim takes the same inputs. */
function movingSteps(plan: TransactionStep[]): TransactionStep[] {
  const claimed = new Set(
    plan.filter(({ type }) => CLAIMS.has(type)).flatMap((step) => step.inputTokens.map((input) => input.provenance)),
  );
  return plan.filter(
    (step) =>
      !isGasTopUp(step) &&
      step.type !== "attestation" &&
      !(step.type === "gnosis-wait" && step.inputTokens.some((input) => claimed.has(input.provenance))),
  );
}

export function runOutcome(state: ConsolidationState): RunOutcome {
  const { plan, destinationToken } = state;
  const isOver = state.status === "completed" || state.status === "partial";
  const moving = movingSteps(plan);
  const steps = new Map<string, StepOutcome>();
  const isLive = (id: string | undefined) => {
    const { fate, undone } = (id !== undefined && steps.get(id)) || {};
    // A run that isn't over still goes on from it.
    return fate === "done" || fate === "open" || (undone !== undefined && !isOver);
  };
  const isAtDestination = (token: TokenAmount) =>
    destinationToken.railgunAddress === undefined && isSameToken(token, destinationToken);
  // A payment's destination is the wallet that gathers the money for it: what reaches that wallet isn't received.
  const pay = plan.find((step) => step.exactAmount !== undefined);

  // An earlier version took a skipped input out of a step without noting it there. What shows it is that nobody takes
  // what the skipped step would have made.
  const hasUnnotedCut =
    !plan.some((step) => step.uncutOutput !== undefined) &&
    moving.some(
      (step) =>
        step.status === "skipped" &&
        step.type !== "shield" &&
        step.id !== pay?.id &&
        !isAtDestination(step.outputToken) &&
        !moving.some((other) => other.inputTokens.some((input) => input.provenance === step.id)),
    );

  /** Steps that get less than was planned for them, directly or through the ones before. */
  const cut = new Set<string>();
  const movingIds = new Set(moving.map(({ id }) => id));

  for (const step of plan) {
    const undone = step.status === "success" ? undoneIn(state.id, step.id) : undefined;
    const answer = state.answers?.[step.id];
    const sent = answer?.kind === "sent" ? answer : undefined;
    const isDone = (step.status === "success" && !undone) || sent !== undefined;
    const mayBeSent =
      !isDone &&
      answer?.kind !== "not-sent" &&
      undone !== "lost" &&
      step.status !== "executing" &&
      (!isSurelyUnsent(state, step) || wentThroughLater(state, step));
    const isGone = (input: TokenAmount) =>
      input.provenance !== undefined && movingIds.has(input.provenance) && !isLive(input.provenance);
    const inputs = step.inputTokens.filter((input) => !isGone(input));
    // The first version saved its waits and claims without inputs. That isn't the same as having lost them all.
    const hasLostInputs = inputs.length === 0 && step.inputTokens.length > 0;
    const isLeftOut = undone !== undefined || step.status === "skipped" || isOver || hasLostInputs;
    const fate: StepFate = isDone
      ? "done"
      : !isLeftOut
        ? "open"
        : mayBeSent || (isOver && step.status === "executing" && answer?.kind !== "not-sent")
          ? "unsure"
          : isShort(step)
            ? "short"
            : "not-sent";
    const isUnsure = mayBeSent || fate === "unsure";
    const common = {
      fate,
      ...(undone ? { undone } : {}),
      mayBeSent: isUnsure,
      ...(isUnsure ? lookIn(answer) : {}),
      // The approval before a payment that was never made isn't what this step did.
      hash:
        sent?.hash ?? (isDone || isUnsure || step.status === "executing" ? hashOf(state, step) : sentHash(state, step)),
      paysGas:
        !WAIT_STEPS.has(step.type) &&
        (isDone || fate === "open" || isUnsure || step.attempt !== undefined || sentHash(state, step) !== undefined),
    };
    if (fate !== "done" && fate !== "open") {
      // As it was planned.
      steps.set(step.id, { ...common, step, areInputsKnown: true, isOutputKnown: true });
      continue;
    }

    const isCut =
      step.uncutOutput !== undefined ||
      inputs.length < step.inputTokens.length ||
      inputs.some((input) => input.provenance !== undefined && cut.has(input.provenance)) ||
      (hasUnnotedCut && !isDone) ||
      moving.some((other) => feedsUnnoted(other, step) && (!isLive(other.id) || cut.has(other.id)));
    if (isCut) cut.add(step.id);

    let areInputsKnown = true;
    const shownInputs = inputs.map((input) => {
      const producer = input.provenance !== undefined && cut.has(input.provenance) && steps.get(input.provenance);
      if (!producer || isDone) return input;
      if (!producer.isOutputKnown) areInputsKnown = false;
      return fromProducer(input, producer.step.outputToken);
    });
    const shown = { ...step, inputTokens: shownInputs as TransactionStep["inputTokens"] };

    const actual = sent ? sent.output : state.results[step.id]?.actualOutput?.amount;
    if (isDone && step.type === "gas-topup" && actual !== undefined) {
      shown.inputTokens = [{ ...step.inputTokens[0], amount: actual }];
      if (actual === 0n) common.paysGas = false;
    }
    let output: bigint | undefined;
    if (sent) output = actual;
    else if (!isCut) output = actual ?? step.outputToken.amount;
    // The executor falls back on the planned amount when it can't read the real one, and that was for all inputs.
    else if (actual !== undefined && actual !== step.uncutOutput) output = actual;
    else if (step.inputTokens.length > 0 && givesItsInputs(shown) && areInputsKnown) output = total(shownInputs);
    const outputToken = { ...step.outputToken, amount: output ?? 0n };
    const feeEligible = state.results[step.id]?.actualOutput?.feeEligible;
    if (feeEligible !== undefined) outputToken.feeEligible = feeEligible;
    steps.set(step.id, {
      ...common,
      step: { ...shown, outputToken },
      areInputsKnown,
      isOutputKnown: output !== undefined,
    });
  }

  const leftovers: Leftover[] = [];
  let received = 0n;
  let isReceivedKnown = true;

  const sources = divideSources(state, movingIds, steps, pay ? () => false : isAtDestination);
  for (const source of sources) {
    received += source.there;
    for (const kind of ["kept", "unsure", "short"] as const) {
      if (source[kind] === 0n) continue;
      const token = { ...source.token, amount: source[kind] };
      leftovers.push(kind === "unsure" ? { kind, token, ...lookOf([source]) } : { kind, token });
    }
  }

  for (const { id } of moving) {
    const outcome = steps.get(id);
    if (!outcome || !isLive(id) || id === pay?.id) continue;
    const { step, isOutputKnown } = outcome;
    const token = step.outputToken;
    const isAcross = goesAcross(step);
    const takers = moving.filter(
      (other) => other.inputTokens.some((input) => input.provenance === id) || feedsUnnoted(step, other),
    );
    if (takers.some((taker) => isLive(taker.id))) {
      // A paid and an unpaid portion can leave the same claim in two swaps.
      // If only one went through, the other portion is still in the wallet.
      for (const taker of takers) {
        if (isLive(taker.id)) continue;
        const part = taker.inputTokens.find((input) => input.provenance === id && input.feePart);
        if (!part?.amount) continue;
        const stopped = steps.get(taker.id);
        const kind = stopped?.fate === "unsure" ? "unsure" : stopped?.fate === "short" ? "short" : "halfway";
        leftovers.push({ kind, token: part, ...lookOf(stopped ? [stopped] : []) });
      }
      continue;
    }

    const unknown = isOutputKnown ? {} : ({ isAmountUnknown: true } as const);
    const fates = takers.map((taker) => steps.get(taker.id)?.fate);
    const looks = lookOf(takers.flatMap((taker) => steps.get(taker.id) ?? []));
    const hasArrived = pay ? false : destinationToken.railgunAddress ? step.type === "shield" : isAtDestination(token);
    if (fates.includes("unsure"))
      leftovers.push({
        kind: "unsure",
        token,
        ...(isAcross ? { fromChainId: step.chainId } : {}),
        ...unknown,
        ...looks,
      });
    else if (isAcross && step.type === "gnosis-bridge" && token.chainId === gnosis.id)
      leftovers.push({ kind: "arriving", token, fromChainId: step.chainId, ...unknown });
    else if (isAcross) leftovers.push({ kind: "in-bridge", token, fromChainId: step.chainId, ...unknown });
    else if (hasArrived) {
      received += token.amount;
      if (!isOutputKnown) isReceivedKnown = false;
    } else if (fates.includes("short")) leftovers.push({ kind: "short", token, ...unknown });
    else leftovers.push({ kind: "halfway", token, ...unknown });
  }

  const mayMoreArrive = leftovers.some(({ kind }) => kind === "unsure");
  const certainty = isReceivedKnown
    ? mayMoreArrive
      ? "at-least"
      : "exact"
    : mayMoreArrive
      ? "unknown"
      : "less-than-planned";
  if (pay) {
    const heldLess = isHeldLess(state);
    const payment = paymentOutcome(pay, steps.get(pay.id) as StepOutcome, heldLess);
    const holding = pay.inputTokens[0].walletAddress;
    // The wallet spent some of what was gathered elsewhere: how much of it is still there isn't known.
    const isInHolding = (token: TokenAmount) =>
      token.chainId === pay.chainId &&
      token.token.toLowerCase() === pay.outputToken.token.toLowerCase() &&
      token.walletAddress.toLowerCase() === holding.toLowerCase();
    const placeUnknown = state.payment?.placeUnknown ? ({ isPlaceUnknown: true } as const) : {};
    if (heldLess || state.payment?.placeUnknown) {
      for (const [index, leftover] of leftovers.entries()) {
        if ((leftover.kind === "kept" || leftover.kind === "halfway") && isInHolding(leftover.token)) {
          leftovers[index] = { ...leftover, isAmountUnknown: true, ...placeUnknown };
        }
      }
      for (const source of sources) if (isInHolding(source.token)) Object.assign(source, placeUnknown);
    }
    const { fate } = payment;
    const isLivePayment = fate === "done" || fate === "open";
    return {
      steps,
      sources,
      // Exactly the amount or nothing: never a part of it.
      received: isLivePayment
        ? { amount: pay.exactAmount as bigint, certainty: "exact" }
        : { amount: 0n, certainty: fate === "unsure" ? "unknown" : "exact" },
      leftovers,
      payment,
    };
  }
  return { steps, sources, received: { amount: received, certainty }, leftovers };
}

/** What stays with the person of what was gathered for the payment. */
function paymentOutcome(
  pay: TransactionStep,
  { fate, step, areInputsKnown }: StepOutcome,
  heldLess: boolean,
): PaymentOutcome {
  const isNative = pay.outputToken.token === zeroAddress;
  const isEstimate = fate !== "done" || isNative;
  if ((fate !== "done" && fate !== "open") || !areInputsKnown || heldLess) return { step: pay, fate, isEstimate };
  // What one step brought is counted once, also when the payment lists it twice.
  const seen = new Set<string>();
  let gathered = 0n;
  for (const input of step.inputTokens) {
    if (input.provenance !== undefined) {
      if (seen.has(input.provenance)) continue;
      seen.add(input.provenance);
    }
    gathered += input.amount;
  }
  const fee = isNative ? (pay.estimatedGas?.gasCostWei ?? 0n) : 0n;
  const stays = gathered - (pay.exactAmount as bigint) - fee;
  return { step: pay, fate, isEstimate, ...(stays >= 0n ? { stays } : {}) };
}

const lookIn = (answer: StepAnswer | undefined): { look?: Look } =>
  !answer || answer.kind === "sent" || answer.kind === "not-sent" ? {} : { look: answer.kind };

/** About several at once: what isn't known yet comes first. */
function lookOf(all: { look?: Look }[]): { look?: Look } {
  const look = (["checking", "part", "waiting"] as const).find((one) => all.some((item) => item.look === one));
  return look ? { look } : {};
}

/** Where each part of the selected tokens went. */
function divideSources(
  state: ConsolidationState,
  movingIds: Set<string>,
  steps: ReadonlyMap<string, StepOutcome>,
  isAtDestination: (token: TokenAmount) => boolean,
): SourceOutcome[] {
  const { sourceTokens, plan } = state;
  type Part = Exclude<keyof SourceOutcome, "token" | "feeChainIds" | "isPlaceUnknown" | "look">;
  const PART: Record<StepFate, Part> = {
    done: "used",
    open: "used",
    "not-sent": "kept",
    short: "short",
    unsure: "unsure",
  };
  const keyOf = (token: TokenAmount) => `${priceKey(token)}:${token.walletAddress.toLowerCase()}`;
  const demands = new Map<string, { part: Part; amount: bigint; chainIds?: number[]; look?: Look }[]>();
  const gasPayers = new Set<string>();
  // First what moves, then the gas for other chains: that can come from what wasn't selected. The other steps that
  // aren't moving ones (waits, attestations) only take what a step before them made, and never send.
  for (const isMoving of [true, false]) {
    for (const step of plan) {
      const outcome = steps.get(step.id);
      if (!outcome || movingIds.has(step.id) !== isMoving) continue;
      if (!isMoving && (step.type !== "gas-topup" || outcome.fate === "not-sent" || outcome.fate === "short")) continue;
      // A top-up that may have been sent may also still be in the wallet.
      const isGas = !isMoving && outcome.fate !== "unsure";
      const chainIds = isGas ? (step.gasTopUpDestinations ?? []).map(({ chainId }) => chainId) : undefined;
      const answer = state.answers?.[step.id];
      const moved = outcome.fate === "unsure" && answer?.kind === "part" ? answer.moved.map((one) => ({ ...one })) : [];
      for (const input of step.inputTokens) {
        const left = moved.find(({ token }) => isAddressEqual(token, input.token));
        const isAllGone = left !== undefined && left.amount >= input.amount;
        const gone = isAllGone ? input.amount : (left?.amount ?? 0n);
        if (left) left.amount -= gone;
        if (input.provenance !== undefined) continue;
        const queue = demands.get(keyOf(input)) ?? [];
        if (gone > 0n) queue.push({ part: "used", amount: gone });
        if (gone < input.amount) {
          queue.push({
            part: isGas ? "forFeesElsewhere" : PART[outcome.fate],
            amount: input.amount - gone,
            chainIds,
            look: outcome.look === "part" ? "waiting" : outcome.look,
          });
        }
        demands.set(keyOf(input), queue);
      }
    }
  }

  for (const { step, paysGas } of steps.values()) {
    if (paysGas)
      gasPayers.add(`${step.chainId}:${attemptSender(step, state, step.outputToken.walletAddress)}`.toLowerCase());
  }

  const outcomes = sourceTokens.map((token) => {
    const outcome: SourceOutcome = {
      token,
      used: 0n,
      there: 0n,
      kept: 0n,
      forFees: 0n,
      forFeesElsewhere: 0n,
      feeChainIds: [],
      unsure: 0n,
      short: 0n,
    };
    let rest = token.amount;
    let isPlanned = false;
    for (const demand of demands.get(keyOf(token)) ?? []) {
      const isCovered = rest >= demand.amount;
      const part = isCovered ? demand.amount : rest;
      if (part === 0n) continue;
      outcome[demand.part] += part;
      if (demand.part === "unsure") Object.assign(outcome, lookOf([outcome, demand]));
      demand.amount -= part;
      rest -= part;
      if (demand.chainIds) outcome.feeChainIds = [...new Set([...outcome.feeChainIds, ...demand.chainIds])];
      else isPlanned = true;
    }
    // Planning takes the gas out of a native amount that it moves. If nothing was sent there, it was never needed.
    const isForGas =
      isPlanned &&
      token.token === zeroAddress &&
      gasPayers.has(`${token.chainId}:${token.walletAddress}`.toLowerCase());
    const part = isAtDestination(token) ? "there" : isForGas ? "forFees" : "kept";
    outcome[part] += rest;
    return outcome;
  });
  return mergeSources(outcomes, keyOf);
}

/** A token added to a payment that the wallet already gave to it is one source, not two. */
function mergeSources(outcomes: SourceOutcome[], keyOf: (token: TokenAmount) => string): SourceOutcome[] {
  const merged = new Map<string, SourceOutcome>();
  for (const outcome of outcomes) {
    const key = keyOf(outcome.token);
    const first = merged.get(key);
    if (!first) {
      merged.set(key, outcome);
      continue;
    }
    merged.set(key, {
      token: { ...first.token, amount: first.token.amount + outcome.token.amount },
      used: first.used + outcome.used,
      there: first.there + outcome.there,
      kept: first.kept + outcome.kept,
      forFees: first.forFees + outcome.forFees,
      forFeesElsewhere: first.forFeesElsewhere + outcome.forFeesElsewhere,
      feeChainIds: [...new Set([...first.feeChainIds, ...outcome.feeChainIds])],
      unsure: first.unsure + outcome.unsure,
      ...lookOf([first, outcome]),
      short: first.short + outcome.short,
    });
  }
  return [...merged.values()];
}

// ---------------------------------------------------------------------------
// Where the money is when a run stopped
// ---------------------------------------------------------------------------

export type MoneyPlace =
  | { kind: "wallet"; tokens: TokenAmount[] }
  | { kind: "on-its-way"; token: TokenAmount; fromChainIds: number[]; toChainIds: number[] };

/**
 * For a wait or claim that the first version saved without inputs: what the claim gives is on its way. Null when that
 * amount isn't known.
 */
function unnotedPlace(state: ConsolidationState, stopped: TransactionStep): MoneyPlace | null {
  const claim = state.plan.find(
    (step) =>
      CLAIMS.has(step.type) && step.inputTokens.length === 0 && isSameToken(step.outputToken, stopped.outputToken),
  );
  const outcome = claim && runOutcome(state).steps.get(claim.id);
  if (!claim || outcome?.fate !== "open" || !outcome.isOutputKnown) return null;
  const from = state.plan.filter((step) => feedsUnnoted(step, claim));
  return {
    kind: "on-its-way",
    token: outcome.step.outputToken,
    fromChainIds: [...new Set(from.map(({ chainId }) => chainId))],
    toChainIds: [claim.chainId],
  };
}

/**
 * Where the money of the step that stopped is. Null unless it is certain that nothing of that step was sent, and that no
 * other transaction replaced it in its Safe, or was sent before it: that one may have spent the money.
 */
export function moneyPlace(state: ConsolidationState): MoneyPlace | null {
  // More than one when they were sent as a batch.
  const stopped = state.plan.filter((step) => step.status === "failed");
  const [first] = stopped;
  if (!first || !stopped.every((step) => isSurelyUnsent(state, step) && !isShort(step))) return null;
  if (stopped.some((step) => isReplacedInSafe(state, step))) return null;
  if (ABOUT_AN_EARLIER_SEND.has(first.error?.code ?? "")) return null;

  if (WAIT_STEPS.has(first.type) || CLAIMS.has(first.type)) {
    if (first.inputTokens.length === 0) return unnotedPlace(state, first);
    const isGas = first.type === "gas-topup-wait";
    const from = state.plan.filter((other) =>
      isGas && !first.inputTokens[0]?.provenance
        ? other.type === "gas-topup"
        : first.inputTokens.some((input) => input.provenance === other.id),
    );
    const to = isGas ? (first.gasTopUpDestinations ?? []).map(({ chainId }) => chainId) : [first.outputToken.chainId];
    return {
      kind: "on-its-way",
      token: { ...first.inputTokens[0], amount: total(first.inputTokens) },
      fromChainIds: [...new Set(from.map(({ chainId }) => chainId))],
      toChainIds: [...new Set(to)],
    };
  }
  // What one step of a batch makes for the next one doesn't exist yet.
  const ids = new Set(stopped.map((step) => step.id));
  const tokens = stopped.flatMap((step) => step.inputTokens).filter((input) => !ids.has(input.provenance ?? ""));
  return { kind: "wallet", tokens: consolidateTokenAmounts(tokens) };
}
