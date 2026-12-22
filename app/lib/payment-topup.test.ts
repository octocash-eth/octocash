import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type HttpTransport,
  type WalletClient,
  zeroAddress,
} from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { consumeGenerator, makeToken, WALLET } from "../../test/test-helpers";
import type { ConsolidationState, TokenAmount, TransactionStep } from "./types";

// For the run through the executor, as in execution.test.ts: CCTP and the wallet are mocked.
vi.mock("./delora", async () => {
  const actual = await vi.importActual<typeof import("./delora")>("./delora");
  return { ...actual, executeDeloraSwap: vi.fn(), getSwapQuote: vi.fn(), buildDeloraCalls: vi.fn() };
});
vi.mock("./cctp");
vi.mock("./omnibridge");
vi.mock("./send-calls", async () => {
  const actual = await vi.importActual<typeof import("./send-calls")>("./send-calls");
  return { ...actual, prepareSendCalls: vi.fn() };
});
vi.mock("./gas-refuel");
vi.mock("viem/actions", () => ({
  estimateGas: vi.fn().mockResolvedValue(100000n),
  getTransactionCount: vi.fn(),
  waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success" }),
}));
vi.mock("./public-client", () => ({
  getPublicClient: vi.fn(() => ({ readContract: vi.fn().mockResolvedValue(2n ** 128n) })),
  retryOnRateLimit: vi.fn(<T>(fn: () => Promise<T>) => fn()),
}));
vi.mock("./gas", () => ({ getNativeBalance: vi.fn().mockResolvedValue(2n ** 128n) }));

import { type Attestation, executeCCTPBurn, executeCCTPMint, retrieveAttestations } from "./cctp";
import { executeConsolidationPlan } from "./execution";
import {
  heldForPayment,
  insertTopUp,
  missingAfterTopUp,
  suggestMore,
  suggestTopUp,
  withAlreadyPaid,
  withKeptMoney,
} from "./payment-topup";
import { prepareSendCalls } from "./send-calls";
import { getTokenId } from "./tokens";

const ARBITRUM = 42161;
const OPTIMISM = 10;
const BASE = 8453;
const USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" as Address;
const USDC_OP = "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85" as Address;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const USDT_OP = "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58" as Address;
const WETH_ARB = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1" as Address;
const RECIPIENT = "0x9e21aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab7d4" as Address;
const SAFE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const OTHER_SAFE = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
const EXECUTOR = "0x4444444444444444444444444444444444444444" as Address;

const safeOn = (address: Address) => ({
  kind: "safe" as const,
  address,
  ownerAddress: WALLET,
  deployments: Object.fromEntries(
    [ARBITRUM, OPTIMISM, BASE].map((chainId) => [
      chainId,
      { chainId, owners: [WALLET], threshold: 2, nonce: 0, version: "1.4.1", controlled: chainId !== BASE },
    ]),
  ),
  fetchedAt: 0,
});
const SAFES = { [SAFE]: safeOn(SAFE), [OTHER_SAFE]: safeOn(OTHER_SAFE) };

const usdc = (amount: bigint, options: { provenance?: string; walletAddress?: Address } = {}) =>
  makeToken(USDC_ARB, amount, ARBITRUM, options);

/** USD prices per whole token, by address. */
const PRICES: Record<string, number> = {
  [USDC_ARB.toLowerCase()]: 1,
  [USDC_OP.toLowerCase()]: 1,
  [USDC_BASE.toLowerCase()]: 1,
  [USDT_OP.toLowerCase()]: 1,
  [WETH_ARB.toLowerCase()]: 3000,
};
const priceFor = (t: { token: Address }) => PRICES[t.token.toLowerCase()];
const usdOf = (t: TokenAmount) => {
  const price = priceFor(t);
  return price === undefined ? undefined : (price * Number(t.amount)) / 10 ** t.decimals;
};

const shortfall = (missing: bigint) => ({
  code: "PAYMENT_SHORTFALL",
  title: "Payment paused",
  message: "",
  missing,
  recoverable: true,
  timestamp: 1,
});

/**
 * Pays 500 USDC on Arbitrum. A swap brought 196.80 USDC into the holding wallet, where 300 were already: 3.20 short.
 */
