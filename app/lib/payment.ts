import { type Address, formatUnits, isAddressEqual, zeroAddress } from "viem";
import { type AccountsMap, accountFor, deployedOn } from "./accounts";
import { SLIPPAGE_LIMIT } from "./delora";
import { shortAmount } from "./short-amount";
import { type ConsolidationState, ERROR_CODES, type StepResult, type TokenAmount, type TransactionStep } from "./types";

/**
 * How far a fresh quote may fall below the planned output, in basis points (the on-chain slippage limit). A swap
 * into a native coin reports its quote as its output, so what it surely brought is the quote minus this.
 */
export const QUOTE_DRIFT_TOLERANCE_BPS = BigInt(Math.round(SLIPPAGE_LIMIT * 10_000));

/** The least a quoted amount can turn out to be. */
export function guaranteedMinimum(amount: bigint): bigint {
  return amount - (amount * QUOTE_DRIFT_TOLERANCE_BPS) / 10_000n;
}

/**
 * The plan can't pay the exact amount: what it gathers falls short by `missing`, in the payment token's units.
 * The amount is never lowered to fit.
 */
export class PaymentShortfallError extends Error {
  constructor(
    readonly missing: bigint,
    readonly token: Pick<TokenAmount, "symbol" | "decimals" | "chainId">,
  ) {
    super(
      `PlanningError: You need ${shortAmount(missing, token.decimals, "up")} ${token.symbol ?? "tokens"} more for this payment.`,
    );
    this.name = "PaymentShortfallError";
  }
}

/** The exact amount, every significant decimal kept (at least two), with commas between thousands: "2,000.00". */
export function formatExactAmount(raw: bigint, decimals: number): string {
  const [whole, fraction = ""] = formatUnits(raw, decimals).split(".");
  const grouped = BigInt(whole).toLocaleString("en-US");
  const shown = fraction.replace(/0+$/, "").padEnd(Math.min(2, decimals), "0");
  return shown ? `${grouped}.${shown}` : grouped;
}

/** For a message: whole numbers without decimals, else two (five for a token worth more than $100). */
export function formatPaymentAmount(raw: bigint, decimals: number, price: number | undefined, round: "up" | "down") {
  const places = price !== undefined && price > 100 ? 5 : 2;
  let value = raw;
  if (decimals > places) {
    const unit = 10n ** BigInt(decimals - places);
    value = round === "up" ? ((raw + unit - 1n) / unit) * unit : (raw / unit) * unit;
  }
  const text = formatUnits(value, decimals);
  const [whole, fraction = ""] = text.split(".");
  const grouped = BigInt(whole).toLocaleString("en-US");
  if (round === "down" && /^0*$/.test(fraction)) return grouped;
  if (places === 5) return fraction.replace(/0+$/, "") ? `${grouped}.${fraction.replace(/0+$/, "")}` : grouped;
  return `${grouped}.${fraction.padEnd(2, "0").slice(0, 2)}`;
}

/** What a transfer sends: the fixed amount of a payment, otherwise everything it takes in. */
export function transferAmount(step: TransactionStep): bigint {
  return step.exactAmount ?? step.inputTokens.reduce((sum, t) => sum + t.amount, 0n);
}

/** A swap (or own route) into a native coin reports the quote as its output, not what surely arrived. */
function quotedNative(producer: TransactionStep | undefined, output: TokenAmount): boolean {
  return (
    producer !== undefined &&
    (producer.type === "swap" || producer.type === "route") &&
    isAddressEqual(output.token, zeroAddress)
  );
}

/**
 * What the run has gathered for `step`: inputs that were there from the start, plus what earlier steps actually
 * delivered. Inputs from steps that didn't succeed count for nothing. Native coins from a swap count at the quote's
 * guaranteed minimum.
 */
export function gatheredAmount(
  step: TransactionStep,
  results: Record<string, StepResult>,
  plan: TransactionStep[],
): bigint {
  const producers = new Map(plan.map((s) => [s.id, s]));
  const counted = new Set<string>();
  let total = 0n;
  for (const input of step.inputTokens) {
    if (input.provenance === undefined) {
      total += input.amount;
      continue;
    }
    if (counted.has(input.provenance)) continue;
    counted.add(input.provenance);
    const result = results[input.provenance];
    const output = result?.status === "success" ? result.actualOutput : undefined;
    if (!output || output.chainId !== step.chainId || !isAddressEqual(output.token, input.token)) continue;
    total += quotedNative(producers.get(input.provenance), output) ? guaranteedMinimum(output.amount) : output.amount;
  }
  return total;
}

/** The step that pays the recipient, when the run is a payment. */
export function paymentStep(state: ConsolidationState): TransactionStep | undefined {
  return state.plan.find((step) => step.exactAmount !== undefined);
}

/** What the payment needs of what was gathered: its amount, and for a native coin the planned fee on top. */
export function paymentNeed(step: TransactionStep): bigint {
  const isNative = isAddressEqual(step.outputToken.token, zeroAddress) && step.execution?.via !== "safe";
  return (step.exactAmount ?? 0n) + (isNative ? (step.estimatedGas?.gasCostWei ?? 0n) : 0n);
}

/**
 * Whether the holding wallet held less than the run gathered for the payment: it paused short although enough arrived
 * (the wallet spent some elsewhere), now or before a top-up. Then nobody knows how much of it is left there.
 */
export function isHeldLess(state: ConsolidationState): boolean {
  if (state.payment?.heldLess) return true;
  const step = paymentStep(state);
  if (!step) return false;
  const error = state.results[step.id]?.error ?? step.error;
  if (error?.code !== ERROR_CODES.PAYMENT_SHORTFALL) return false;
  return gatheredAmount(step, state.results, state.plan) >= paymentNeed(step);
}

/**
 * The connected wallet that gathers the money for a payment: the one holding most of that token on that chain, else
 * the one with most native coin there. Never the recipient and never a Safe; a smart wallet only where it's deployed.
 */
export function chooseHoldingWallet(o: {
  tokens: TokenAmount[];
  connected: readonly Address[];
  accounts?: AccountsMap;
  token: Address;
  chainId: number;
  recipient: Address;
  nativeOf: (w: Address) => bigint;
}): Address | null {
  const candidates = o.connected.filter((wallet, i) => {
    if (o.connected.findIndex((w) => isAddressEqual(w, wallet)) !== i) return false;
    if (isAddressEqual(wallet, o.recipient)) return false;
    const account = accountFor(o.accounts, wallet);
    return account.kind !== "safe" && deployedOn(account, o.chainId);
  });
  if (candidates.length === 0) return null;

  const held = (wallet: Address) =>
    o.tokens
      .filter(
        (t) => t.chainId === o.chainId && isAddressEqual(t.token, o.token) && isAddressEqual(t.walletAddress, wallet),
      )
      .reduce((sum, t) => sum + t.amount, 0n);
  const most = (score: (w: Address) => bigint) =>
    candidates.reduce((best, w) => (score(w) > score(best) ? w : best), candidates[0]);

  const byToken = most(held);
  if (held(byToken) > 0n) return byToken;
  return most(o.nativeOf);
}
