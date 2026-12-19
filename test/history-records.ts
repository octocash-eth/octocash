import { type Address, zeroAddress } from "viem";
import { priceKey } from "~/lib/run-record";
import { type ConsolidationState, ERROR_CODES, type TokenAmount, type TransactionStep } from "~/lib/types";
import { makeState, makeStep, makeToken } from "./test-helpers";

// Saved runs as the history page gets them, with the tokens and wallets of the design.

export const WALLET_A = "0x7A3f51C9b2E84d06F19a8bC35De27640fA91C8E2" as Address;
export const WALLET_B = "0x1d94Be07A5c36F82e0D7415aB9f63C28E5074Ba6" as Address;
export const RECIPIENT = "0x9E21c4D7a03B58fE6612dA97C0b3F845e1A6b7D4" as Address;

const OP = 10;
const POLYGON = 137;
const BASE = 8453;
const ARB = 42161;
const USDC = {
  [OP]: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  [POLYGON]: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  [BASE]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
} as Record<number, Address>;
const USDT_OP = "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58" as Address;
const DAI_POLYGON = "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063" as Address;

const units = (amount: number, decimals: number) =>
  BigInt(Math.round(amount * 1e6)) * 10n ** BigInt(decimals) / 1_000_000n;

export const usdc = (amount: number, chainId = BASE, walletAddress = WALLET_A, provenance?: string): TokenAmount =>
  makeToken(USDC[chainId], units(amount, 6), chainId, { walletAddress, provenance });
export const eth = (amount: number): TokenAmount =>
  makeToken(zeroAddress, units(amount, 18), ARB, { walletAddress: WALLET_A, symbol: "ETH", decimals: 18 });
export const usdt = (amount: number): TokenAmount =>
  makeToken(USDT_OP, units(amount, 6), OP, { walletAddress: WALLET_A, symbol: "USDT" });
export const dai = (amount: number): TokenAmount =>
  makeToken(DAI_POLYGON, units(amount, 18), POLYGON, { walletAddress: WALLET_B, symbol: "DAI", decimals: 18 });

export const PRICES: Record<string, number> = {
  [priceKey({ chainId: ARB, token: zeroAddress })]: 3000,
  [priceKey({ chainId: OP, token: zeroAddress })]: 3000,
  [priceKey({ chainId: BASE, token: zeroAddress })]: 3000,
  [priceKey({ chainId: POLYGON, token: zeroAddress })]: 0.5,
  [priceKey({ chainId: OP, token: USDC[OP] })]: 1,
  [priceKey({ chainId: POLYGON, token: USDC[POLYGON] })]: 1,
  [priceKey({ chainId: BASE, token: USDC[BASE] })]: 1,
  [priceKey({ chainId: OP, token: USDT_OP })]: 1,
  [priceKey({ chainId: POLYGON, token: DAI_POLYGON })]: 1,
};

const gas = { gasUnits: 1n, maxFeePerGas: 1n, gasCostWei: 8_000_000_000_000n, nativeSymbol: "ETH" };

/**
 * The steps that turn a token into USDC on Base: a swap there, or from another chain a swap with a bridge, and a claim.
 * `over` is for the first one; the claim goes along with it. What they bring has `id` as its provenance.
 */
export function toBase(
  id: string,
  input: TokenAmount,
  amount: number,
  over: Partial<TransactionStep> = {},
): TransactionStep[] {
  const output = usdc(amount, BASE, WALLET_A, id);
  if (input.chainId === BASE) {
    return [makeStep({ id, type: "swap", inputTokens: [input], outputToken: output, estimatedGas: gas, ...over })];
  }
  const burned = { ...output, provenance: `${id}-burn` };
  const burn = makeStep({
    id: `${id}-burn`,
    type: "route",
    route: { ending: { kind: "burn", destinationChainId: BASE, mintRecipient: WALLET_A }, legs: [] } as never,
    inputTokens: [input],
    outputToken: burned,
    estimatedGas: gas,
    ...over,
  });
  const claimStatus = burn.status === "failed" ? "pending" : burn.status;
  return [
    burn,
    makeStep({
      id,
      type: "claim",
      chainId: BASE,
      inputTokens: [burned],
      outputToken: output,
      estimatedGas: gas,
      status: claimStatus,
    }),
  ];
}

const at = new Date(2026, 11, 17, 10, 42).getTime();

/** 0.5 ETH, 640 USDT, 512.33 DAI and 1,250.42 USDC become 3,899.50 USDC on Base. */
export function consolidation(over: Partial<ConsolidationState> = {}): ConsolidationState {
  const sourceTokens = [eth(0.5), usdt(640), dai(512.33), usdc(1250.42)];
  return makeState({
    id: "consolidation-1",
    sourceTokens,
    destinationToken: usdc(0),
    plan: [
      ...toBase("eth", sourceTokens[0], 1497.85),
      ...toBase("usdt", sourceTokens[1], 639.5),
      ...toBase("dai", sourceTokens[2], 511.73),
    ],
    prices: PRICES,
    destinationIsOwn: true,
    createdAt: at,
    updatedAt: at,
    ...over,
  });
}

const paymentError = (code: string, title: string, missing?: bigint) => ({
  code,
  title,
  message: "",
  recoverable: true,
  timestamp: 1,
  missing,
});

