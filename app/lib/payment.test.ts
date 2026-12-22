// @vitest-environment node
import { makeState, makeStep, makeToken, WALLET } from "test/test-helpers";
import { type Address, zeroAddress } from "viem";
import { describe, expect, test } from "vitest";
import type { AccountsMap, SafeAccount, SmartAccount } from "./accounts";
import {
  chooseHoldingWallet,
  gatheredAmount,
  PaymentShortfallError,
  paymentStep,
  QUOTE_DRIFT_TOLERANCE_BPS,
  transferAmount,
} from "./payment";
import type { StepResult, TokenAmount, TransactionStep } from "./types";

const BASE = 8453;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const RECIPIENT = "0x9e2100000000000000000000000000000000b7d4" as Address;
const OTHER = "0x2222222222222222222222222222222222222222" as Address;
const THIRD = "0x3333333333333333333333333333333333333333" as Address;
const SAFE = "0x6666666666666666666666666666666666666666" as Address;
const SMART = "0x4444444444444444444444444444444444444444" as Address;
const ETH = 10n ** 18n;

const usdc = (amount: bigint, wallet: Address = WALLET, provenance?: string) =>
  makeToken(USDC_BASE, amount, BASE, { walletAddress: wallet, provenance });
const eth = (amount: bigint, wallet: Address = WALLET, provenance?: string) =>
  makeToken(zeroAddress, amount, BASE, { walletAddress: wallet, symbol: "ETH", decimals: 18, provenance });

const success = (step: TransactionStep, actualOutput: TokenAmount = step.outputToken): StepResult => ({
  stepId: step.id,
  status: "success",
  chainId: step.chainId,
  actualOutput,
});

describe("transferAmount", () => {
  test("a payment sends exactAmount, whatever its inputs add up to", () => {
    const step = makeStep({
      id: "p",
      type: "transfer",
      inputTokens: [usdc(1500_000000n), usdc(999_000000n, WALLET, "claim")],
      outputToken: usdc(2000_000000n, RECIPIENT),
      exactAmount: 2000_000000n,
    });
    expect(transferAmount(step)).toBe(2000_000000n);
  });

  test("any other transfer sends the sum of its inputs", () => {
    const step = makeStep({
      id: "t",
      type: "transfer",
      inputTokens: [usdc(1_000000n), usdc(2_000000n)],
      outputToken: usdc(3_000000n, OTHER),
    });
    expect(transferAmount(step)).toBe(3_000000n);
  });
});

describe("gatheredAmount", () => {
  const swap = makeStep({
    id: "swap",
    type: "swap",
    inputTokens: [usdc(3000_000000n)],
    outputToken: eth(ETH, WALLET, "swap"),
  });
  const claim = makeStep({
    id: "claim",
    type: "claim",
    inputTokens: [usdc(999_000000n)],
    outputToken: usdc(999_000000n, WALLET, "claim"),
  });

  test("counts what was there from the start and what earlier steps really delivered", () => {
    const payment = makeStep({
      id: "pay",
      type: "transfer",
      status: "pending",
      inputTokens: [usdc(1500_000000n), usdc(999_000000n, WALLET, "claim")],
      outputToken: usdc(2000_000000n, RECIPIENT),
      exactAmount: 2000_000000n,
    });
    const results = { claim: success(claim, usdc(998_000000n, WALLET, "claim")) };
    expect(gatheredAmount(payment, results, [claim, payment])).toBe(2498_000000n);
  });

  test("inputs from steps that failed, were skipped or haven't run count for nothing", () => {
    const payment = makeStep({
      id: "pay",
      type: "transfer",
      status: "pending",
      inputTokens: [usdc(1500_000000n), usdc(999_000000n, WALLET, "claim")],
      outputToken: usdc(2000_000000n, RECIPIENT),
      exactAmount: 2000_000000n,
    });
    const plan = [claim, payment];
    expect(gatheredAmount(payment, {}, plan)).toBe(1500_000000n);
    expect(gatheredAmount(payment, { claim: { stepId: "claim", status: "skipped", chainId: BASE } }, plan)).toBe(
      1500_000000n,
    );
    expect(gatheredAmount(payment, { claim: { stepId: "claim", status: "failed", chainId: BASE } }, plan)).toBe(
      1500_000000n,
    );
  });

  test("native coins from a swap count at quote − 0.5%", () => {
    expect(QUOTE_DRIFT_TOLERANCE_BPS).toBe(50n);
    const payment = makeStep({
      id: "pay",
      type: "transfer",
      status: "pending",
      inputTokens: [eth(ETH, WALLET, "swap"), eth(ETH / 10n)],
      outputToken: eth(ETH, RECIPIENT),
      exactAmount: ETH,
    });
    const results = { swap: success(swap, eth(1_004_000_000_000_000_000n, WALLET, "swap")) };
    expect(gatheredAmount(payment, results, [swap, payment])).toBe(998_980_000_000_000_000n + ETH / 10n);
  });
});

