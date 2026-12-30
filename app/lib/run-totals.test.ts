// @vitest-environment node
import { firstVersionClaim, firstVersionCutClaim, toBase, usdc as usdcOf, usdt as usdtOf } from "test/history-records";
import { makeState, makeStep, makeToken, USDC_ETHEREUM, WALLET } from "test/test-helpers";
import { type Address, zeroAddress } from "viem";
import { describe, expect, test } from "vitest";
import { moneyPlace, runOutcome } from "./run-outcome";
import { priceKey } from "./run-record";
import {
  costLabel,
  runTotals,
  type StepWord,
  stepCosts,
  stepEstimate,
  stepWords,
  swapCostParts,
  tokenText,
  usdValue,
} from "./run-totals";
import { approvedHashSignature } from "./safe";
import { chainNameOf } from "./step-progress";
import {
  type ConsolidationState,
  ERROR_CODES,
  type StepGasEstimate,
  type TokenAmount,
  type TransactionStep,
} from "./types";
import { formatAddress } from "./utils";

const leftovers = (state: ConsolidationState) => runOutcome(state).leftovers;
/** What arrives, when that is certain. */
function receivedAmount(state: ConsolidationState): bigint | undefined {
  const { amount, certainty } = runOutcome(state).received;
  return certainty === "exact" ? amount : undefined;
}

const ARB = 42161;
const OP = 10;
const BASE = 8453;
const USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" as Address;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const USDT_OP = "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58" as Address;
const WETH_ARB = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1" as Address;
const WETH_BASE = "0x4200000000000000000000000000000000000006" as Address;
const EXTERNAL = "0x9E21000000000000000000000000000000b7D4aa" as Address;

const usdc = (chainId: number, dollars: number, over: Partial<TokenAmount> = {}) => ({
  ...makeToken(
    chainId === ARB ? USDC_ARB : chainId === BASE ? USDC_BASE : USDC_ETHEREUM,
    BigInt(dollars * 1e6),
    chainId,
  ),
  ...over,
});
const usdt = (dollars: number) => makeToken(USDT_OP, BigInt(dollars * 1e6), OP, { symbol: "USDT" });
const weth = (amount: number, chainId = ARB) =>
  makeToken(chainId === ARB ? WETH_ARB : WETH_BASE, BigInt(amount * 1e18), chainId, { symbol: "WETH", decimals: 18 });
const gas = (wei: bigint): StepGasEstimate => ({
  gasUnits: 1n,
  maxFeePerGas: wei,
  gasCostWei: wei,
  nativeSymbol: "ETH",
});
const prices = (...entries: [TokenAmount | { chainId: number; token: Address }, number][]) =>
  Object.fromEntries(entries.map(([token, price]) => [priceKey(token), price]));
const ALL_PRICES = prices(
  [{ chainId: ARB, token: USDC_ARB }, 1],
  [{ chainId: BASE, token: USDC_BASE }, 1],
  [{ chainId: OP, token: USDT_OP }, 1],
  [{ chainId: ARB, token: WETH_ARB }, 2000],
  [{ chainId: BASE, token: WETH_BASE }, 2000],
  [{ chainId: ARB, token: zeroAddress }, 2000],
  [{ chainId: OP, token: zeroAddress }, 2000],
  [{ chainId: BASE, token: zeroAddress }, 2000],
);

const step = (id: string, over: Partial<TransactionStep> & Pick<TransactionStep, "inputTokens" | "outputToken">) =>
  makeStep({ id, ...over });
/** 100 USDC on Base to WETH, which came out as 98.5 dollars. */
const simple = (over: Partial<ConsolidationState> = {}) =>
  makeState({
    sourceTokens: [usdc(BASE, 100)],
    destinationToken: weth(0, BASE),
    plan: [step("s1", { inputTokens: [usdc(BASE, 100)], outputToken: weth(0.04925, BASE) })],
    prices: ALL_PRICES,
    ...over,
  });

