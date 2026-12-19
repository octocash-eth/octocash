import { type Hex, isAddressEqual, zeroAddress } from "viem";
import { accountFor, deployedOn, toAccountsMap } from "./accounts";
import { formatPaymentAmount, gatheredAmount, isHeldLess, paymentNeed, paymentStep } from "./payment";
import { needs, type PickerTarget, toPickerTokens } from "./payment-picker";
import type { HeldNative } from "./planning";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import { involvedTokens, priceKey } from "./run-record";
import { bundleKey } from "./send-attempt";
import type { RetryHints } from "./send-calls";
import { type ConsolidationState, ERROR_CODES, type StepResult, type TokenAmount, type TransactionStep } from "./types";

/**
 * The ways out of a paused payment: add a token when too little arrived, keep the money, send again, or say it was
 * sent. None of them ever sends part of the payment, and only "send again" after a second question can send it twice.
 */

/** The payment step and where it is, when it hasn't gone out. */
function unpaid(state: ConsolidationState): { step: TransactionStep; index: number } | null {
  const step = paymentStep(state);
  if (!step || step.status === "success" || state.results[step.id]?.status === "success") return null;
  return { step, index: state.plan.indexOf(step) };
}

/** The code the payment step paused with, if it did. */
export function paymentPause(state: ConsolidationState): string | undefined {
  if (state.status !== "paused") return undefined;
  const found = unpaid(state);
  if (found?.step.status !== "failed") return undefined;
  return (state.results[found.step.id]?.error ?? found.step.error)?.code;
}

/** What the payment lacks, in its token's units, when it paused because too little arrived. */
function missingOf(state: ConsolidationState): bigint | undefined {
  if (paymentPause(state) !== ERROR_CODES.PAYMENT_SHORTFALL) return undefined;
  const step = paymentStep(state) as TransactionStep;
  return state.results[step.id]?.error?.missing ?? step.error?.missing;
}

/** "3.20 USDC": what a payment lacks, rounded up, so that adding it is enough. */
export function missingText(state: ConsolidationState, missing: bigint): string {
  const { decimals, symbol } = state.destinationToken;
  const price = state.prices?.[priceKey(state.destinationToken)];
  return `${formatPaymentAmount(missing, decimals, price, "up")} ${symbol}`;
}

const sameHolding = (t: TokenAmount, step: TransactionStep) =>
  t.chainId === step.chainId &&
  isAddressEqual(t.token, step.outputToken.token) &&
  isAddressEqual(t.walletAddress, step.inputTokens[0].walletAddress);

/**
 * The cheapest single token that covers what the payment lacks, counted as the picker counts it (1% margin on
 * anything that has to be swapped or bridged), or null when none does. `tokens` are fresh balances. What the run
 * already gathered in the holding wallet isn't offered again, Safes never are, and native coins only above
 * `reserveOf` (without it, not at all).
 */
export function suggestTopUp(
  state: ConsolidationState,
  tokens: TokenAmount[],
  usdOf: (t: TokenAmount) => number | undefined,
  reserveOf: (chainId: number) => bigint | undefined = () => undefined,
): { token: TokenAmount; amount: bigint } | null {
  const missing = missingOf(state);
  const step = paymentStep(state);
  if (!step || missing === undefined || missing <= 0n || !state.payment) return null;
  const { token, chainId, decimals } = step.outputToken;
  const unitUsd = usdOf({ ...step.outputToken, amount: 10n ** BigInt(decimals) });
  if (unitUsd === undefined || !(unitUsd > 0)) return null;
  const target: PickerTarget = { raw: missing, decimals, price: unitUsd };

  const accounts = toAccountsMap(state.accounts);
  const gathered = gatheredAmount(step, state.results, state.plan);
  const offered: { original: TokenAmount; spare: TokenAmount }[] = [];
  for (const t of tokens) {
    const account = accountFor(accounts, t.walletAddress);
    if (account.kind === "safe" || !deployedOn(account, t.chainId)) continue;
    if (isAddressEqual(t.walletAddress, state.payment.recipient)) continue;
    // The holding wallet's own balance holds what was gathered: only what is above that is spare.
    const amount = sameHolding(t, step) ? t.amount - gathered : t.amount;
    if (amount > 0n) offered.push({ original: t, spare: { ...t, amount } });
  }

  const picker = toPickerTokens(
    offered.map((o) => o.spare),
    { token, chainId },
    usdOf,
    reserveOf,
  );
  const byId = new Map(
    offered.map((o) => [
      `${o.spare.chainId}:${o.spare.walletAddress.toLowerCase()}:${o.spare.token.toLowerCase()}`,
      o.original,
    ]),
  );
  let best: { token: TokenAmount; amount: bigint; rank: number; usd: number } | null = null;
  for (const t of picker) {
    const amount = needs(t, missing, target);
    if (amount <= 0n || amount > t.spendable) continue;
    const original = byId.get(t.id);
    if (!original) continue;
    if (!best || t.rank < best.rank || (t.rank === best.rank && t.usd > best.usd)) {
      best = { token: original, amount, rank: t.rank, usd: t.usd };
    }
  }
  return best && { token: best.token, amount: best.amount };
}