/** Pays 2,000 USDC on Base: 1,250.42 is there, 756.33 comes from USDT. 6.75 stays. */
export function payment(
  outcome: "done" | "paused" | "short" | "not-sent" | "unsure" = "done",
  over: Partial<ConsolidationState> = {},
): ConsolidationState {
  const arrives = outcome === "short" || outcome === "not-sent" ? 700 : 756.33;
  const pay: Partial<TransactionStep> = {
    done: { status: "success" as const },
    paused: { status: "failed" as const, error: paymentError(ERROR_CODES.USER_REJECTED, "Transaction rejected") },
    short: {
      status: "failed" as const,
      error: paymentError(ERROR_CODES.PAYMENT_SHORTFALL, "The payment is short", 49_580_000n),
    },
    "not-sent": {
      status: "skipped" as const,
      error: paymentError(ERROR_CODES.PAYMENT_SHORTFALL, "The payment is short", 49_580_000n),
    },
    unsure: {
      status: "skipped" as const,
      error: paymentError(ERROR_CODES.PAYMENT_UNCERTAIN, "We can't tell if this payment was sent"),
    },
  }[outcome];
  const isPaused = outcome === "paused" || outcome === "short";
  return makeState({
    id: "payment-1",
    kind: "payment",
    status: outcome === "done" ? "completed" : isPaused ? "paused" : "partial",
    sourceTokens: [usdc(1250.42), usdt(757.2)],
    destinationToken: usdc(0),
    payment: {
      recipient: RECIPIENT,
      amount: 2_000_000_000n,
      recipientIsOwn: false,
      ...(outcome === "not-sent" ? { outcome: "not-sent" as const } : {}),
    },
    plan: [
      ...toBase("bridge", usdt(757.2), arrives),
      makeStep({
        id: "pay",
        type: "transfer",
        inputTokens: [usdc(1250.42), usdc(arrives, BASE, WALLET_A, "bridge")],
        outputToken: usdc(2000, BASE, RECIPIENT),
        exactAmount: 2_000_000_000n,
        estimatedGas: gas,
        ...pay,
      }),
    ],
    prices: PRICES,
    destinationIsOwn: true,
    createdAt: at,
    updatedAt: at,
    ...over,
  });
}

/**
 * Pays 2,000 USDC with 1,250.42 that is there and 756.33 from USDT, which is enough. A swap of 10 DAI failed as well, and
 * the person chose "Skip and continue". As the executor saves it, which calls that `partial`.
 */
export function paidWithSkip(over: Partial<ConsolidationState> = {}): ConsolidationState {
  const { results: _, ...state } = payment("done");
  const error = paymentError(ERROR_CODES.SWAP_ROUTE_FAILED, "Swap route unavailable");
  const daiSteps = toBase("dai", dai(10), 9.9, { status: "skipped", error });
  const pay = state.plan[state.plan.length - 1];
  return makeState({
    ...state,
    id: "paid-with-skip",
    status: "partial",
    sourceTokens: [...state.sourceTokens, dai(10)],
    plan: [...daiSteps, ...state.plan.slice(0, -1), { ...pay, uncutOutput: pay.outputToken.amount }],
    payment: { recipient: RECIPIENT, amount: 2_000_000_000n, recipientIsOwn: false, outcome: "paid" },
    ...over,
  });
}

/**
 * 100 USDT from OP to USDC on Base, as the first version saved it: the wait and the claim have no inputs, and there are
 * no prices. `claim` is what became of the claim.
 */
export function firstVersionClaim(
  claim: Partial<TransactionStep>,
  over: Partial<ConsolidationState> = {},
): ConsolidationState {
  const arrives = usdc(100);
  return makeState({
    id: "old-claim",
    status: claim.status === "success" ? "completed" : "paused",
    sourceTokens: [usdt(100)],
    destinationToken: usdc(0),
    plan: [
      makeStep({ id: "bridge", type: "bridge", chainId: OP, inputTokens: [usdt(100)], outputToken: arrives }),
      makeStep({ id: "wait", type: "attestation", chainId: BASE, inputTokens: [] as never, outputToken: arrives }),
      makeStep({ id: "claim", type: "claim", chainId: BASE, inputTokens: [] as never, outputToken: arrives, ...claim }),
    ],
    createdAt: at,
    updatedAt: at,
    ...over,
  });
}

/**
 * The same, with 60 USDT held and 40 from a swap that was skipped: the bridge went on with less than its planned 100,
 * and nobody saved how much came out.
 */
export function firstVersionCutClaim(claim: Partial<TransactionStep>): ConsolidationState {
  const state = firstVersionClaim(claim);
  const [bridge, ...rest] = state.plan;
  const swap = makeStep({
    id: "swap",
    type: "swap",
    status: "skipped",
    chainId: OP,
    inputTokens: [usdc(40, OP)],
    outputToken: { ...usdt(40), provenance: "swap" },
  });
  return {
    ...state,
    sourceTokens: [usdt(60), usdc(40, OP)],
    plan: [swap, { ...bridge, inputTokens: [usdt(60)], uncutOutput: bridge.outputToken.amount }, ...rest],
  };
}

/** `count` finished runs of one token, the first the newest, a day apart. */
export function finishedRuns(count: number): ConsolidationState[] {
  return Array.from({ length: count }, (_, index) =>
    consolidation({
      id: `run-${index + 1}`,
      sourceTokens: [usdt(100 + index)],
      plan: toBase("usdt", usdt(100 + index), 99 + index),
      updatedAt: at - index * 24 * 60 * 60 * 1000,
    }),
  );
}