describe("runTotals", () => {
  test("totals: used 100, received 98.5 → fees and price 1.5; one price missing → undefined", () => {
    const totals = runTotals(simple());
    expect(totals.usedUsd).toBeCloseTo(100);
    expect(totals.receivedUsd).toBeCloseTo(98.5);
    expect(totals.notMovedUsd).toBe(0);
    expect(totals.feesAndPriceUsd).toBeCloseTo(1.5);

    const noSource = runTotals(simple({ prices: prices([{ chainId: BASE, token: WETH_BASE }, 2000]) }));
    expect(noSource).toMatchObject({ usedUsd: undefined, feesAndPriceUsd: undefined });
    expect(noSource.receivedUsd).toBeCloseTo(98.5);
    const noDestination = runTotals(simple({ prices: prices([{ chainId: BASE, token: USDC_BASE }, 1]) }));
    expect(noDestination).toMatchObject({ receivedUsd: undefined, feesAndPriceUsd: undefined });
    expect(noDestination.usedUsd).toBeCloseTo(100);
  });

  test("a record of an older version, without prices, has no totals", () => {
    expect(runTotals(simple({ prices: undefined }))).toEqual({
      usedUsd: undefined,
      receivedUsd: undefined,
      notMovedUsd: 0,
      feesAndPriceUsd: undefined,
      networkFeesUsd: undefined,
    });
  });

  test("what arrived counts, not what was planned", () => {
    const state = simple();
    state.results.s1 = { ...state.results.s1, actualOutput: weth(0.045, BASE) };
    expect(runTotals(state).receivedUsd).toBeCloseTo(90);
    expect(runTotals(state).feesAndPriceUsd).toBeCloseTo(10);
  });

  test("skipped steps count as not moved, but not one that may have been sent", () => {
    const state = makeState({
      status: "partial",
      sourceTokens: [usdc(BASE, 100), usdt(40)],
      destinationToken: weth(0, BASE),
      plan: [
        step("s1", { inputTokens: [usdc(BASE, 100)], outputToken: weth(0.049, BASE) }),
        step("s2", { status: "skipped", inputTokens: [usdt(40)], outputToken: weth(0.02, BASE) }),
      ],
      prices: ALL_PRICES,
    });
    const totals = runTotals(state);
    expect(totals.usedUsd).toBeCloseTo(140);
    expect(totals.notMovedUsd).toBeCloseTo(40);
    expect(totals.receivedUsd).toBeCloseTo(98);
    expect(totals.feesAndPriceUsd).toBeCloseTo(2);
    expect(leftovers(state)).toEqual([{ kind: "kept", token: expect.objectContaining({ symbol: "USDT" }) }]);

    const maybeSent = weth(0.01);
    state.sourceTokens.push(maybeSent);
    state.plan.push(
      step("s3", {
        status: "skipped",
        chainId: ARB,
        inputTokens: [maybeSent],
        outputToken: usdc(ARB, 20),
        error: { code: "TIMEOUT", title: "", message: "", recoverable: true, timestamp: 1 },
        transactionHash: "0x1",
      }),
    );
    expect(runTotals(state).notMovedUsd).toBeCloseTo(40);
    expect(runTotals(state).feesAndPriceUsd).toBeUndefined();
    expect(receivedAmount(state)).toBeUndefined();
    expect(leftovers(state).map(({ kind }) => kind)).toEqual(["kept", "unsure"]);
  });

  test("a native coin that is kept back for gas isn't used, not moved or a fee", () => {
    const eth = (amount: number) => makeToken(zeroAddress, BigInt(amount * 1e18), ARB, { symbol: "ETH", decimals: 18 });
    const state = makeState({
      status: "completed",
      sourceTokens: [eth(1)],
      destinationToken: usdc(ARB, 0),
      plan: [step("s1", { inputTokens: [eth(0.9)], outputToken: usdc(ARB, 1790), estimatedGas: gas(10n ** 13n) })],
      prices: ALL_PRICES,
    });
    const totals = runTotals(state);
    expect(totals.usedUsd).toBeCloseTo(1800);
    expect(totals.notMovedUsd).toBe(0);
    expect(totals.feesAndPriceUsd).toBeCloseTo(10);
    expect(totals.networkFeesUsd).toBeCloseTo(0.02);
    expect(leftovers(state)).toEqual([]);

    // Planning left all of it out: nothing pays for anything then.
    state.plan = [];
    expect(runTotals(state).usedUsd).toBeCloseTo(2000);
    expect(runTotals(state).notMovedUsd).toBeCloseTo(2000);
  });

  test("a wallet that held less than the step needed: not 'not moved', and no fees", () => {
    const state = simple({ status: "partial" });
    const error = { code: "INSUFFICIENT_INPUT_BALANCE", title: "", message: "", recoverable: true, timestamp: 1 };
    state.plan[0] = { ...state.plan[0], status: "skipped", error };
    state.results = {};
    expect(runTotals(state)).toMatchObject({ notMovedUsd: 0, feesAndPriceUsd: undefined });
    expect(leftovers(state).map(({ kind }) => kind)).toEqual(["short"]);
    expect(receivedAmount(state)).toBe(0n);
  });

  test("the Omnibridge to Gnosis delivers by itself, also when waiting for it was skipped", () => {
    const usdcGnosis = makeToken(USDC_ETHEREUM, 50_000_000n, 100, { provenance: "b" });
    const state = makeState({
      status: "partial",
      sourceTokens: [usdc(1, 50)],
      destinationToken: usdcGnosis,
      plan: [
        step("b", { type: "gnosis-bridge", chainId: 1, inputTokens: [usdc(1, 50)], outputToken: usdcGnosis }),
        step("w", {
          type: "gnosis-wait",
          status: "skipped",
          chainId: 100,
          inputTokens: [usdcGnosis],
          outputToken: usdcGnosis,
        }),
      ],
    });
    expect(leftovers(state)).toEqual([
      { kind: "arriving", token: expect.objectContaining({ amount: 50_000_000n }), fromChainId: 1 },
    ]);
    expect(receivedAmount(state)).toBe(0n);
  });

  test("skipping one portion of a mixed claim leaves that portion in the wallet", () => {
    const bridged = usdc(BASE, 50, { provenance: "b", feeEligible: 10_000_000n });
    const state = makeState({
      status: "partial",
      sourceTokens: [usdc(ARB, 50)],
      destinationToken: weth(0, BASE),
      plan: [
        step("b", { type: "bridge", inputTokens: [usdc(ARB, 50)], outputToken: bridged }),
        step("c", {
          type: "claim",
          chainId: BASE,
          inputTokens: [bridged],
          outputToken: { ...bridged, provenance: "c" },
        }),
        step("paid", {
          inputTokens: [usdc(BASE, 40, { provenance: "c", feePart: "paid" })],
          outputToken: weth(0.02, BASE),
        }),
        step("unpaid", {
          status: "skipped",
          inputTokens: [usdc(BASE, 10, { provenance: "c", feePart: "unpaid", feeEligible: 10_000_000n })],
          outputToken: weth(0.005, BASE),
        }),
      ],
      prices: ALL_PRICES,
    });
    expect(runTotals(state)).toMatchObject({ notMovedUsd: 10, feesAndPriceUsd: 0, receivedUsd: 40 });
  });

  test("a step whose last swap was skipped left its money halfway, and that isn't a fee", () => {
    const bridged = usdc(BASE, 50, { provenance: "c" });
    const state = makeState({
      status: "partial",
      sourceTokens: [usdc(ARB, 50)],
      destinationToken: weth(0, BASE),
      plan: [
        step("b", { type: "bridge", inputTokens: [usdc(ARB, 50)], outputToken: usdc(BASE, 50, { provenance: "b" }) }),
        step("a", {
          type: "attestation",
          chainId: BASE,
          inputTokens: [usdc(BASE, 50, { provenance: "b" })],
          outputToken: usdc(BASE, 50, { provenance: "a" }),
        }),
        step("c", {
          type: "claim",
          chainId: BASE,
          inputTokens: [usdc(BASE, 50, { provenance: "b" })],
          outputToken: bridged,
        }),
        step("s", { status: "skipped", inputTokens: [bridged], outputToken: weth(0.025, BASE) }),
      ],
      prices: ALL_PRICES,
    });
    const totals = runTotals(state);
    expect(totals.notMovedUsd).toBeCloseTo(50);
    expect(totals.receivedUsd).toBe(0);
    expect(totals.feesAndPriceUsd).toBeCloseTo(0);
    expect(leftovers(state)).toEqual([{ kind: "halfway", token: expect.objectContaining({ chainId: BASE }) }]);

    // The claim skipped too: burned on one side and not minted on the other.
    state.plan[2] = { ...state.plan[2], status: "skipped" };
    delete state.results.c;
    expect(leftovers(state)).toEqual([
      { kind: "in-bridge", token: expect.objectContaining({ amount: 50_000_000n }), fromChainId: ARB },
    ]);
    expect(runTotals(state).notMovedUsd).toBeCloseTo(50);
  });

  test("what was kept back for gas, and a token that planning left out, isn't a fee either", () => {
    const state = makeState({
      status: "ready",
      sourceTokens: [weth(1), usdt(40)],
      destinationToken: usdc(ARB, 0),
      plan: [step("s1", { status: "pending", inputTokens: [weth(0.9)], outputToken: usdc(ARB, 1790) })],
      prices: ALL_PRICES,
    });
    const totals = runTotals(state);
    expect(totals.notMovedUsd).toBeCloseTo(240);
    expect(totals.feesAndPriceUsd).toBeCloseTo(10);
  });

  test("a source that is already at the destination counts as received", () => {
    const state = makeState({
      sourceTokens: [usdc(BASE, 30), usdt(40)],
      destinationToken: usdc(BASE, 0),
      plan: [step("s1", { inputTokens: [usdt(40)], outputToken: usdc(BASE, 39) })],
      prices: ALL_PRICES,
    });
    expect(receivedAmount(state)).toBe(69_000_000n);
    expect(runTotals(state)).toMatchObject({ notMovedUsd: 0 });
    expect(runTotals(state).feesAndPriceUsd).toBeCloseTo(1);
  });

  test("a transfer to someone else: only what reached them is received", () => {
    const state = makeState({
      status: "partial",
      sourceTokens: [usdc(BASE, 30)],
      destinationToken: usdc(BASE, 0, { walletAddress: EXTERNAL }),
      plan: [
        step("t", {
          type: "transfer",
          status: "skipped",
          inputTokens: [usdc(BASE, 30)],
          outputToken: usdc(BASE, 30, { walletAddress: EXTERNAL }),
        }),
      ],
      prices: ALL_PRICES,
    });
    expect(receivedAmount(state)).toBe(0n);
    expect(runTotals(state).notMovedUsd).toBeCloseTo(30);
  });

  test("Railgun: the shielded amount is received", () => {
    const railgunAddress = `0zk1${"q".repeat(123)}`;
    const state = makeState({
      sourceTokens: [usdc(BASE, 100)],
      destinationToken: { ...usdc(BASE, 0), walletAddress: zeroAddress, railgunAddress },
      plan: [
        step("sh", { type: "shield", inputTokens: [usdc(BASE, 100)], outputToken: usdc(BASE, 99.75), railgunAddress }),
      ],
      prices: ALL_PRICES,
    });
    expect(receivedAmount(state)).toBe(99_750_000n);
    expect(runTotals(state).feesAndPriceUsd).toBeCloseTo(0.25);
  });

  test("while it goes on, after a skip, the amount that will arrive isn't known", () => {
    const state = makeState({
      status: "paused",
      sourceTokens: [usdc(BASE, 100), usdc(ARB, 40)],
      destinationToken: weth(0, BASE),
      plan: [
        step("b", {
          type: "bridge",
          status: "skipped",
          inputTokens: [usdc(ARB, 40)],
          outputToken: usdc(BASE, 40, { provenance: "b" }),
        }),
        step("s", {
          status: "pending",
          inputTokens: [usdc(BASE, 100), usdc(BASE, 40, { provenance: "b" })],
          outputToken: weth(0.07, BASE),
        }),
      ],
      prices: ALL_PRICES,
    });
    expect(receivedAmount(state)).toBeUndefined();
    expect(runTotals(state).notMovedUsd).toBeCloseTo(40);
    // Once the executor gets there it takes the input out. An earlier version didn't note that on the step. With the
    // executor itself: run-execution.test.tsx.
    state.plan[1] = { ...state.plan[1], status: "failed", inputTokens: [usdc(BASE, 100)] };
    expect(runTotals(state)).toMatchObject({ receivedUsd: undefined, feesAndPriceUsd: undefined });
    expect(runTotals(state).notMovedUsd).toBeCloseTo(40);
  });

  test("network fees: every step that sends something, in dollars; skipped steps cost nothing", () => {
    const state = simple({ status: "ready" });
    state.plan = [
      { ...state.plan[0], status: "pending", estimatedGas: gas(10n ** 13n) },
      step("w", { type: "attestation", status: "pending", inputTokens: [usdc(BASE, 1)], outputToken: usdc(BASE, 1) }),
      { ...state.plan[0], id: "s2", status: "skipped", estimatedGas: gas(10n ** 18n) },
    ];
    expect(runTotals(state).networkFeesUsd).toBeCloseTo(0.02);
    state.plan[0] = { ...state.plan[0], estimatedGas: undefined };
    expect(runTotals(state).networkFeesUsd).toBeUndefined();
  });
});