const TOP_UP = /^topup-(\d+)-/;

/** The steps of a top-up get ids, provenance and batch ids of their own, so nothing mixes with the first ones. */
function renamed(steps: TransactionStep[], prefix: string): TransactionStep[] {
  const ids = new Set(steps.map((step) => step.id));
  const rename = (id: string | undefined) => (id !== undefined && ids.has(id) ? `${prefix}${id}` : id);
  const token = (t: TokenAmount): TokenAmount =>
    t.provenance === undefined ? t : { ...t, provenance: rename(t.provenance) };
  return steps.map((step) => ({
    ...step,
    id: `${prefix}${step.id}`,
    inputTokens: step.inputTokens.map(token) as TransactionStep["inputTokens"],
    outputToken: token(step.outputToken),
    ...(step.route
      ? { route: { ...step.route, legs: step.route.legs.map((leg) => ({ ...leg, input: token(leg.input) })) } }
      : {}),
    ...(step.execution ? { execution: { ...step.execution, batchId: `${prefix}${step.execution.batchId}` } } : {}),
  }));
}

/** Steps that only wait or refuel bring nothing to the payment. */
const BRINGS_NOTHING = new Set<TransactionStep["type"]>(["gas-topup", "gas-topup-wait"]);

/**
 * The run with `steps` (planned for `source` alone, into the holding wallet) put right before the payment, and what
 * they bring added to the payment's inputs. The payment keeps its exact amount. A source that is already the
 * payment's token in the holding wallet needs no step: it only becomes another input. The payment is ready to be
 * tried again; what it may have sent before stays on it, so the executor still settles that first.
 */
export function insertTopUp(
  state: ConsolidationState,
  steps: TransactionStep[],
  source: TokenAmount,
  priceFor?: (t: TokenAmount) => number | undefined,
): ConsolidationState {
  const found = unpaid(state);
  if (!found) throw new Error("This run has no payment left to add to.");
  const { step: payment, index } = found;
  const asInput = (t: TokenAmount, provenance?: string): TokenAmount => {
    const { provenance: _, ...rest } = t;
    // The transfer compares these as they are written.
    return {
      ...rest,
      token: payment.outputToken.token,
      walletAddress: payment.inputTokens[0].walletAddress,
      ...(provenance === undefined ? {} : { provenance }),
    };
  };

  let added: TransactionStep[] = [];
  let inputs: TokenAmount[];
  if (steps.length === 0) {
    if (!sameHolding(source, payment)) throw new Error("A token elsewhere needs steps to reach the payment.");
    inputs = [asInput(source)];
  } else {
    const done = state.plan.map((step) => Number(TOP_UP.exec(step.id)?.[1] ?? 0));
    added = renamed(steps, `topup-${Math.max(0, ...done) + 1}-`);
    const consumed = new Set(added.flatMap((step) => step.inputTokens.map((t) => t.provenance)));
    const brought = added.filter(
      (step) => !BRINGS_NOTHING.has(step.type) && !consumed.has(step.id) && sameHolding(step.outputToken, payment),
    );
    if (brought.length === 0) throw new Error("These steps don't bring anything to the payment.");
    inputs = brought.map((step) => asInput(step.outputToken, step.id));
  }

  const ready: TransactionStep = {
    ...payment,
    status: "pending",
    error: undefined,
    inputTokens: [...payment.inputTokens, ...inputs] as TransactionStep["inputTokens"],
  };
  const { [payment.id]: _, ...results } = state.results;
  const next: ConsolidationState = {
    ...state,
    // The pause's error goes, and with it the sign that the wallet held less than was gathered.
    ...(state.payment && isHeldLess(state) ? { payment: { ...state.payment, heldLess: true as const } } : {}),
    plan: [...state.plan.slice(0, index), ...added, ready, ...state.plan.slice(index + 1)],
    results,
    sourceTokens: [...state.sourceTokens, source],
    status: "ready",
    currentStepIndex: index,
    updatedAt: Date.now(),
  };
  if (priceFor) {
    const prices = { ...next.prices };
    for (const t of involvedTokens(next)) {
      const key = priceKey(t);
      const price = key in prices ? undefined : priceFor(t);
      if (price !== undefined) prices[key] = price;
    }
    next.prices = prices;
  }
  return next;
}