function pausedShort(overrides: Partial<ConsolidationState> = {}): ConsolidationState {
  const swap: TransactionStep = {
    id: "step-1",
    type: "swap",
    status: "success",
    chainId: ARBITRUM,
    inputTokens: [makeToken(WETH_ARB, 10n ** 17n, ARBITRUM, { symbol: "WETH", decimals: 18 })],
    outputToken: usdc(196_800000n, { provenance: "step-1" }),
  };
  const pay: TransactionStep = {
    id: "step-2",
    type: "transfer",
    status: "failed",
    chainId: ARBITRUM,
    inputTokens: [usdc(300_000000n), usdc(196_800000n, { provenance: "step-1" })],
    outputToken: usdc(500_000000n, { walletAddress: RECIPIENT, provenance: "step-2" }),
    exactAmount: 500_000000n,
    error: shortfall(3_200000n),
  };
  return {
    id: "run-1",
    kind: "payment",
    plan: [swap, pay],
    currentStepIndex: 1,
    status: "paused",
    results: {
      "step-1": { stepId: "step-1", status: "success", chainId: ARBITRUM, actualOutput: swap.outputToken },
      "step-2": { stepId: "step-2", status: "failed", chainId: ARBITRUM, error: shortfall(3_200000n) },
    },
    sourceTokens: [swap.inputTokens[0], usdc(300_000000n)],
    destinationToken: { ...usdc(0n) },
    payment: { recipient: RECIPIENT, amount: 500_000000n },
    prices: { [`${ARBITRUM}:${USDC_ARB.toLowerCase()}`]: 1 },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

/** What planning gives for USDT on OP Mainnet into the holding wallet: swap, bridge, attestation, claim. */
function plannedFromOptimism(amount = 3_240000n): TransactionStep[] {
  const execution = { via: "smart" as const, smartAddress: WALLET, atomic: true, batchId: "batch-1" };
  return [
    {
      id: "step-1",
      type: "swap",
      status: "pending",
      chainId: OPTIMISM,
      inputTokens: [makeToken(USDT_OP, amount, OPTIMISM, { symbol: "USDT" })],
      outputToken: makeToken(USDC_OP, amount, OPTIMISM, { provenance: "step-1" }),
      execution,
    },
    {
      id: "step-2",
      type: "bridge",
      status: "pending",
      chainId: OPTIMISM,
      inputTokens: [makeToken(USDC_OP, amount, OPTIMISM, { provenance: "step-1" })],
      outputToken: makeToken(USDC_ARB, amount, ARBITRUM, { provenance: "step-2" }),
      execution,
    },
    {
      id: "step-3",
      type: "attestation",
      status: "pending",
      chainId: ARBITRUM,
      inputTokens: [makeToken(USDC_ARB, amount, ARBITRUM, { provenance: "step-2" })],
      outputToken: makeToken(USDC_ARB, amount, ARBITRUM, { provenance: "step-3" }),
    },
    {
      id: "step-4",
      type: "claim",
      status: "pending",
      chainId: ARBITRUM,
      inputTokens: [makeToken(USDC_ARB, amount, ARBITRUM, { provenance: "step-3" })],
      outputToken: makeToken(USDC_ARB, amount, ARBITRUM, { provenance: "step-4" }),
    },
  ];
}

describe("suggestMore", () => {
  /** 300 USDC on Arbitrum and 0.1 WETH pay 500; the quotes leave it short. Nothing is planned or sent. */
  const review = (over: Partial<ConsolidationState> = {}) =>
    pausedShort({ status: "planning", plan: [], results: {}, ...over });
  const usdt = (amount: bigint) => makeToken(USDT_OP, amount, OPTIMISM, { symbol: "USDT" });

  test("what is left of a token that already pays comes first, without what is used", () => {
    expect(suggestMore(review(), 3_200000n, [usdt(50_000000n), usdc(310_000000n)], usdOf, () => undefined)).toEqual([
      usdc(3_200000n),
    ]);
    // All of it is used already.
    expect(suggestMore(review(), 3_200000n, [usdt(50_000000n), usdc(300_000000n)], usdOf, () => undefined)).toEqual([
      usdt(3_232000n), // 3.20 and 1%
    ]);
  });

  test("one that is enough alone, or else several in the picker's order, or nothing", () => {
    const base = makeToken(USDC_BASE, 2_000000n, BASE);
    expect(suggestMore(review(), 3_200000n, [base, usdt(50_000000n)], usdOf, () => undefined)).toEqual([
      usdt(3_232000n),
    ]);
    const both = suggestMore(review(), 3_200000n, [usdt(3_000000n), base], usdOf, () => undefined);
    expect(both.map(({ symbol, chainId }) => [symbol, chainId])).toEqual([
      ["USDC", BASE],
      ["USDT", OPTIMISM],
    ]);
    expect(both[0].amount).toBe(2_000000n);
    expect(suggestMore(review(), 3_200000n, [base], usdOf, () => undefined)).toEqual([]);
  });

  test("never a token whose amount the person chose, the recipient's or a Safe's", () => {
    const accounts = {
      [SAFE]: { kind: "safe" as const, address: SAFE, ownerAddress: WALLET, deployments: {}, fetchedAt: 0 },
    };
    const tokens = [usdc(50_000000n, { walletAddress: SAFE }), usdc(50_000000n, { walletAddress: RECIPIENT })];
    expect(suggestMore(review({ accounts }), 3_200000n, tokens, usdOf, () => undefined)).toEqual([]);
    const chosen = usdt(50_000000n);
    const fixed = new Set([getTokenId(chosen)]);
    expect(suggestMore(review(), 3_200000n, [chosen], usdOf, () => undefined, fixed)).toEqual([]);
  });

  test("a native coin only above what its network's fees need", () => {
    const eth = makeToken(zeroAddress, 10n ** 16n, OPTIMISM, { symbol: "ETH", decimals: 18 });
    const priced = (t: TokenAmount) => (t.symbol === "ETH" ? (Number(t.amount) / 1e18) * 2000 : usdOf(t));
    const reserve = (wei: bigint) => suggestMore(review(), 3_200000n, [eth], priced, () => wei);
    expect(reserve(10n ** 15n)).toHaveLength(1);
    expect(reserve(9n * 10n ** 15n)).toEqual([]);
  });
});

describe("suggestTopUp", () => {
  test("suggests the cheapest single token that covers it, with margin; null if none", () => {
    const usdt = makeToken(USDT_OP, 10_000000n, OPTIMISM, { symbol: "USDT" });
    const tooLittleUsdc = makeToken(USDC_BASE, 3_000000n, BASE);
    const weth = makeToken(WETH_ARB, 10n ** 18n, ARBITRUM, { symbol: "WETH", decimals: 18 });
    const unpriced = makeToken("0x1111111111111111111111111111111111111111", 10n ** 24n, ARBITRUM, {
      symbol: "JUNK",
      decimals: 18,
    });

    // USDC on Base comes first, but 3 don't cover 3.20 and its margin. USDT is another dollar: before WETH.
    expect(suggestTopUp(pausedShort(), [weth, tooLittleUsdc, usdt, unpriced], usdOf)).toEqual({
      token: usdt,
      amount: 3_232000n, // 3.20 and 1%
    });

    // Enough USDC on Base: that is cheaper still.
    const enoughUsdc = makeToken(USDC_BASE, 4_000000n, BASE);
    expect(suggestTopUp(pausedShort(), [usdt, enoughUsdc], usdOf)).toEqual({ token: enoughUsdc, amount: 3_232000n });

    // None covers it alone.
    expect(suggestTopUp(pausedShort(), [tooLittleUsdc, makeToken(USDT_OP, 3_000000n, OPTIMISM)], usdOf)).toBeNull();
    // Nothing is short.
    expect(suggestTopUp(pausedShort({ status: "completed" }), [usdt], usdOf)).toBeNull();
  });

  test("what the run already gathered isn't offered again", () => {
    // The holding wallet holds the 496.80 gathered and 2 more: that isn't enough, and the 496.80 aren't offered.
    const holding = usdc(498_800000n);
    expect(suggestTopUp(pausedShort(), [holding], usdOf)).toBeNull();

    // With 5 more, those are: no margin, nothing to swap.
    const more = usdc(501_800000n);
    expect(suggestTopUp(pausedShort(), [more], usdOf)).toEqual({ token: more, amount: 3_200000n });

    // A Safe, and the recipient's own wallet, never are.
    const accounts = {
      [SAFE]: { kind: "safe" as const, address: SAFE, ownerAddress: WALLET, deployments: {}, fetchedAt: 0 },
    };
    const inSafe = usdc(1000_000000n, { walletAddress: SAFE });
    const atRecipient = usdc(1000_000000n, { walletAddress: RECIPIENT });
    expect(suggestTopUp(pausedShort({ accounts }), [inSafe, atRecipient], usdOf)).toBeNull();
  });
});

/** The same payment from a Safe: it gathered in the Safe and pays from there. */
function pausedInSafe(overrides: Partial<ConsolidationState> = {}): ConsolidationState {
  const state = pausedShort({ accounts: SAFES, ...overrides });
  const inSafe = (t: TokenAmount): TokenAmount => (t.walletAddress === WALLET ? { ...t, walletAddress: SAFE } : t);
  const execution = {
    via: "safe" as const,
    safeAddress: SAFE,
    ownerAddress: WALLET,
    threshold: 2,
    safeVersion: "1.4.1",
  };
  return {
    ...state,
    plan: state.plan.map((step) => ({
      ...step,
      inputTokens: step.inputTokens.map(inSafe) as TransactionStep["inputTokens"],
      outputToken: inSafe(step.outputToken),
      execution: { ...execution, batchId: `safe-batch-${step.id}` },
    })),
    results: {
      ...state.results,
      "step-1": { ...state.results["step-1"], actualOutput: inSafe(state.plan[0].outputToken) },
    },
    sourceTokens: state.sourceTokens.map(inSafe),
    destinationToken: { ...state.destinationToken, walletAddress: SAFE },
  };
}

describe("a top-up stays in the run's scope", () => {
  const usdtIn = (walletAddress: Address, amount = 10_000000n) =>
    makeToken(USDT_OP, amount, OPTIMISM, { symbol: "USDT", walletAddress });

  test("a Safe's payment only offers tokens of that same Safe, where it can sign", () => {
    const all = [usdtIn(WALLET), usdtIn(OTHER_SAFE)];
    expect(suggestTopUp(pausedInSafe(), all, usdOf)).toBeNull();
    expect(suggestTopUp(pausedInSafe(), [...all, usdtIn(SAFE)], usdOf)).toEqual({
      token: usdtIn(SAFE),
      amount: 3_232000n,
    });
    // It is on Base too, but with other owners.
    const onBase = makeToken(USDC_BASE, 10_000000n, BASE, { walletAddress: SAFE });
    expect(suggestTopUp(pausedInSafe(), [onBase], usdOf)).toBeNull();
    // What it gathered isn't offered again.
    expect(suggestTopUp(pausedInSafe(), [usdc(498_800000n, { walletAddress: SAFE })], usdOf)).toBeNull();
  });

  test("a Safe's native coin is offered in full: it pays no fees", () => {
    const ETH = "0x0000000000000000000000000000000000000000" as Address;
    const eth = (walletAddress: Address) =>
      makeToken(ETH, 2n * 10n ** 15n, ARBITRUM, { symbol: "ETH", decimals: 18, walletAddress });
    const priced = (t: TokenAmount) => (t.token === ETH ? (3000 * Number(t.amount)) / 1e18 : usdOf(t));
    // 0.002 ETH is worth $6, and all of it is under what fees would need.
    const reserve = () => 10n ** 16n;
    expect(suggestTopUp(pausedShort(), [eth(WALLET)], priced, reserve)).toBeNull();
    expect(suggestTopUp(pausedInSafe(), [eth(SAFE)], priced, reserve)?.token).toEqual(eth(SAFE));
    // Also while the fees can't be read.
    expect(suggestTopUp(pausedInSafe(), [eth(SAFE)], priced)?.token).toEqual(eth(SAFE));
  });

  test("insertTopUp refuses a token from outside it", () => {
    for (const wallet of [WALLET, OTHER_SAFE]) {
      expect(() => insertTopUp(pausedInSafe(), plannedFromOptimism(), usdtIn(wallet))).toThrow(
        /only use tokens in Safe/,
      );
    }
    expect(() => insertTopUp(pausedShort({ accounts: SAFES }), plannedFromOptimism(), usdtIn(SAFE))).toThrow(
      /not in a Safe/,
    );
    const next = insertTopUp(pausedInSafe(), [], usdc(3_200000n, { walletAddress: SAFE }));
    expect(missingAfterTopUp(next)).toBe(0n);
    expect(next.plan[1].inputTokens.every((t) => t.walletAddress === SAFE)).toBe(true);
  });

  test("heldForPayment: the Safe keeps what was gathered, and whoever pays its fees keeps the gas", () => {
    const fee = { gasUnits: 21_000n, maxFeePerGas: 10n, gasCostWei: 210_000n, nativeSymbol: "ETH" };
    const state = pausedInSafe();
    state.plan[1] = { ...state.plan[1], estimatedGas: fee };
    expect(heldForPayment(state)).toEqual([{ chainId: ARBITRUM, walletAddress: WALLET, wei: 210_000n }]);

    const eth = (walletAddress: Address) =>
      makeToken("0x0000000000000000000000000000000000000000", 10n ** 18n, ARBITRUM, {
        symbol: "ETH",
        decimals: 18,
        walletAddress,
      });
    const execution = { ...state.plan[1].execution, executorAddress: EXECUTOR } as TransactionStep["execution"];
    state.plan[1] = { ...state.plan[1], inputTokens: [eth(SAFE)], outputToken: eth(RECIPIENT), execution };
    expect(heldForPayment(state)).toEqual([
      { chainId: ARBITRUM, walletAddress: SAFE, wei: 10n ** 18n },
      { chainId: ARBITRUM, walletAddress: EXECUTOR, wei: 210_000n },
    ]);
  });
});

describe("insertTopUp", () => {
  const source = makeToken(USDT_OP, 3_240000n, OPTIMISM, { symbol: "USDT" });

  test("new steps go before the payment, with new ids, provenance and batch ids", () => {
    const once = insertTopUp(pausedShort(), plannedFromOptimism(), source);

    expect(once.plan.map((step) => step.id)).toEqual([
      "step-1",
      "topup-1-step-1",
      "topup-1-step-2",
      "topup-1-step-3",
      "topup-1-step-4",
      "step-2",
    ]);
    expect(once.plan.slice(1, 5).map((step) => step.inputTokens.map((t) => t.provenance))).toEqual([
      [undefined],
      ["topup-1-step-1"],
      ["topup-1-step-2"],
      ["topup-1-step-3"],
    ]);
    expect(once.plan.slice(1, 5).map((step) => step.outputToken.provenance)).toEqual([
      "topup-1-step-1",
      "topup-1-step-2",
      "topup-1-step-3",
      "topup-1-step-4",
    ]);
    expect(once.plan.slice(1, 3).map((step) => step.execution?.batchId)).toEqual([
      "topup-1-batch-1",
      "topup-1-batch-1",
    ]);
    expect(once).toMatchObject({ status: "ready", currentStepIndex: 1 });

    // The second time, after the first top-up's steps ran.
    const ran: ConsolidationState = { ...once, status: "paused" };
    const payment = ran.plan[5];
    ran.plan = [...ran.plan.slice(0, 5).map((step) => ({ ...step, status: "success" as const })), payment];
    ran.plan[5] = { ...payment, status: "failed", error: shortfall(1_000000n) };
    ran.results = {
      ...ran.results,
      "step-2": { stepId: "step-2", status: "failed", chainId: ARBITRUM, error: shortfall(1_000000n) },
    };
    const twice = insertTopUp(ran, plannedFromOptimism(1_010000n), source);
    expect(twice.plan.map((step) => step.id).slice(5)).toEqual([
      "topup-2-step-1",
      "topup-2-step-2",
      "topup-2-step-3",
      "topup-2-step-4",
      "step-2",
    ]);
    expect(twice.plan[6].inputTokens[0].provenance).toBe("topup-2-step-1");
    expect(twice.plan[5].execution?.batchId).toBe("topup-2-batch-1");
    expect(twice.currentStepIndex).toBe(5);
  });

  test("the payment gets the new output as an extra input, and the same exactAmount", () => {
    const next = insertTopUp(pausedShort(), plannedFromOptimism(), source);
    const payment = next.plan[5];

    expect(payment.exactAmount).toBe(500_000000n);
    expect(payment.outputToken.amount).toBe(500_000000n);
    expect(payment.inputTokens).toEqual([
      usdc(300_000000n),
      usdc(196_800000n, { provenance: "step-1" }),
      usdc(3_240000n, { provenance: "topup-1-step-4" }),
    ]);
    // Ready to be tried again; nothing else changed.
    expect(payment).toMatchObject({ status: "pending", error: undefined });
    expect(next.results["step-2"]).toBeUndefined();
    expect(next.results["step-1"]).toEqual(pausedShort().results["step-1"]);
    expect(next.payment).toEqual(pausedShort().payment);
  });

  test("the added source appears in sourceTokens and prices", () => {
    const next = insertTopUp(pausedShort(), plannedFromOptimism(), source, priceFor);

    expect(next.sourceTokens).toEqual([...pausedShort().sourceTokens, source]);
    expect(next.prices).toMatchObject({
      [`${OPTIMISM}:${USDT_OP.toLowerCase()}`]: 1,
      [`${OPTIMISM}:${USDC_OP.toLowerCase()}`]: 1,
    });
    // The prices of the start stay.
    expect(insertTopUp(pausedShort(), plannedFromOptimism(), source, () => 2).prices).toMatchObject({
      [`${ARBITRUM}:${USDC_ARB.toLowerCase()}`]: 1,
    });
  });

  test("a spare amount already in the holding wallet adds an input and no step", () => {
    const spare = { ...usdc(3_200000n), token: USDC_ARB.toLowerCase() as Address };
    const next = insertTopUp(pausedShort(), [], spare);

    expect(next.plan.map((step) => step.id)).toEqual(["step-1", "step-2"]);
    // Written as the transfer compares it.
    expect(next.plan[1].inputTokens.at(-1)).toEqual(usdc(3_200000n));
    expect(next.plan[1].exactAmount).toBe(500_000000n);
    expect(next.currentStepIndex).toBe(1);

    // A token elsewhere can't be added without steps.
    expect(() => insertTopUp(pausedShort(), [], source)).toThrow();
  });

  test("a wallet that held less than was gathered is remembered, also once the pause's error is gone", () => {
    const spare = usdc(3_200000n);
    // Too little arrived: nothing to remember.
    expect(insertTopUp(pausedShort(), [], spare).payment?.heldLess).toBeUndefined();
    expect(withKeptMoney(pausedShort())?.payment?.heldLess).toBeUndefined();

    // Enough arrived (200 instead of 196.80), but the wallet holds less.
    const arrived = usdc(200_000000n, { provenance: "step-1" });
    const live = pausedShort();
    live.plan[0] = { ...live.plan[0], outputToken: arrived };
    live.results["step-1"] = { ...live.results["step-1"], actualOutput: arrived };
    live.plan[1] = { ...live.plan[1], inputTokens: [usdc(300_000000n), arrived] };
    expect(insertTopUp(live, [], spare).payment?.heldLess).toBe(true);
    expect(withKeptMoney(live)?.payment?.heldLess).toBe(true);
  });
});

describe("withAlreadyPaid", () => {
  test("a payment that paused for another reason isn't closed as paid", () => {
    expect(withKeptMoney(pausedShort())).not.toBeNull();
    expect(withAlreadyPaid(pausedShort())).toBeNull();
  });

  test.each([
    [undefined, "not-sent"],
    [[{ at: 1, hashes: [`0x${"1".repeat(64)}` as Hex], sameNonce: false }], undefined],
  ])("it only counts as not sent when no try of this run can arrive (tries: %j)", (earlierTries, outcome) => {
    const paidBefore = [
      { id: "a", hash: `0x${"2".repeat(64)}` as Hex, chainId: ARBITRUM, from: WALLET, isLanded: true },
    ];
    const error = { ...shortfall(0n), code: "EARLIER_SEND_LANDED" as const, paidBefore };
    const state = pausedShort();
    state.plan[1] = { ...state.plan[1], error };
    state.results["step-2"] = { ...state.results["step-2"], error };
    const payment = { ...state.payment, recipient: RECIPIENT, amount: 500_000000n, earlierTries };
    const closed = withAlreadyPaid({ ...state, payment });
    expect(closed?.payment?.paidBefore).toEqual(paidBefore);
    expect(closed?.payment?.outcome).toBe(outcome);
  });
});

describe("missingAfterTopUp", () => {
  const source = makeToken(USDT_OP, 3_240000n, OPTIMISM, { symbol: "USDT" });

  test("counts what arrived and what the added steps are planned to bring", () => {
    expect(missingAfterTopUp(insertTopUp(pausedShort(), plannedFromOptimism(), source))).toBe(0n);
    expect(missingAfterTopUp(insertTopUp(pausedShort(), plannedFromOptimism(1_000000n), source))).toBe(2_200000n);
    // A spare amount in place counts as it is.
    expect(missingAfterTopUp(insertTopUp(pausedShort(), [], usdc(3_200000n)))).toBe(0n);
    expect(missingAfterTopUp(insertTopUp(pausedShort(), [], usdc(3_000000n)))).toBe(200000n);
  });

  test("a step that didn't succeed brings nothing", () => {
    const next = insertTopUp(pausedShort(), [], usdc(3_200000n));
    next.results["step-1"] = { stepId: "step-1", status: "failed", chainId: ARBITRUM };
    expect(missingAfterTopUp(next)).toBe(196_800000n);
  });
});

describe("heldForPayment", () => {
  test("the holding wallet keeps the payment's gas, and for a native payment what was gathered too", () => {
    const fee = { gasUnits: 21_000n, maxFeePerGas: 10n, gasCostWei: 210_000n, nativeSymbol: "ETH" };
    const state = pausedShort();
    state.plan[1] = { ...state.plan[1], estimatedGas: fee };
    expect(heldForPayment(state)).toEqual([{ chainId: ARBITRUM, walletAddress: WALLET, wei: 210_000n }]);

    const eth = (amount: bigint, provenance?: string) =>
      makeToken("0x0000000000000000000000000000000000000000", amount, ARBITRUM, {
        symbol: "ETH",
        decimals: 18,
        provenance,
      });
    const native = pausedShort();
    native.plan[0] = { ...native.plan[0], outputToken: eth(4n * 10n ** 17n, "step-1") };
    native.results["step-1"] = { ...native.results["step-1"], actualOutput: eth(4n * 10n ** 17n, "step-1") };
    native.plan[1] = {
      ...native.plan[1],
      inputTokens: [eth(5n * 10n ** 17n), eth(4n * 10n ** 17n, "step-1")],
      outputToken: { ...eth(10n ** 18n, "step-2"), walletAddress: RECIPIENT },
      exactAmount: 10n ** 18n,
      estimatedGas: fee,
    };
    // 0.5 in place, and the swap's 0.4 counted at its guaranteed minimum.
    const [held] = heldForPayment(native);
    expect(held.wei).toBeGreaterThan(5n * 10n ** 17n + 210_000n);
    expect(held.wei).toBeLessThan(9n * 10n ** 17n + 210_000n);
  });
});

describe("a top-up through the executor", () => {
  const attestation = (amount: string, nonce: string): Attestation => ({
    message: `0x${nonce.repeat(32)}`,
    attestation: `0x${"00".repeat(65)}`,
    status: "complete",
    decodedMessage: {
      nonce: `0x${nonce.repeat(32)}`,
      destinationDomain: "3",
      decodedMessageBody: { amount, feeExecuted: "0" },
    },
  });
  const FIRST = attestation("496800000", "01");
  const SECOND = attestation("3240000", "02");
  const FIRST_BURN = "0xb1" as Hex;
  const SECOND_BURN = "0xb2" as Hex;

  const wallet = {
    account: { address: WALLET } as Account,
    chain: { id: ARBITRUM } as Chain,
    switchChain: vi.fn(),
    addChain: vi.fn(),
  } as unknown as WalletClient<HttpTransport, Chain, Account>;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear(); // the runs of these tests have the same id
    vi.mocked(executeCCTPBurn).mockResolvedValue([SECOND_BURN, 1]);
    vi.mocked(retrieveAttestations).mockImplementation(async (txs) =>
      txs.map(([hash]) => (hash === FIRST_BURN ? FIRST : SECOND)),
    );
    vi.mocked(executeCCTPMint).mockResolvedValue(["0xmint", []]);
    vi.mocked(prepareSendCalls).mockReturnValue(vi.fn().mockResolvedValue(["0xpaid", []]));
  });

  /** USDC from OP Mainnet to the holding wallet: bridge, attestation, claim, with these ids. */
  const cctpLeg = (amount: bigint, [bridge, wait, claim]: string[]): TransactionStep[] => [
    {
      id: bridge,
      type: "bridge",
      status: "pending",
      chainId: OPTIMISM,
      inputTokens: [makeToken(USDC_OP, amount, OPTIMISM)],
      outputToken: usdc(amount, { provenance: bridge }),
    },
    {
      id: wait,
      type: "attestation",
      status: "pending",
      chainId: ARBITRUM,
      inputTokens: [usdc(amount, { provenance: bridge })],
      outputToken: usdc(amount, { provenance: wait }),
    },
    {
      id: claim,
      type: "claim",
      status: "pending",
      chainId: ARBITRUM,
      inputTokens: [usdc(amount, { provenance: wait })],
      outputToken: usdc(amount, { provenance: claim }),
    },
  ];

  test("a second bridge after a first one claims its own attestation", async () => {
    // The first leg bridged 496.80 USDC from OP Mainnet and claimed it; 3.20 are missing.
    const firstLeg = cctpLeg(496_800000n, ["step-1", "step-2", "step-3"]).map((step) => ({
      ...step,
      status: "success" as const,
    }));
    const pay: TransactionStep = {
      id: "step-4",
      type: "transfer",
      status: "failed",
      chainId: ARBITRUM,
      inputTokens: [usdc(496_800000n, { provenance: "step-3" })],
      outputToken: usdc(500_000000n, { walletAddress: RECIPIENT, provenance: "step-4" }),
      exactAmount: 500_000000n,
      error: shortfall(3_200000n),
    };
    const done = (step: TransactionStep, transactionHash?: string) => ({
      stepId: step.id,
      status: "success" as const,
      chainId: step.chainId,
      actualOutput: step.outputToken,
      ...(transactionHash ? { transactionHash } : {}),
    });
    const paused: ConsolidationState = {
      ...pausedShort(),
      plan: [...firstLeg, pay],
      currentStepIndex: 3,
      results: {
        "step-1": done(firstLeg[0], FIRST_BURN),
        "step-2": done(firstLeg[1]),
        "step-3": done(firstLeg[2], "0xmint1"),
        "step-4": { stepId: "step-4", status: "failed", chainId: ARBITRUM, error: shortfall(3_200000n) },
      },
      metadata: { attestations: [FIRST] },
    };

    // Planning for 3.24 USDC on OP Mainnet gives the same ids again.
    const source = makeToken(USDC_OP, 3_240000n, OPTIMISM);
    const next = insertTopUp(paused, cctpLeg(3_240000n, ["step-1", "step-2", "step-3"]), source);

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(next, wallet));

    expect(retrieveAttestations).toHaveBeenCalledTimes(1);
    expect(vi.mocked(retrieveAttestations).mock.calls[0][0]).toEqual([[SECOND_BURN, OPTIMISM]]);
    expect(executeCCTPMint).toHaveBeenCalledTimes(1);
    expect(vi.mocked(executeCCTPMint).mock.calls[0][0]).toEqual([SECOND]);
    expect(finalValue.results["topup-1-step-3"]?.actualOutput?.amount).toBe(3_240000n);
    expect(finalValue.status).toBe("completed");
    expect(finalValue.payment?.outcome).toBe("paid");
  });

  test("a CCTP run and a CCTP top-up: two attestation waits in one plan, each claim with its own attestation", async () => {
    vi.mocked(executeCCTPBurn).mockResolvedValueOnce([FIRST_BURN, 1]).mockResolvedValueOnce([SECOND_BURN, 1]);
    // Burn and claim are mocked whole: only the payment sends through this.
    const send = vi.fn().mockResolvedValue(["0xpaid", []]);
    vi.mocked(prepareSendCalls).mockReturnValue(send);
    const firstLeg = cctpLeg(496_800000n, ["step-1", "step-2", "step-3"]);
    const pay: TransactionStep = {
      id: "step-4",
      type: "transfer",
      status: "pending",
      chainId: ARBITRUM,
      inputTokens: [usdc(496_800000n, { provenance: "step-3" })],
      outputToken: usdc(500_000000n, { walletAddress: RECIPIENT, provenance: "step-4" }),
      exactAmount: 500_000000n,
    };
    const start: ConsolidationState = {
      ...pausedShort(),
      plan: [...firstLeg, pay],
      status: "ready",
      currentStepIndex: 0,
      results: {},
    };

    // The first run bridges 496.80 USDC and pauses short of 500: nothing is paid.
    const { finalValue: paused } = await consumeGenerator(executeConsolidationPlan(start, wallet));
    expect(paused.status).toBe("paused");
    expect(paused.results["step-4"]?.error?.code).toBe("PAYMENT_SHORTFALL");
    expect(send).not.toHaveBeenCalled();

    // The top-up is planned with the same ids again; merged, the plan has two attestation waits.
    const next = insertTopUp(
      paused,
      cctpLeg(3_240000n, ["step-1", "step-2", "step-3"]),
      makeToken(USDC_OP, 3_240000n, OPTIMISM),
    );
    expect(next.plan.filter((step) => step.type === "attestation").map((step) => step.id)).toEqual([
      "step-2",
      "topup-1-step-2",
    ]);
    const { finalValue } = await consumeGenerator(executeConsolidationPlan(next, wallet));

    expect(vi.mocked(retrieveAttestations).mock.calls.map(([txs]) => txs)).toEqual([
      [[FIRST_BURN, OPTIMISM]],
      [[SECOND_BURN, OPTIMISM]],
    ]);
    expect(vi.mocked(executeCCTPMint).mock.calls.map(([attestations]) => attestations)).toEqual([[FIRST], [SECOND]]);
    expect(finalValue.results["step-3"]?.actualOutput?.amount).toBe(496_800000n);
    expect(finalValue.results["topup-1-step-3"]?.actualOutput?.amount).toBe(3_240000n);
    expect(send).toHaveBeenCalledTimes(1);
    expect(finalValue.status).toBe("completed");
    expect(finalValue.payment?.outcome).toBe("paid");
  });
});