const burnRoute = (over: Partial<TransactionStep> = {}): TransactionStep =>
  ({
    ...step("r", {
      type: "route",
      status: "pending",
      inputTokens: [weth(0.5)],
      outputToken: usdc(BASE, 1700, { provenance: "r" }),
    }),
    route: {
      mode: "allowance-holder",
      legs: [],
      ending: { kind: "burn", destinationChainId: BASE, mintRecipient: WALLET },
    },
    ...over,
  }) as unknown as TransactionStep;

/** The words of a step as the run page shows them, as text: "Swap 420 USDC to WETH on Base". */
function stepSentence(step: TransactionStep, done: boolean): string {
  const text = (word: StepWord): string => {
    if (typeof word === "string") return word;
    if ("token" in word) return tokenText(word.token);
    if ("symbol" in word) return word.symbol.symbol;
    if ("address" in word) return formatAddress(word.address);
    return chainNameOf(word.chainId);
  };
  const { what, where } = stepWords({ step, areInputsKnown: true, isOutputKnown: true }, done ? "did" : "will");
  return [...what, ...where].map(text).join(" ");
}

describe("stepWords", () => {
  test("a burn route's sentence names the swap, the bridge and both chains; totals treat it like swap then bridge", () => {
    const route = burnRoute();
    expect(stepSentence(route, false)).toBe("Swap 0.5 WETH and bridge 1,700 USDC from Arbitrum One to Base");
    expect(stepSentence(route, true)).toBe("Swapped 0.5 WETH and bridged 1,700 USDC from Arbitrum One to Base");

    const minted = usdc(BASE, 1700, { provenance: "r" });
    const claim = step("c", { type: "claim", chainId: BASE, inputTokens: [minted], outputToken: usdc(BASE, 1700) });
    const common = { sourceTokens: [weth(1)], destinationToken: usdc(BASE, 0), prices: ALL_PRICES };
    const viaRoute = makeState({
      ...common,
      plan: [burnRoute({ status: "success", inputTokens: [weth(1)] }), claim],
    });
    const viaSwap = makeState({
      ...common,
      plan: [
        step("x", { inputTokens: [weth(1)], outputToken: usdc(ARB, 1700, { provenance: "x" }) }),
        step("r", {
          type: "bridge",
          inputTokens: [usdc(ARB, 1700, { provenance: "x" })],
          outputToken: minted,
        }),
        claim,
      ],
    });
    expect(runTotals(viaRoute)).toEqual(runTotals(viaSwap));
    expect(runTotals(viaRoute).feesAndPriceUsd).toBeCloseTo(300);
  });

  test.each<[string, TransactionStep, string, string]>([
    [
      "swap",
      step("s", { inputTokens: [usdc(BASE, 420)], outputToken: weth(0.2, BASE) }),
      "Swap 420 USDC to WETH on Base",
      "Swapped 420 USDC to WETH on Base",
    ],
    [
      "swap of two tokens",
      step("s", { inputTokens: [usdc(BASE, 420), weth(0.5, BASE)], outputToken: usdt(1) }),
      "Swap 420 USDC + 0.5 WETH to USDT on Base",
      "Swapped 420 USDC + 0.5 WETH to USDT on Base",
    ],
    [
      "bridge with two inputs",
      step("s", {
        type: "bridge",
        inputTokens: [usdc(ARB, 1000), usdc(ARB, 250.5, { provenance: "x" })],
        outputToken: usdc(BASE, 1250),
      }),
      "Bridge 1,250.5 USDC from Arbitrum One to Base",
      "Bridged 1,250.5 USDC from Arbitrum One to Base",
    ],
    [
      "attestation",
      step("s", { type: "attestation", chainId: BASE, inputTokens: [usdc(BASE, 1)], outputToken: usdc(BASE, 1) }),
      "Wait for attestation on Base",
      "Waited for attestation on Base",
    ],
    [
      "claim",
      step("s", { type: "claim", inputTokens: [usdc(BASE, 5)], outputToken: usdc(BASE, 5) }),
      "Claim 5 USDC on Base",
      "Claimed 5 USDC on Base",
    ],
    [
      "transfer",
      step("s", {
        type: "transfer",
        inputTokens: [usdc(BASE, 5)],
        outputToken: usdc(BASE, 5, { walletAddress: EXTERNAL }),
      }),
      "Send 5 USDC to 0x9E21..D4aa on Base",
      "Sent 5 USDC to 0x9E21..D4aa on Base",
    ],
    [
      "gas top-up",
      step("s", {
        type: "gas-topup",
        inputTokens: [makeToken(zeroAddress, 2n * 10n ** 15n, ARB, { symbol: "ETH", decimals: 18 })],
        outputToken: usdc(BASE, 0),
        gasTopUpDestinations: [
          { chainId: BASE, address: WALLET, amountWei: "1" },
          { chainId: OP, address: WALLET, amountWei: "1" },
        ],
      }),
      "Top up gas with 0.002 ETH from Arbitrum One to Base + OP Mainnet",
      "Topped up gas with 0.002 ETH from Arbitrum One to Base + OP Mainnet",
    ],
  ])("%s", (_name, transactionStep, will, did) => {
    expect(stepSentence(transactionStep, false)).toBe(will);
    expect(stepSentence(transactionStep, true)).toBe(did);
  });
});