/**
 * What the payment would still lack with a top-up in (`state` as {@link insertTopUp} gives it): what arrived, plus
 * what each step that hasn't run yet is planned to bring. 0 when that is enough.
 */
export function missingAfterTopUp(state: ConsolidationState): bigint {
  const step = paymentStep(state);
  if (!step) return 0n;
  const results: Record<string, StepResult> = { ...state.results };
  for (const s of state.plan) {
    if (s === step || s.status !== "pending" || results[s.id] !== undefined) continue;
    results[s.id] = { stepId: s.id, status: "success", chainId: s.chainId, actualOutput: s.outputToken };
  }
  const need = paymentNeed(step);
  const have = gatheredAmount(step, results, state.plan);
  return have < need ? need - have : 0n;
}

/**
 * Whether the payment can have gone out, or still can: anything was sent or asked for, a nonce is kept for it, or the
 * person chose to send it again before. Only hashes whose failure is known count as nothing.
 */
export function paymentMayBeOut(state: ConsolidationState): boolean {
  const step = paymentStep(state);
  if (!step) return false;
  if (step.status === "success" || step.status === "executing") return true;
  if (step.retryHints || (state.payment?.earlierTries?.length ?? 0) > 0) return true;
  const failed = new Set(step.attempt?.reverted ?? []);
  if (step.transactionHash && !failed.has(step.transactionHash as Hex)) return true;
  const { attempt } = step;
  if (attempt) {
    if (attempt.open || attempt.unanswered || (attempt.earlier?.length ?? 0) > 0) return true;
    if (attempt.sent.length === 0) return true; // asked, and no answer was kept
    if (attempt.sent.some((entry) => !entry.cancelled && !failed.has(entry.hash))) return true;
  }
  const batchId = step.execution?.batchId ?? step.id;
  return (
    state.metadata?.smart?.bundles?.[bundleKey(step)] !== undefined ||
    state.metadata?.safe?.proposals?.[batchId] !== undefined
  );
}

/**
 * The run ended without paying, after too little arrived: nothing that is left runs, and it can't be resumed. Null
 * otherwise: a run paused before its payment may still have money on its way (a bridge without its claim).
 */
export function withKeptMoney(state: ConsolidationState): ConsolidationState | null {
  const found = unpaid(state);
  if (paymentPause(state) !== ERROR_CODES.PAYMENT_SHORTFALL || !found || paymentMayBeOut(state)) return null;
  if (!state.payment) return null;
  const results: Record<string, StepResult> = { ...state.results };
  const plan = state.plan.map((step) => {
    if (step.status !== "pending" && step.id !== found.step.id) return step;
    results[step.id] = {
      stepId: step.id,
      chainId: step.chainId,
      status: "skipped",
      skipReason: step.id === found.step.id ? "Not sent: the money stays in your wallet" : "The run ended",
    };
    return { ...step, status: "skipped" as const };
  });
  return {
    ...state,
    plan,
    results,
    status: "partial",
    currentStepIndex: state.plan.length,
    payment: { ...state.payment, outcome: "not-sent", ...(isHeldLess(state) ? { heldLess: true as const } : {}) },
    updatedAt: Date.now(),
  };
}

/**
 * The run closed while nobody can tell whether its payment went out: after a send again at a fresh nonce the money was
 * gone, so neither sending nor adding money can help, and the person can't find the hash. Nothing runs or is sent, it
 * can't be resumed, and it keeps no outcome: it is neither "paid" nor "not sent". What the tries sent stays on it.
 * Null unless the payment paused because it may have been sent.
 */
export function withoutOutcome(state: ConsolidationState): ConsolidationState | null {
  const found = unpaid(state);
  if (!found || !state.payment || paymentPause(state) !== ERROR_CODES.PAYMENT_UNCERTAIN) return null;
  const results: Record<string, StepResult> = { ...state.results };
  const plan = state.plan.map((step) => {
    if (step.status !== "pending" && step.id !== found.step.id) return step;
    results[step.id] = {
      ...results[step.id],
      stepId: step.id,
      chainId: step.chainId,
      status: "skipped",
      skipReason: step.id === found.step.id ? "Closed: we can't tell if this payment was sent" : "The run was closed",
    };
    return { ...step, status: "skipped" as const };
  });
  return { ...state, plan, results, status: "partial", currentStepIndex: state.plan.length, updatedAt: Date.now() };
}

