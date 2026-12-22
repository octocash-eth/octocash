import { type Address, type Hex, isAddressEqual, zeroAddress } from "viem";
import { accountFor, controlledOn, type SmartAccount, stepGasPayer, toAccountsMap, toAccountsRecord } from "./accounts";
import { blocksOf, openSends } from "./open-sends";
import { formatPaymentAmount, gatheredAmount, isHeldLess, paymentNeed, paymentStep } from "./payment";
import { needs, type PickerTarget, pickTokens, toPickerTokens } from "./payment-picker";
import { type HeldNative, planConsolidation } from "./planning";
import { involvedTokens, priceKey } from "./run-record";
import { assertOneScope, holdersForScope, holderWord, runScope } from "./run-scope";
import { bundleKey } from "./step-sends";
import { getTokenId } from "./tokens";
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

/** Whether a token may go into a payment: of the money that pays it, where the person controls it, and not the payee's. */
function mayPay(t: TokenAmount, state: ConsolidationState): boolean {
  const accounts = toAccountsMap(state.accounts);
  return (
    holdersForScope([t.walletAddress], accounts, runScope(state)).length > 0 &&
    controlledOn(accountFor(accounts, t.walletAddress), t.chainId) &&
    !(state.payment && isAddressEqual(t.walletAddress, state.payment.recipient))
  );
}

/**
 * What to add to a payment that isn't started yet and that the quotes of now leave `missing` short: the next token the
 * picker would use, or the next ones when none covers it alone. Only what the payment doesn't use yet, and nothing of
 * the tokens in `fixed`, whose amount the person chose. Empty when it isn't enough together.
 */
export function suggestMore(
  state: ConsolidationState,
  missing: bigint,
  tokens: TokenAmount[],
  usdOf: (t: TokenAmount) => number | undefined,
  reserveOf: (chainId: number) => bigint | undefined,
  fixed: ReadonlySet<string> = new Set(),
): TokenAmount[] {
  const { token, chainId, decimals } = state.destinationToken;
  const unitUsd = usdOf({ ...state.destinationToken, amount: 10n ** BigInt(decimals) });
  if (missing <= 0n || unitUsd === undefined || !(unitUsd > 0)) return [];
  const target: PickerTarget = { raw: missing, decimals, price: unitUsd };
  const scope = runScope(state);
  const payer = scope.kind === "safe" ? accountFor(toAccountsMap(state.accounts), scope.safe) : undefined;
  const hasCosigners =
    payer?.kind === "safe" && Object.values(payer.deployments).some((d) => d.controlled && d.threshold > 1);

  const used = new Map<string, bigint>();
  for (const source of state.sourceTokens) {
    const id = getTokenId(source);
    used.set(id, (used.get(id) ?? 0n) + source.amount);
  }
  const spare = new Map<string, TokenAmount>();
  for (const t of tokens) {
    const id = getTokenId(t);
    const amount = t.amount - (used.get(id) ?? 0n);
    if (amount > 0n && !fixed.has(id) && mayPay(t, state)) spare.set(id, { ...t, amount });
  }
  const picker = [...spare].flatMap(([id, t]) =>
    toPickerTokens([t], { token, chainId, hasCosigners }, usdOf, scope.kind === "safe" ? () => 0n : reserveOf).map(
      (p) => ({ ...p, id }),
    ),
  );
  // One more token is one more thing to swap, so one that is enough alone comes first.
  const alone = picker.filter((t) => needs(t, missing, target) <= t.spendable);
  const { amounts, missing: left } = pickTokens(alone.length > 0 ? alone : picker, target);
  if (left > 0n) return [];
  return [...amounts].map(([id, amount]) => ({ ...(spare.get(id) as TokenAmount), amount }));
}