describe("moneyPlace", () => {
  const paused = (plan: TransactionStep[]) =>
    makeState({
      status: "paused",
      sourceTokens: [weth(1)],
      destinationToken: usdc(BASE, 0),
      plan,
      prices: ALL_PRICES,
    });
  const error = (code: string) => ({ code, title: "", message: "", recoverable: true, timestamp: 1 }) as never;

  test("a timed out deposit is linked to its own source only", () => {
    const token = makeToken(zeroAddress, 100n, ARB, { symbol: "ETH", decimals: 18 });
    const send = step("sent", {
      type: "gas-topup",
      status: "success",
      chainId: ARB,
      inputTokens: [token],
      outputToken: token,
    });
    const wait = step("wait", {
      type: "gas-topup-wait",
      status: "failed",
      error: error("GAS_TOPUP_TIMEOUT"),
      inputTokens: [{ ...token, provenance: "sent" }],
      outputToken: token,
      gasTopUpDestinations: [{ chainId: BASE, address: WALLET, amountWei: "99" }],
    });
    expect(moneyPlace(paused([{ ...send, id: "other", chainId: OP }, send, wait]))).toMatchObject({
      fromChainIds: [ARB],
    });
  });
  test("a step that sent nothing: the money is still in its wallet", () => {
    const stopped = burnRoute({ status: "failed", error: error("USER_REJECTED") });
    expect(moneyPlace(paused([stopped]))).toEqual({
      kind: "wallet",
      tokens: [expect.objectContaining({ symbol: "WETH", chainId: ARB, walletAddress: WALLET })],
    });
  });

  test("a claim: the money is on its way between the two chains", () => {
    const route = burnRoute({ status: "success" });
    const claim = step("c", {
      type: "claim",
      status: "failed",
      chainId: BASE,
      inputTokens: [route.outputToken],
      outputToken: usdc(BASE, 1700),
      error: error("RPC_ERROR"),
    });
    expect(moneyPlace(paused([route, claim]))).toEqual({
      kind: "on-its-way",
      token: expect.objectContaining({ symbol: "USDC", amount: 1_700_000_000n }),
      fromChainIds: [ARB],
      toChainIds: [BASE],
    });
  });

  test("a batch: what is in the wallet, not what its first step would have made", () => {
    const swap = step("x", {
      status: "failed",
      inputTokens: [weth(1)],
      outputToken: usdc(ARB, 1700, { provenance: "x" }),
      error: error("USER_REJECTED"),
    });
    const bridge = step("b", {
      type: "bridge",
      status: "failed",
      inputTokens: [usdc(ARB, 1700, { provenance: "x" })],
      outputToken: usdc(BASE, 1700, { provenance: "b" }),
      error: error("USER_REJECTED"),
    });
    expect(moneyPlace(paused([swap, bridge]))).toEqual({
      kind: "wallet",
      tokens: [expect.objectContaining({ symbol: "WETH" })],
    });
  });

  test("we don't say where it is when the step may have been sent", () => {
    const hash = `0x${"1".repeat(64)}` as const;
    const attempt = { startedAt: 1, sent: [{ hash, isFinalCall: true }] };
    const rejected = error("USER_REJECTED");
    for (const over of [
      { error: rejected, attempt },
      { error: rejected, attempt: { startedAt: 1, sent: [], open: true } },
      { error: rejected, attempt: { startedAt: 1, sent: [], reported: true } },
      { error: rejected, attempt: { startedAt: 1, sent: [], earlier: attempt.sent } },
      { error: error("INSUFFICIENT_INPUT_BALANCE") },
      { error: error("SAFE_CONFIRMATION_TIMEOUT") },
      { error: undefined },
      { error: error("SEND_UNCERTAIN") },
      { error: error("TIMEOUT") },
      { error: error("BUNDLE_NOT_CONFIRMED") },
      { error: error("RPC_ERROR"), transactionHash: "0x1" },
      { status: "executing" as const },
    ]) {
      const stopped = burnRoute({ status: "failed", ...over } as Partial<TransactionStep>);
      expect(moneyPlace(paused([stopped]))).toBeNull();
    }
  });

  test("a Safe transaction that is proposed can still be executed by the others", () => {
    const execution = {
      via: "safe",
      safeAddress: EXTERNAL,
      ownerAddress: WALLET,
      threshold: 2,
      safeVersion: "1.4.1",
      batchId: "batch",
    } as const;
    const state = paused([burnRoute({ status: "failed", error: error("USER_REJECTED"), execution })]);
    expect(moneyPlace(state)).toMatchObject({ kind: "wallet" });
    state.metadata = { safe: { proposals: { batch: { status: "proposed" } as never } } };
    expect(moneyPlace(state)).toBeNull();
  });

  test("a 1-of-1 Safe: rejected, but an earlier proposal at that nonce was posted and can be executed by anyone", () => {
    const execution = {
      via: "safe",
      safeAddress: EXTERNAL,
      ownerAddress: WALLET,
      threshold: 1,
      safeVersion: "1.4.1",
      batchId: "batch",
    } as const;
    const state = paused([burnRoute({ status: "failed", error: error("USER_REJECTED"), execution })]);
    const placeWith = (proposal: object) => {
      const batch = { status: "executing", threshold: 1, confirmations: [], ...proposal } as never;
      return moneyPlace({ ...state, metadata: { safe: { proposals: { batch } } } });
    };
    const replacedTxHashes = [`0x${"1".repeat(64)}`];
    expect(placeWith({ posted: false })).toMatchObject({ kind: "wallet" });
    expect(placeWith({ posted: false, replacedTxHashes })).toBeNull();
    expect(placeWith({ posted: true })).toBeNull();
    // Saved by an earlier version, which didn't note it. A sentinel only works for its owner, so that wasn't posted.
    const sentinel = [{ owner: WALLET, signature: approvedHashSignature(WALLET) }];
    expect(placeWith({ confirmations: sentinel })).toMatchObject({ kind: "wallet" });
    expect(placeWith({ confirmations: sentinel, replacedTxHashes })).toBeNull();
    expect(placeWith({ confirmations: [{ owner: WALLET, signature: "0x5170" }] })).toBeNull();
    expect(placeWith({})).toBeNull();
  });

  test.each([1, 2])(
    "blocked by the Safe's queue, %s must sign: nothing was sent, unless it was proposed",
    (threshold) => {
      const execution = {
        via: "safe",
        safeAddress: EXTERNAL,
        ownerAddress: WALLET,
        threshold,
        safeVersion: "1.4.1",
        batchId: "batch",
      } as const;
      const state = paused([burnRoute({ status: "failed", error: error("SAFE_QUEUE_BLOCKED"), execution })]);
      expect(moneyPlace(state)).toMatchObject({ kind: "wallet" });
      // With one owner it's the record of a try that the wallet refused; nobody else has it.
      state.metadata = {
        safe: { proposals: { batch: { status: "executing", threshold, posted: threshold > 1 } as never } },
      };
      if (threshold === 1) expect(moneyPlace(state)).toMatchObject({ kind: "wallet" });
      else expect(moneyPlace(state)).toBeNull();
    },
  );

  test("an error that doesn't prove it: only the version that saves every request can tell", () => {
    const state = paused([burnRoute({ status: "failed", error: error("RPC_ERROR") })]);
    expect(moneyPlace(state)).toMatchObject({ kind: "wallet" });
    expect(moneyPlace({ ...state, prices: undefined })).toBeNull();
  });
});