/** The run with its payment done by `hash`, which was checked on chain. Null when the payment is done already. */
export function withPaid(state: ConsolidationState, hash: Hex): ConsolidationState | null {
  const found = unpaid(state);
  if (!found || !state.payment) return null;
  const { step } = found;
  const amount = step.exactAmount as bigint;
  const results: Record<string, StepResult> = {
    ...state.results,
    [step.id]: {
      stepId: step.id,
      status: "success",
      chainId: step.chainId,
      transactionHash: hash,
      actualOutput: { ...step.outputToken, amount, provenance: step.id },
    },
  };
  const others = Object.values(results);
  const isPartial = others.some((result) => result.status === "skipped" || result.status === "failed");
  return {
    ...state,
    plan: state.plan.map((planStep) =>
      planStep.id === step.id
        ? {
            ...planStep,
            status: "success" as const,
            transactionHash: hash,
            executedAt: Date.now(),
            error: undefined,
            retryHints: undefined,
            attempt: undefined,
          }
        : planStep,
    ),
    results,
    status: isPartial ? "partial" : "completed",
    currentStepIndex: state.plan.length,
    payment: { ...state.payment, outcome: "paid" },
    updatedAt: Date.now(),
  };
}

/**
 * The run with its payment ready to be sent again. With `hints` it goes out at the first try's nonce, so only one of
 * the two can be mined; without, at a fresh one, which the person chose knowing both may arrive. What the first try
 * sent is kept on the payment record.
 */
export function withSendAgain(state: ConsolidationState, hints: RetryHints | undefined): ConsolidationState | null {
  const found = unpaid(state);
  if (!found || !state.payment || paymentPause(state) !== ERROR_CODES.PAYMENT_UNCERTAIN) return null;
  const { step, index } = found;
  const key = bundleKey(step);
  const bundle = state.metadata?.smart?.bundles?.[key];
  const tried = [
    ...(step.attempt?.earlier ?? []).map((entry) => entry.hash),
    ...(step.attempt?.sent ?? []).map((entry) => entry.hash),
    step.transactionHash as Hex | undefined,
    bundle?.transactionHash,
  ].filter((hash): hash is Hex => hash !== undefined);
  const earlierTries = [
    ...(state.payment.earlierTries ?? []),
    { at: Date.now(), hashes: [...new Set(tried)], sameNonce: hints !== undefined },
  ];

  const { [step.id]: _, ...results } = state.results;
  let metadata = state.metadata;
  if (bundle && metadata?.smart?.bundles) {
    const { [key]: _gone, ...bundles } = metadata.smart.bundles;
    metadata = { ...metadata, smart: { ...metadata.smart, bundles } };
  }
  return {
    ...state,
    plan: state.plan.map((planStep, i) =>
      i === index
        ? {
            ...planStep,
            status: "pending" as const,
            error: undefined,
            attempt: undefined,
            transactionHash: undefined,
            retryHints: hints,
          }
        : planStep,
    ),
    results,
    metadata,
    payment: { ...state.payment, earlierTries },
    status: "ready",
    currentStepIndex: index,
    updatedAt: Date.now(),
  };
}

/**
 * Nonce and fees to send the payment again in place of its first try, while that nonce is unused: then only one of
 * the two can be mined. Undefined when it is used or unknown, also for a smart wallet, whose nonce isn't the app's.
 */
export async function firstTryHints(state: ConsolidationState): Promise<RetryHints | undefined> {
  const step = paymentStep(state);
  if (!step) return undefined;
  const holder = step.inputTokens[0].walletAddress;
  if (accountFor(toAccountsMap(state.accounts), holder).kind !== "eoa") return undefined;
  const nonce = step.attempt?.nonce ?? step.retryHints?.nonce;
  if (nonce === undefined) return undefined;
  try {
    const latest = await retryOnRateLimit(() =>
      getPublicClient(step.chainId).getTransactionCount({ address: holder, blockTag: "latest" }),
    );
    if (latest > nonce) return undefined;
  } catch (error) {
    console.warn(`[payment] can't read the nonce of ${holder}`, error);
    return undefined;
  }
  const last = step.attempt?.sent.at(-1);
  // 0 when no fee was saved: the send path takes the higher of this and the current fee.
  return {
    nonce,
    maxFeePerGas: last?.maxFeePerGas ?? step.retryHints?.maxFeePerGas ?? 0n,
    maxPriorityFeePerGas: last?.maxPriorityFeePerGas ?? step.retryHints?.maxPriorityFeePerGas,
  };
}

/**
 * What the holding wallet holds for the paused payment, which a top-up's plan must not spend: the payment's gas, and
 * for a native payment also what the run gathered for it.
 */
export function heldForPayment(state: ConsolidationState): HeldNative[] {
  const step = paymentStep(state);
  if (!step) return [];
  const gas = step.estimatedGas?.gasCostWei ?? 0n;
  const native = isAddressEqual(step.outputToken.token, zeroAddress);
  const gathered = native ? gatheredAmount(step, state.results, state.plan) : 0n;
  return [{ chainId: step.chainId, walletAddress: step.inputTokens[0].walletAddress, wei: gathered + gas }];
}