/**
 * The cheapest single token that covers what the payment lacks, counted as the picker counts it (1% margin on
 * anything that has to be swapped or bridged), or null when none does. `tokens` are fresh balances. What the run
 * already gathered in the holding wallet isn't offered again. A Safe's payment only gets that Safe's tokens, an
 * account's payment never a Safe's. Native coins only count above `reserveOf` (without it, not at all), except in a
 * Safe, which pays no fees.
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

  const scope = runScope(state);
  const gathered = gatheredAmount(step, state.results, state.plan);
  const offered: { original: TokenAmount; spare: TokenAmount }[] = [];
  for (const t of tokens) {
    if (!mayPay(t, state)) continue;
    // The holding wallet's own balance holds what was gathered: only what is above that is spare.
    const amount = sameHolding(t, step) ? t.amount - gathered : t.amount;
    if (amount > 0n) offered.push({ original: t, spare: { ...t, amount } });
  }

  const picker = toPickerTokens(
    offered.map((o) => o.spare),
    { token, chainId },
    usdOf,
    scope.kind === "safe" ? () => 0n : reserveOf,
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
 * tried again; what it may have sent before stays on it, so the executor still settles that first. Refuses a source
 * outside the run's scope.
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
  assertOneScope([source], toAccountsMap(state.accounts), runScope(state));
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
  if ((state.payment?.earlierTries?.length ?? 0) > 0) return true;
  const request = state.metadata?.safe?.proposals?.[step.execution?.batchId ?? step.id];
  if (request?.outcome) return false; // the chain showed that it paid nothing, and never can
  if (step.retryHints) return true;
  const failed = new Set(step.attempt?.reverted ?? []);
  if (step.transactionHash && !failed.has(step.transactionHash as Hex)) return true;
  const { attempt } = step;
  if (attempt) {
    if (attempt.open || attempt.unanswered || (attempt.earlier?.length ?? 0) > 0) return true;
    if (attempt.sent.length === 0) return true; // asked, and no answer was kept
    if (attempt.sent.some((entry) => !entry.cancelled && !failed.has(entry.hash))) return true;
  }
  return state.metadata?.smart?.bundles?.[bundleKey(step)] !== undefined || request !== undefined;
}

/**
 * The run ended without paying, after too little arrived, or after its request in a Safe was certainly replaced or
 * failed: nothing that is left runs, and it can't be resumed. Null otherwise: a run paused before its payment may still
 * have money on its way (a bridge without its claim). With `isPlaceUnknown` nothing says that the money is still there.
 */
export function withKeptMoney(state: ConsolidationState, isPlaceUnknown = false): ConsolidationState | null {
  const found = unpaid(state);
  const pause = paymentPause(state);
  if (!pause || !found || !state.payment || paymentMayBeOut(state)) return null;
  const { execution } = found.step;
  const isOver = execution?.via === "safe" && state.metadata?.safe?.proposals?.[execution.batchId]?.outcome;
  if (pause !== ERROR_CODES.PAYMENT_SHORTFALL && !isOver) return null;
  const results: Record<string, StepResult> = { ...state.results };
  const plan = state.plan.map((step) => {
    if (step.status !== "pending" && step.id !== found.step.id) return step;
    results[step.id] = {
      stepId: step.id,
      chainId: step.chainId,
      status: "skipped",
      skipReason:
        step.id !== found.step.id
          ? "The run ended"
          : isPlaceUnknown
            ? "This request sent nothing"
            : `Not sent: the money stays in your ${holderWord(state, found.step.inputTokens[0].walletAddress)}`,
    };
    return { ...step, status: "skipped" as const };
  });
  return {
    ...state,
    plan,
    results,
    status: "partial",
    currentStepIndex: state.plan.length,
    payment: {
      ...state.payment,
      outcome: "not-sent",
      ...(isHeldLess(state) ? { heldLess: true as const } : {}),
      ...(isPlaceUnknown ? { placeUnknown: true as const } : {}),
    },
    updatedAt: Date.now(),
  };
}

/**
 * The run ended because the same payment had arrived already, from another run: nothing more is sent, and what was
 * gathered for it stays. When a try of this run may still go through as well, it isn't "not sent". Null unless the
 * payment paused for that.
 */