describe("every step that isn't one that moves money, when it may have been sent", () => {
  const error = { code: "TIMEOUT", title: "", message: "", recoverable: true, timestamp: 1 } as never;
  const unsure = { status: "skipped", error, transactionHash: `0x${"1".repeat(64)}` } as const;

  test("a gas top-up: what it was paid with may still be there", () => {
    const gas = usdc(BASE, 5);
    const state = makeState({
      status: "partial",
      sourceTokens: [usdc(BASE, 100)],
      destinationToken: usdc(BASE, 0),
      plan: [
        step("gas", {
          type: "gas-topup",
          ...unsure,
          inputTokens: [gas],
          outputToken: gas,
          gasTopUpDestinations: [{ chainId: ARB, address: WALLET, amountWei: "1" }],
        }),
      ],
      prices: ALL_PRICES,
    });
    expect(runOutcome(state).sources[0]).toMatchObject({
      unsure: 5_000_000n,
      forFeesElsewhere: 0n,
      there: 95_000_000n,
    });
    expect(runOutcome(state).received).toEqual({ amount: 95_000_000n, certainty: "at-least" });
    expect(runTotals(state)).toMatchObject({ receivedUsd: undefined, feesAndPriceUsd: undefined });
  });

  // These book nothing of their own: they take what a step before them made. And they never send.
  test.each(["attestation", "gas-topup-wait", "gnosis-wait"] as const)("a %s is never unsure", (type) => {
    const made = usdc(BASE, 50, { provenance: "b" });
    const state = makeState({
      status: "partial",
      sourceTokens: [usdc(ARB, 50)],
      destinationToken: usdc(BASE, 0),
      plan: [
        step("b", { type: "bridge", chainId: ARB, inputTokens: [usdc(ARB, 50)], outputToken: made }),
        step("w", { type, chainId: BASE, ...unsure, inputTokens: [made], outputToken: made }),
        step("c", {
          type: "claim",
          chainId: BASE,
          status: "skipped",
          inputTokens: [made],
          outputToken: usdc(BASE, 50),
        }),
      ],
      prices: ALL_PRICES,
    });
    delete state.results.w;
    const { steps, sources } = runOutcome(state);
    expect(steps.get("w")?.mayBeSent).toBe(false);
    expect(sources[0]).toMatchObject({ used: 50_000_000n, unsure: 0n });
  });
});