describe("paymentStep", () => {
  test("is the step with exactAmount; none on a consolidation", () => {
    const gather = makeStep({ id: "a", type: "swap", inputTokens: [eth(ETH)], outputToken: usdc(3000_000000n) });
    const payment = makeStep({
      id: "b",
      type: "transfer",
      inputTokens: [usdc(3000_000000n, WALLET, "a")],
      outputToken: usdc(2000_000000n, RECIPIENT),
      exactAmount: 2000_000000n,
    });
    const base = { sourceTokens: [eth(ETH)], destinationToken: usdc(0n) };
    expect(paymentStep(makeState({ ...base, plan: [gather, payment] }))).toBe(payment);
    expect(paymentStep(makeState({ ...base, plan: [gather] }))).toBeUndefined();
  });
});

describe("PaymentShortfallError", () => {
  test("carries the missing amount in the token's units and says it", () => {
    const error = new PaymentShortfallError(3_200000n, { symbol: "USDC", decimals: 6, chainId: BASE });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("PaymentShortfallError");
    expect(error.missing).toBe(3_200000n);
    expect(error.token).toEqual({ symbol: "USDC", decimals: 6, chainId: BASE });
    expect(error.message).toContain("3.2 USDC");
  });
});

describe("chooseHoldingWallet", () => {
  const safe: SafeAccount = {
    kind: "safe",
    address: SAFE,
    ownerAddress: WALLET,
    deployments: {
      [BASE]: { chainId: BASE, owners: [WALLET], threshold: 1, nonce: 0, version: "1.4.1", controlled: true },
    },
    fetchedAt: 0,
  };
  const smart = (chains: number[]): SmartAccount => ({
    kind: "smart",
    address: SMART,
    deployments: Object.fromEntries(chains.map((chainId) => [chainId, { chainId, atomic: "supported" as const }])),
    fetchedAt: 0,
  });
  const choose = (
    o: Partial<Parameters<typeof chooseHoldingWallet>[0]> &
      Pick<Parameters<typeof chooseHoldingWallet>[0], "connected">,
  ) =>
    chooseHoldingWallet({
      tokens: [],
      token: USDC_BASE,
      chainId: BASE,
      recipient: RECIPIENT,
      nativeOf: () => 0n,
      ...o,
    });

  test("holding wallet: most of that token there; else most native; never the recipient, never a Safe; null if none", () => {
    // Most of that token on that chain, counted per wallet over all rows.
    const tokens = [
      usdc(500_000000n, WALLET),
      usdc(600_000000n, WALLET),
      usdc(1000_000000n, OTHER),
      makeToken(USDC_BASE, 9000_000000n, 10, { walletAddress: THIRD }), // another chain
      eth(100n * ETH, THIRD), // another token
    ];
    expect(choose({ tokens, connected: [OTHER, WALLET, THIRD] })).toBe(WALLET);

    // None holds that token: the one with the most native coin there.
    const native = (w: Address) => (w === THIRD ? 2n * ETH : w === OTHER ? ETH : 0n);
    expect(
      choose({ tokens: [eth(100n * ETH, WALLET)], token: OTHER, connected: [WALLET, OTHER, THIRD], nativeOf: native }),
    ).toBe(THIRD);

    // Never the recipient: the next best one.
    expect(choose({ tokens, connected: [OTHER, WALLET], recipient: WALLET })).toBe(OTHER);

    // Never a Safe, even holding the most.
    const accounts: AccountsMap = new Map([[SAFE.toLowerCase(), safe]]);
    expect(choose({ tokens: [...tokens, usdc(9000_000000n, SAFE)], connected: [SAFE, OTHER], accounts })).toBe(OTHER);

    // A smart wallet is fine where it's deployed, not elsewhere.
    const smartTokens = [usdc(9000_000000n, SMART), usdc(1_000000n, OTHER)];
    expect(
      choose({
        tokens: smartTokens,
        connected: [OTHER, SMART],
        accounts: new Map([[SMART.toLowerCase(), smart([BASE])]]),
      }),
    ).toBe(SMART);
    expect(
      choose({
        tokens: smartTokens,
        connected: [OTHER, SMART],
        accounts: new Map([[SMART.toLowerCase(), smart([10])]]),
      }),
    ).toBe(OTHER);

    // Null if none is left.
    expect(choose({ tokens, connected: [] })).toBeNull();
    expect(choose({ tokens, connected: [RECIPIENT] })).toBeNull();
    expect(choose({ tokens, connected: [SAFE], accounts })).toBeNull();
  });
});