export function withAlreadyPaid(state: ConsolidationState): ConsolidationState | null {
  const found = unpaid(state);
  if (!found || !state.payment || !paymentPause(state)) return null;
  const { paidBefore } = state.results[found.step.id]?.error ?? found.step.error ?? {};
  if (!paidBefore || paidBefore.length === 0) return null;
  const skipped = {
    stepId: found.step.id,
    chainId: found.step.chainId,
    status: "skipped" as const,
    skipReason: "Not sent: the same payment had arrived already",
  };
  return {
    ...state,
    plan: state.plan.map((step) => (step.id === found.step.id ? { ...step, status: "skipped" as const } : step)),
    results: { ...state.results, [found.step.id]: skipped },
    status: "partial",
    currentStepIndex: state.plan.length,
    payment: {
      ...state.payment,
      paidBefore,
      ...(paymentMayBeOut(state) ? {} : { outcome: "not-sent" as const }),
      ...(isHeldLess(state) ? { heldLess: true as const } : {}),
    },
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
  const minedIn = blocksOf(state.id, step.id, hash);
  const results: Record<string, StepResult> = {
    ...state.results,
    [step.id]: {
      stepId: step.id,
      status: "success",
      chainId: step.chainId,
      transactionHash: hash,
      actualOutput: { ...step.outputToken, amount, provenance: step.id },
      ...(minedIn ? { minedIn } : {}),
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
 * The run with its payment ready to be sent again, which the person chose knowing that both may arrive. What the first
 * try sent is kept on the payment record. The gate asks the wallet to replace it where it can (send-gate.ts).
 */
export function withSendAgain(state: ConsolidationState): ConsolidationState | null {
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
  // Stopped before anything was asked for: then this is still about what the list has of this step.
  const isUnasked = !step.attempt && !bundle && tried.length === 0;
  const isListed =
    step.attempt?.isListed ||
    bundle?.isListed ||
    (isUnasked &&
      (step.isListed || openSends().some((send) => send.runId === state.id && send.stepIds.includes(step.id))));
  const earlierTries = [
    ...(state.payment.earlierTries ?? []),
    {
      at: Date.now(),
      hashes: [...new Set(tried)],
      sameNonce: false,
      ...(isListed ? { isListed: true as const } : {}),
    },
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
            retryHints: undefined,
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
 * What is held for the paused payment, which a top-up's plan must not spend: the payment's gas, and for a native
 * payment also what the run gathered for it. Both are in the holding wallet, unless that is a Safe: then an account
 * pays the gas.
 */
export function heldForPayment(state: ConsolidationState): HeldNative[] {
  const step = paymentStep(state);
  if (!step) return [];
  const gas = step.estimatedGas?.gasCostWei ?? 0n;
  const native = isAddressEqual(step.outputToken.token, zeroAddress);
  const gathered = native ? gatheredAmount(step, state.results, state.plan) : 0n;
  const { chainId } = step;
  const holding = step.inputTokens[0].walletAddress;
  const gasPayer = stepGasPayer(step, toAccountsMap(state.accounts));
  if (isAddressEqual(gasPayer, holding)) return [{ chainId, walletAddress: holding, wei: gathered + gas }];
  return [
    ...(gathered > 0n ? [{ chainId, walletAddress: holding, wei: gathered }] : []),
    { chainId, walletAddress: gasPayer, wei: gas },
  ];
}

/**
 * The run with the smart wallets in `detected` that its saved accounts don't have yet, like one connected since it was
 * planned. Without them they count as plain accounts. What was saved stays.
 */
export function withSmartAccounts(state: ConsolidationState, detected: readonly SmartAccount[]): ConsolidationState {
  const accounts = new Map(toAccountsMap(state.accounts));
  const added = detected.filter((account) => !accounts.has(account.address.toLowerCase()));
  if (added.length === 0) return state;
  for (const account of added) accounts.set(account.address.toLowerCase(), account);
  return { ...state, accounts: toAccountsRecord(accounts) };
}

/**
 * Plans `source` alone into the holding wallet. `connected` are the wallets of now; the run's Safe joins them, because
 * a Safe is never connected itself.
 */
export function planTopUp(
  state: ConsolidationState,
  source: TokenAmount,
  connected: readonly Address[],
): Promise<TransactionStep[]> {
  const scope = runScope(state);
  return planConsolidation(
    [source],
    state.destinationToken,
    scope.kind === "safe" ? [...connected, scope.safe] : connected,
    undefined,
    toAccountsMap(state.accounts),
    undefined,
    undefined,
    undefined,
    heldForPayment(state),
  );
}