describe("payments", () => {
  const RECIPIENT = EXTERNAL;
  const pay = (over: Partial<TransactionStep> = {}) =>
    step("pay", {
      type: "transfer",
      status: "pending",
      chainId: BASE,
      inputTokens: [usdc(BASE, 300), usdc(BASE, 203.5, { provenance: "swap" })],
      outputToken: usdc(BASE, 500, { walletAddress: RECIPIENT, provenance: "pay" }),
      exactAmount: 500_000_000n,
      ...over,
    });
  const swap = (over: Partial<TransactionStep> = {}) =>
    step("swap", {
      status: "pending",
      chainId: BASE,
      inputTokens: [weth(0.102, BASE)],
      outputToken: usdc(BASE, 203.5, { provenance: "swap" }),
      ...over,
    });
  /** Pays 500 USDC on Base to someone else: 300 are in the holding wallet already, a swap of $204 of WETH brings 203.5. */
  const payment = (plan: TransactionStep[], over: Partial<ConsolidationState> = {}) =>
    makeState({
      kind: "payment",
      status: "ready",
      sourceTokens: [weth(0.102, BASE), usdc(BASE, 300)],
      destinationToken: usdc(BASE, 0),
      payment: { recipient: RECIPIENT, amount: 500_000_000n },
      plan,
      prices: ALL_PRICES,
      ...over,
    });

  test("the recipient gets exactly the amount, and what is over stays in the holding wallet", () => {
    const planned = payment([swap(), pay()]);
    expect(runOutcome(planned).received).toEqual({ amount: 500_000_000n, certainty: "exact" });
    expect(runOutcome(planned).payment).toMatchObject({ fate: "open", stays: 3_500_000n, isEstimate: true });
    expect(leftovers(planned)).toEqual([]);
    const totals = runTotals(planned);
    expect(totals.receivedUsd).toBeCloseTo(500);
    expect(totals.staysUsd).toBeCloseTo(3.5);
    expect(totals.feesAndPriceUsd).toBeCloseTo(0.5);

    // What really arrived, once it is done.
    const arrived = usdc(BASE, 203.6, { provenance: "swap" });
    const done = payment(
      [
        swap({ status: "success", outputToken: arrived }),
        pay({ status: "success", inputTokens: [usdc(BASE, 300), arrived] }),
      ],
      { status: "completed" },
    );
    expect(runOutcome(done).payment).toMatchObject({ fate: "done", stays: 3_600_000n, isEstimate: false });
    expect(runTotals(done).feesAndPriceUsd).toBeCloseTo(0.4);
  });

  test("a payment that wasn't sent: nothing was received, and the money gathered for it is with the person", () => {
    const kept = payment([swap({ status: "success" }), pay({ status: "skipped" })], {
      status: "partial",
      payment: { recipient: RECIPIENT, amount: 500_000_000n, outcome: "not-sent" },
    });
    expect(runOutcome(kept).received).toEqual({ amount: 0n, certainty: "exact" });
    expect(runOutcome(kept).payment?.stays).toBeUndefined();
    expect(leftovers(kept)).toEqual([
      expect.objectContaining({ kind: "kept", token: usdc(BASE, 300) }),
      expect.objectContaining({ kind: "halfway", token: usdc(BASE, 203.5, { provenance: "swap" }) }),
    ]);
    const totals = runTotals(kept);
    expect(totals.receivedUsd).toBe(0);
    expect(totals.notMovedUsd).toBeCloseTo(503.5);
    expect(totals.feesAndPriceUsd).toBeCloseTo(0.5);
  });

  test("a payment that may have been sent isn't called received or not sent", () => {
    const [title, message] = ["We can't tell if this payment was sent", ""];
    const error = { code: "PAYMENT_UNCERTAIN", title, message, recoverable: true, timestamp: 1 };
    const closed = payment([swap({ status: "success" }), pay({ status: "skipped", error })], { status: "partial" });
    expect(runOutcome(closed).payment?.fate).toBe("unsure");
    expect(runOutcome(closed).received.certainty).toBe("unknown");
    expect(runTotals(closed).feesAndPriceUsd).toBeUndefined();
  });

  test("a native payment's fee is counted once, in the network fees", () => {
    const eth = (amount: number, over: Partial<TokenAmount> = {}) => ({
      ...makeToken(zeroAddress, BigInt(Math.round(amount * 1e18)), BASE, { symbol: "ETH", decimals: 18 }),
      ...over,
    });
    // 0.26 ETH gathered for 0.25, with a planned fee of 0.001 ETH ($2).
    const pay = step("pay", {
      type: "transfer",
      status: "pending",
      chainId: BASE,
      estimatedGas: gas(1_000_000_000_000_000n),
      inputTokens: [eth(0.26)],
      outputToken: eth(0.25, { walletAddress: RECIPIENT, provenance: "pay" }),
      exactAmount: 250_000_000_000_000_000n,
    });
    const state = makeState({
      kind: "payment",
      status: "ready",
      sourceTokens: [eth(0.26)],
      destinationToken: eth(0),
      payment: { recipient: RECIPIENT, amount: 250_000_000_000_000_000n },
      plan: [pay],
      prices: ALL_PRICES,
    });
    const totals = runTotals(state);
    expect(runOutcome(state).payment?.stays).toBe(9_000_000_000_000_000n);
    expect(totals.networkFeesUsd).toBeCloseTo(2);
    // used 520 − received 500 − stays 18 − the fee 2: nothing else was lost.
    expect(totals.feesAndPriceUsd).toBeCloseTo(0);
  });

  test("a token added in place is the same source: what is used adds them up", () => {
    const state = payment(
      [swap(), pay({ inputTokens: [usdc(BASE, 300), usdc(BASE, 203.5, { provenance: "swap" }), usdc(BASE, 5)] })],
      {
        sourceTokens: [weth(0.102, BASE), usdc(BASE, 300), usdc(BASE, 5)],
      },
    );
    const { sources } = runOutcome(state);
    expect(sources).toHaveLength(2);
    expect(sources[1]).toMatchObject({ token: usdc(BASE, 305), used: 305_000_000n });
    expect(runTotals(state).usedUsd).toBeCloseTo(509);
  });

  test("the payment step says the exact amount it sends, not what it takes in", () => {
    const outcome = runOutcome(payment([swap(), pay()])).steps.get("pay");
    expect(outcome && stepWords(outcome, "will").what).toEqual([
      "Send",
      { token: usdc(BASE, 500, { walletAddress: RECIPIENT, provenance: "pay" }), exact: true },
      "to",
      { address: RECIPIENT },
    ]);
  });
});

describe("a claim that the first version saved without inputs", () => {
  const outcome = (claim: Partial<TransactionStep>) => runOutcome(firstVersionClaim(claim));
  const error = (code: string) => ({ code, title: "", message: "", recoverable: true, timestamp: 1 });

  test.each(["pending", "executing", "failed", "success"] as const)("%s: it gives its saved output", (status) => {
    const { received, leftovers, steps } = outcome({ status });
    expect(received).toEqual({ amount: 100_000_000n, certainty: "exact" });
    expect(steps.get("claim")?.step.outputToken.amount).toBe(100_000_000n);
    // What the bridge made is what the claim takes, so it isn't left over as well.
    expect(leftovers).toEqual([]);
  });

  test("skipped without being sent: nothing was received, and it is still in the bridge", () => {
    const { received, leftovers } = outcome({ status: "skipped" });
    expect(received).toEqual({ amount: 0n, certainty: "exact" });
    expect(leftovers).toMatchObject([{ kind: "in-bridge", fromChainId: OP, token: { amount: 100_000_000n } }]);
  });

  test("skipped, but it may have been sent: not certain", () => {
    const { received, leftovers } = outcome({ status: "skipped", error: error(ERROR_CODES.TIMEOUT) });
    expect(received).toEqual({ amount: 0n, certainty: "at-least" });
    expect(leftovers).toMatchObject([{ kind: "unsure", fromChainId: OP }]);
  });

  test("one of its bridges was skipped: what it gives isn't known", () => {
    const state = firstVersionClaim({ status: "pending", outputToken: usdcOf(150) });
    const skipped = { ...state.plan[0], id: "other", status: "skipped" as const, outputToken: usdcOf(50) };
    const cut = { ...state, plan: [skipped, ...state.plan] };
    expect(runOutcome(cut).received.certainty).toBe("less-than-planned");
    // Once it is done, what it really gave is known.
    const done = cut.plan.map((step) => (step.id === "claim" ? { ...step, status: "success" as const } : step));
    const results = {
      claim: { stepId: "claim", status: "success" as const, chainId: BASE, actualOutput: usdcOf(100), timestamp: 1 },
    };
    expect(runOutcome({ ...cut, plan: done, results }).received).toEqual({ amount: 100_000_000n, certainty: "exact" });
  });

  test.each(["pending", "failed"] as const)("%s, and its bridge carried less: what it gives isn't known", (status) => {
    const { received, steps } = runOutcome(firstVersionCutClaim({ status }));
    expect(steps.get("bridge")?.isOutputKnown).toBe(false);
    expect(received.certainty).toBe("less-than-planned");
    expect(steps.get("claim")?.isOutputKnown).toBe(false);
  });

  test("a pending claim that has inputs gives the same as before", () => {
    const plan = toBase("x", usdtOf(100), 99).map((step, index) =>
      index === 1 ? { ...step, status: "pending" as const } : step,
    );
    const { received, leftovers } = runOutcome(firstVersionClaim({}, { plan }));
    expect(received).toEqual({ amount: 99_000_000n, certainty: "exact" });
    expect(leftovers).toEqual([]);
  });

  test("without prices not even nothing has a value", () => {
    const state = firstVersionClaim({ status: "skipped" });
    expect(usdValue(state, usdcOf(0))).toBeUndefined();
    expect(usdValue({ ...state, prices: {} }, usdcOf(0))).toBeUndefined();
    expect(usdValue({ ...state, prices: ALL_PRICES }, usdcOf(0))).toBe(0);
    expect(runTotals(state).receivedUsd).toBeUndefined();
  });
});
test("an already funded wallet charges no top-up deposit or network fee", () => {
  const token = makeToken(zeroAddress, 100n, ARB, { symbol: "ETH", decimals: 18 });
  const state = makeState({
    status: "completed",
    sourceTokens: [token],
    destinationToken: usdc(BASE, 0),
    plan: [
      step("gas", { type: "gas-topup", status: "success", chainId: ARB, inputTokens: [token], outputToken: token }),
    ],
    results: { gas: { stepId: "gas", chainId: ARB, status: "success", actualOutput: { ...token, amount: 0n } } },
  });
  const row = runOutcome(state).steps.get("gas");
  expect(row?.paysGas).toBe(false);
  expect(row?.step.inputTokens[0].amount).toBe(0n);
});

describe("what each step costs", () => {
  const costs = (state: ConsolidationState) =>
    stepCosts(state).map(({ step, usd, share }) => [
      step?.id,
      Number(usd.toFixed(4)),
      share && Number(share.toFixed(4)),
    ]);
  const plan = [
    step("swap", { inputTokens: [weth(1)], outputToken: usdc(ARB, 1980) }),
    step("bridge", {
      type: "bridge",
      inputTokens: [usdc(ARB, 1980, { provenance: "swap" })],
      outputToken: usdc(BASE, 1979.8),
    }),
    step("claim", {
      type: "claim",
      inputTokens: [usdc(BASE, 1979.8, { provenance: "bridge" })],
      outputToken: usdc(BASE, 1979.8),
    }),
  ];
  const run = (over: Partial<ConsolidationState> = {}) =>
    makeState({ sourceTokens: [weth(1)], destinationToken: usdc(BASE, 0), plan, prices: ALL_PRICES, ...over });

  test("a swap: the fees that are known, and the rest; Delora's only when it goes through Delora", () => {
    const [swap, bridge] = stepCosts(run());
    const parts = swapCostParts(swap);
    expect(parts?.octocashUsd).toBeCloseTo(2);
    expect(parts?.deloraUsd).toBeCloseTo(3);
    expect(parts?.restUsd).toBeCloseTo(15);
    expect(parts?.restShare).toBeCloseTo(0.0075);
    expect(swapCostParts(bridge)).toBeNull();

    const own = swapCostParts({ ...swap, step: { ...plan[0], type: "route" } });
    expect(own?.deloraUsd).toBeUndefined();
    expect(own?.restUsd).toBeCloseTo(18);
  });

  test("shows the first-move rate only on the amount that pays", () => {
    const [swap, bridge] = stepCosts(run());
    const first = { ...plan[0], firstMoveFees: true as const };
    expect(swapCostParts({ ...swap, step: first })?.octocashUsd).toBeCloseTo(4);
    expect(
      swapCostParts({ ...swap, step: { ...first, inputTokens: [{ ...first.inputTokens[0], provenance: "claim" }] } })
        ?.octocashUsd,
    ).toBe(0);
    const mixed: TransactionStep = {
      ...plan[1],
      firstMoveFees: true,
      inputTokens: [usdc(ARB, 980, { provenance: "swap" }), usdc(ARB, 1000)],
    };
    expect(swapCostParts({ ...bridge, step: mixed })?.octocashUsd).toBe(0);
    expect(swapCostParts({ ...bridge, step: { ...mixed, bridgeFeeMode: "settler" } })?.octocashUsd).toBeCloseTo(2);
  });

  test("adds up to the fees and price changes, without the steps that cost nothing", () => {
    expect(costs(run())).toEqual([
      ["swap", 20, 0.01],
      ["bridge", 0.2, 0.0001],
    ]);
    expect(runTotals(run()).feesAndPriceUsd).toBeCloseTo(20.2, 6);
    expect(plan.map(costLabel)).toEqual([
      "Swap WETH on Arbitrum One",
      "Bridge from Arbitrum One to Base",
      "Claim on Base",
    ]);
  });

  test("what can't be told per step is one line, and without any price there is none", () => {
    // Half the claim is lost, and what the bridge takes in has no price: only the claim can be told.
    const { [priceKey({ chainId: ARB, token: USDC_ARB })]: _, ...withoutArb } = ALL_PRICES;
    const cut = [...plan.slice(0, 2), { ...plan[2], outputToken: usdc(BASE, 1970) }];
    expect(costs(run({ plan: cut, prices: withoutArb }))).toEqual([
      ["claim", 9.8, 0.0049],
      [undefined, 20.2, undefined],
    ]);
    expect(costs(run({ prices: withoutArb }))).toEqual([]);
    expect(costs(run({ prices: {} }))).toEqual([]);
  });
});

describe("stepEstimate", () => {
  const estimate = (state: ConsolidationState) => {
    const [outcome] = runOutcome(state).steps.values();
    return stepEstimate(state, outcome);
  };

  test("a swap: its fees by the quote, what it can lose at most, and its gas", () => {
    const state = simple();
    state.plan[0].estimatedGas = gas(10n ** 14n);
    const { feesUsd, slippageUsd, gasUsd } = estimate(state);
    expect(feesUsd).toBeCloseTo(1.5);
    expect(slippageUsd).toBeCloseTo(0.4925);
    expect(gasUsd).toBeCloseTo(0.2);
  });

  test("a bridge has no slippage, and without prices nothing is known", () => {
    const bridge = step("s1", {
      type: "bridge",
      chainId: ARB,
      inputTokens: [usdc(ARB, 100)],
      outputToken: usdc(BASE, 99.99),
    });
    const bridged = estimate(
      simple({ sourceTokens: [usdc(ARB, 100)], destinationToken: usdc(BASE, 0), plan: [bridge] }),
    );
    expect(bridged.feesUsd).toBeCloseTo(0.01);
    expect(bridged.slippageUsd).toBeUndefined();
    expect(estimate(simple({ prices: undefined }))).toEqual({});
  });
});
