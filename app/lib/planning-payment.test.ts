// @vitest-environment node
import { USDC_OPTIMISM, WALLET } from "test/test-helpers";
import { type Address, zeroAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { USDC } from "~/data/token-contracts";
import type { AccountsMap, SafeAccount, SmartAccount } from "./accounts";
import type { DestinationToken, TokenAmount, TransactionStep } from "./types";

// Mock external dependencies BEFORE imports (mirrors planning-smart.test.ts)
vi.mock("./delora");
vi.mock("./cctp");
vi.mock("./routing", () => ({ getOwnQuote: vi.fn().mockResolvedValue(null) }));
vi.mock("./public-client", () => ({
  getPublicClient: vi.fn(() => ({ getCode: vi.fn().mockResolvedValue("0x") })),
}));
vi.mock("./gas", () => ({
  getNativeBalance: vi.fn().mockResolvedValue(10_000_000_000_000_000_000n),
  findRichestSource: vi.fn().mockResolvedValue(null),
}));
vi.mock("./api/delora", () => ({
  fetchDeloraPrices: vi.fn().mockResolvedValue(new Map()),
  deloraPriceKey: (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`,
}));
vi.mock("./gas-refuel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gas-refuel")>()),
  getGasRefuelQuote: vi.fn(),
}));
vi.mock("./gas-zip", async (original) => ({
  ...(await original<typeof import("./gas-zip")>()),
  getGasZipChains: (await import("test/gas-funding-fixtures")).testGasChains,
}));
vi.mock("./gas-estimation", () => ({
  fetchMaxFeePerGas: vi.fn().mockResolvedValue(10000000n),
  estimateFundingGas: vi.fn().mockResolvedValue({
    gasUnits: 30000n,
    gasCostWei: 300000000000n,
    maxFeePerGas: 10000000n,
    nativeSymbol: "ETH",
    source: "estimate-gas",
  }),
  buildGasContext: vi.fn().mockResolvedValue({
    maxFeePerGas: { 1: 20000000000n, 10: 1000000n, 137: 50000000000n, 8453: 10000000n, 42161: 100000000n },
    nativeSymbol: { 1: "ETH", 10: "ETH", 137: "POL", 8453: "ETH", 42161: "ETH" },
  }),
  estimateChainGasCosts: vi.fn().mockResolvedValue({
    totalGasCost: 100000000000000n,
    maxFeePerGas: 20000000000n,
    perOperation: [],
  }),
  estimateOperationsForChainWallet: vi.fn().mockReturnValue(["swap"]),
  estimateDestinationChainOperations: vi.fn().mockReturnValue(["cctp-claim", "swap"]),
  // 0.0001 ETH for every step that costs gas.
  attachGasEstimates: vi.fn(async (steps: TransactionStep[]) => {
    for (const step of steps) {
      if (step.type === "attestation" || step.type === "gas-topup-wait" || step.type === "gnosis-wait") continue;
      step.estimatedGas = {
        gasUnits: 5000n,
        maxFeePerGas: 20000000000n,
        gasCostWei: 100000000000000n,
        nativeSymbol: "ETH",
        source: "budget",
      };
    }
  }),
  measureOpsGas: vi.fn().mockResolvedValue(500000000000000n),
  buildSwapLegSimOps: vi.fn(() => []),
  buildBridgeSimOps: vi.fn(() => []),
  buildOmnibridgeSimOps: vi.fn(() => []),
  emptyPlanArtifacts: () => ({ swapLegs: new Map(), unroutable: [], unquoted: [], routeDecisions: [] }),
  formatGasCostNative: vi.fn((wei: bigint) => (Number(wei) / 1e18).toString()),
}));

import { getBridgeFee } from "./cctp";
import { getSwapQuote, getSwapQuoteWithLegs } from "./delora";
import { getNativeBalance } from "./gas";
import { getGasRefuelQuote } from "./gas-refuel";
import { PaymentShortfallError } from "./payment";
import { planConsolidation, tagExecutionSteps } from "./planning";
import { getPublicClient } from "./public-client";

const BASE = 8453;
const USDC_BASE = USDC[BASE] as Address;
const RECIPIENT = "0x9e2100000000000000000000000000000000b7d4" as Address;
const SMART = "0x4444444444444444444444444444444444444444" as Address;
const TOKEN_A = "0x00000000000000000000000000000000000000aa" as Address;
const ETH = 10n ** 18n;
const FEE = 100_000_000_000_000n; // the mocked estimate of every step

const token = (
  address: Address,
  amount: bigint,
  chainId: number,
  symbol: string,
  decimals: number,
  walletAddress: Address = WALLET,
): TokenAmount => ({ token: address, amount, chainId, walletAddress, symbol, decimals });

const usdcOnBase = (holding: Address = WALLET): DestinationToken => ({
  token: USDC_BASE,
  chainId: BASE,
  walletAddress: holding,
  symbol: "USDC",
  decimals: 6,
});
const ethOnBase: DestinationToken = {
  token: zeroAddress,
  chainId: BASE,
  walletAddress: WALLET,
  symbol: "ETH",
  decimals: 18,
};

const pay = (amount: bigint, recipient: Address = RECIPIENT) => ({ recipient, amount });

function plan(
  sources: TokenAmount[],
  destination: DestinationToken,
  payment?: { recipient: Address; amount: bigint },
  connected: Address[] = [WALLET],
  accounts?: AccountsMap,
) {
  return planConsolidation(sources, destination, connected, undefined, accounts, undefined, undefined, payment);
}

/** Expects `promise` to reject with a PaymentShortfallError and returns it. */
async function shortfall(promise: Promise<unknown>): Promise<PaymentShortfallError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(PaymentShortfallError);
  return error as PaymentShortfallError;
}

const sum = (tokens: TokenAmount[]) => tokens.reduce((total, t) => total + t.amount, 0n);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSwapQuoteWithLegs).mockImplementation(async (input, output) => ({
    output: await getSwapQuote(input, output),
    legs: [],
  }));
  vi.mocked(getNativeBalance).mockResolvedValue(10n * ETH);
  vi.mocked(getBridgeFee).mockResolvedValue(0n);
  vi.mocked(getPublicClient).mockImplementation(
    () =>
      ({
        getCode: vi.fn(({ address }: { address: string }) =>
          Promise.resolve(address.toLowerCase() === SMART.toLowerCase() ? "0x608060" : "0x"),
        ),
      }) as never,
  );
});

/** 1,000 AAA on Optimism swapped to 999 USDC, bridged to Base; 1,500 USDC already on Base. */
async function swapAndBridgePlan(payment?: { recipient: Address; amount: bigint }) {
  vi.mocked(getSwapQuote).mockResolvedValue(token(USDC_OPTIMISM, 999_000000n, 10, "USDC", 6));
  return plan(
    [token(TOKEN_A, 1000n * ETH, 10, "AAA", 18), token(USDC_BASE, 1500_000000n, BASE, "USDC", 6)],
    usdcOnBase(),
    payment,
  );
}

describe("planConsolidation with a payment", () => {
  test("money in place: the plan is one transfer of exactly 2,000 USDC", async () => {
    const steps = await plan([token(USDC_BASE, 2500_000000n, BASE, "USDC", 6)], usdcOnBase(), pay(2000_000000n));

    expect(steps).toHaveLength(1);
    const [payment] = steps;
    expect(payment.type).toBe("transfer");
    expect(payment.chainId).toBe(BASE);
    expect(payment.exactAmount).toBe(2000_000000n);
    expect(payment.inputTokens).toEqual([token(USDC_BASE, 2500_000000n, BASE, "USDC", 6)]);
    expect(payment.outputToken).toMatchObject({ token: USDC_BASE, amount: 2000_000000n, walletAddress: RECIPIENT });
  });

  test("swap + bridge: the payment is last, from the holding wallet, exactAmount set, output equals it", async () => {
    const steps = await swapAndBridgePlan(pay(2000_000000n));

    const types = steps.map((s) => s.type);
    expect(types).toEqual(["swap", "bridge", "attestation", "claim", "transfer"]);
    const payment = steps[steps.length - 1];
    expect(payment.exactAmount).toBe(2000_000000n);
    expect(payment.chainId).toBe(BASE);
    for (const input of payment.inputTokens) {
      expect(input.walletAddress).toBe(WALLET);
      expect(input.token).toBe(USDC_BASE);
    }
    expect(payment.outputToken.amount).toBe(payment.exactAmount);
    expect(payment.outputToken.walletAddress).toBe(RECIPIENT);
    expect(steps.filter((s) => s.exactAmount !== undefined)).toHaveLength(1);
  });

  test("the payment's inputs are everything gathered, so the rest stays", async () => {
    const steps = await swapAndBridgePlan(pay(2000_000000n));

    const claim = steps.find((s) => s.type === "claim");
    const payment = steps[steps.length - 1];
    expect(payment.inputTokens).toHaveLength(2);
    expect(payment.inputTokens.map((t) => t.provenance).sort()).toEqual([claim?.id, undefined].sort());
    expect(sum(payment.inputTokens)).toBe(2499_000000n);
    // Only 2,000 leaves; 499 stays in the holding wallet and nothing else moves it.
    expect(payment.outputToken.amount).toBe(2000_000000n);
    expect(steps.filter((s) => s.type === "transfer")).toEqual([payment]);
  });

  test("quotes that bring too little throw PaymentShortfallError with the missing amount", async () => {
    vi.mocked(getSwapQuote).mockResolvedValue(token(USDC_BASE, 996_800000n, BASE, "USDC", 6));

    const error = await shortfall(
      plan(
        [token(USDC_BASE, 1000_000000n, BASE, "USDC", 6), token(TOKEN_A, 1000n * ETH, BASE, "AAA", 18)],
        usdcOnBase(),
        pay(2000_000000n),
      ),
    );
    expect(error.missing).toBe(3_200000n);
    expect(error.token).toMatchObject({ symbol: "USDC", decimals: 6, chainId: BASE });
    expect(error.message).toContain("3.2 USDC");
  });

  test("1 ETH with 1 ETH in the wallet is short by the fee", async () => {
    vi.mocked(getNativeBalance).mockResolvedValue(ETH);

    const error = await shortfall(plan([token(zeroAddress, ETH, BASE, "ETH", 18)], ethOnBase, pay(ETH)));
    expect(error.missing).toBe(FEE);
  });

  test("1 ETH from a 1.1 ETH balance plans one native transfer and no gas top-up", async () => {
    vi.mocked(getNativeBalance).mockResolvedValue(1_100_000_000_000_000_000n);

    const steps = await plan([token(zeroAddress, 1_100_000_000_000_000_000n, BASE, "ETH", 18)], ethOnBase, pay(ETH));

    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ type: "transfer", exactAmount: ETH, chainId: BASE });
    expect(steps[0].outputToken).toMatchObject({ token: zeroAddress, amount: ETH, walletAddress: RECIPIENT });
    expect(vi.mocked(getGasRefuelQuote)).not.toHaveBeenCalled();
  });

  test("native with nothing gathered: the missing amount includes the fee for sending it", async () => {
    // AAA's swap delivers somewhere else: none of it reaches the holding wallet.
    const elsewhere = "0x7777777777777777777777777777777777777777" as Address;
    vi.mocked(getSwapQuote).mockResolvedValue(token(zeroAddress, 2n * ETH, BASE, "ETH", 18, elsewhere));

    const error = await shortfall(plan([token(TOKEN_A, 1000n * ETH, BASE, "AAA", 18)], ethOnBase, pay(ETH)));
    expect(error.missing).toBe(ETH + FEE);
  });

  test("an ETH payment fed by a swap counts the swap's guaranteed minimum, not its quote", async () => {
    // The quote (1.004 ETH) covers 1 ETH + fee; its guaranteed minimum (0.5% less: 0.99898 ETH) doesn't.
    // The wallet's other 10 ETH isn't part of the plan and doesn't count.
    vi.mocked(getSwapQuote).mockResolvedValue(token(zeroAddress, 1_004_000_000_000_000_000n, BASE, "ETH", 18));

    const error = await shortfall(plan([token(USDC_BASE, 3000_000000n, BASE, "USDC", 6)], ethOnBase, pay(ETH)));
    expect(error.missing).toBe(ETH + FEE - 998_980_000_000_000_000n);
  });

  test("in a smart wallet the payment has its own batch", async () => {
    const smart: SmartAccount = {
      kind: "smart",
      address: SMART,
      deployments: { [BASE]: { chainId: BASE, atomic: "supported" } },
      fetchedAt: 0,
    };
    const accounts: AccountsMap = new Map([[SMART.toLowerCase(), smart]]);
    vi.mocked(getSwapQuote).mockResolvedValue(token(USDC_BASE, 1000_000000n, BASE, "USDC", 6, SMART));

    const steps = await plan(
      [token(TOKEN_A, 1000n * ETH, BASE, "AAA", 18, SMART), token(USDC_BASE, 1500_000000n, BASE, "USDC", 6, SMART)],
      usdcOnBase(SMART),
      pay(2000_000000n),
      [WALLET, SMART],
      accounts,
    );

    const payment = steps[steps.length - 1];
    expect(payment.exactAmount).toBe(2000_000000n);
    expect(payment.execution).toMatchObject({ via: "smart", smartAddress: SMART });
    const others = steps.slice(0, -1);
    expect(others.length).toBeGreaterThan(0);
    for (const step of others) expect(step.execution?.batchId).not.toBe(payment.execution?.batchId);

    // Also when the payment doesn't depend on the open batch, which would otherwise take it in.
    const swap: TransactionStep = {
      id: "step-1",
      type: "swap",
      status: "pending",
      chainId: BASE,
      inputTokens: [token(TOKEN_A, ETH, BASE, "AAA", 18, SMART)],
      outputToken: { ...token(USDC_BASE, 1_000000n, BASE, "USDC", 6, SMART), provenance: "step-1" },
    };
    const independent: TransactionStep = {
      id: "step-2",
      type: "transfer",
      status: "pending",
      chainId: BASE,
      inputTokens: [token(USDC_BASE, 2500_000000n, BASE, "USDC", 6, SMART)],
      outputToken: token(USDC_BASE, 2000_000000n, BASE, "USDC", 6, RECIPIENT),
      exactAmount: 2000_000000n,
    };
    tagExecutionSteps([swap, independent], accounts);
    expect(swap.execution?.batchId).toBeDefined();
    expect(independent.execution?.batchId).toBeDefined();
    expect(independent.execution?.batchId).not.toBe(swap.execution?.batchId);
  });

  test("top-ups for fees stay before the payment", async () => {
    // The holding wallet has dust on Base; Polygon has 10 POL to send gas from.
    vi.mocked(getNativeBalance).mockImplementation(async (chain) => (chain.id === 137 ? 10n * ETH : 100_000_000_000n));
    vi.mocked(getGasRefuelQuote).mockResolvedValue({
      provider: "gaszip",
      fromChainId: 137,
      toChainId: BASE,
      depositWei: 5_500_000_000_000_000n,
      expectedWei: 1_000_000_000_000_000n,
      minDeliveredWei: 1_000_000_000_000_000n,
      tx: { to: "0x1111111111111111111111111111111111111111" as Address, data: "0x", value: 5_500_000_000_000_000n },
    });

    const steps = await plan([token(USDC_BASE, 2500_000000n, BASE, "USDC", 6)], usdcOnBase(), pay(2000_000000n));

    expect(steps[0].type).toBe("gas-topup");
    const paymentIndex = steps.findIndex((s) => s.exactAmount !== undefined);
    expect(paymentIndex).toBe(steps.length - 1);
    const topUps = steps.flatMap((s, i) => (s.type === "gas-topup" || s.type === "gas-topup-wait" ? [i] : []));
    expect(topUps.length).toBeGreaterThan(0);
    for (const i of topUps) expect(i).toBeLessThan(paymentIndex);
  });

  test("a payment with railgunAddress, or to its own holding wallet, is refused", async () => {
    const sources = [token(USDC_BASE, 2500_000000n, BASE, "USDC", 6)];
    await expect(
      plan(sources, { ...usdcOnBase(), railgunAddress: "0zk1qyexample" }, pay(2000_000000n)),
    ).rejects.toThrow(/PlanningError/);
    await expect(plan(sources, usdcOnBase(), pay(2000_000000n, WALLET))).rejects.toThrow(
      "Choose a different recipient. This is already your wallet.",
    );
  });

  test("a payment never gathers into a wallet that isn't connected, or a Safe", async () => {
    const sources = [token(USDC_BASE, 2500_000000n, BASE, "USDC", 6)];
    const OTHER = "0x5555555555555555555555555555555555555555" as Address;
    await expect(plan(sources, usdcOnBase(OTHER), pay(2000_000000n))).rejects.toThrow(/PlanningError/);

    const SAFE = "0x6666666666666666666666666666666666666666" as Address;
    const safe: SafeAccount = {
      kind: "safe",
      address: SAFE,
      ownerAddress: WALLET,
      deployments: {
        [BASE]: { chainId: BASE, owners: [WALLET], threshold: 1, nonce: 0, version: "1.4.1", controlled: true },
      },
      fetchedAt: 0,
    };
    const accounts: AccountsMap = new Map([[SAFE.toLowerCase(), safe]]);
    await expect(plan(sources, usdcOnBase(SAFE), pay(2000_000000n), [WALLET, SAFE], accounts)).rejects.toThrow(
      /PlanningError/,
    );
    await expect(
      plan(
        [token(USDC_BASE, 2500_000000n, BASE, "USDC", 6, SAFE)],
        usdcOnBase(),
        pay(2000_000000n),
        [WALLET, SAFE],
        accounts,
      ),
    ).rejects.toThrow(/PlanningError/);
  });

  test("short because a token had no route: says so, as a consolidation does, not the shortfall", async () => {
    vi.mocked(getSwapQuote).mockRejectedValue(
      new Error("ExternalAPIError: NO_AVAILABLE_QUOTES: No adapters available"),
    );

    await expect(
      plan(
        [token(USDC_BASE, 1000_000000n, BASE, "USDC", 6), token(TOKEN_A, 1000n * ETH, BASE, "AAA", 18)],
        usdcOnBase(),
        pay(2000_000000n),
      ),
    ).rejects.toThrow(
      new Error(
        "PlanningError: No swap route is available for AAA at the selected amount; liquidity is likely too low. Try a smaller amount or select other tokens.",
      ),
    );
  });

  test("a token without a route that the payment doesn't need is only a note", async () => {
    vi.mocked(getSwapQuote).mockRejectedValue(
      new Error("ExternalAPIError: NO_AVAILABLE_QUOTES: No adapters available"),
    );
    const warnings: string[] = [];

    const steps = await planConsolidation(
      [token(USDC_BASE, 2500_000000n, BASE, "USDC", 6), token(TOKEN_A, 1000n * ETH, BASE, "AAA", 18)],
      usdcOnBase(),
      [WALLET],
      undefined,
      undefined,
      warnings,
      undefined,
      pay(2000_000000n),
    );
    expect(steps.at(-1)?.exactAmount).toBe(2000_000000n);
    expect(warnings).toEqual(["No swap route for AAA at the selected amount; liquidity is likely too low."]);
  });

  test("an amount of zero is refused", async () => {
    await expect(plan([token(USDC_BASE, 2500_000000n, BASE, "USDC", 6)], usdcOnBase(), pay(0n))).rejects.toThrow(
      /PlanningError/,
    );
  });

  test("without a payment the plan is the same as before", async () => {
    // Money in place without a payment: nothing to do, as before.
    expect(await plan([token(USDC_BASE, 2500_000000n, BASE, "USDC", 6)], usdcOnBase())).toEqual([]);

    const steps = await swapAndBridgePlan();
    expect(steps.map((s) => s.type)).toEqual(["swap", "bridge", "attestation", "claim"]);
    expect(steps.some((s) => s.exactAmount !== undefined)).toBe(false);
  });
});

describe("gas top-ups never spend what a wallet needs itself", () => {
  const Y = "0x7777777777777777777777777777777777777777" as Address;
  const ARBITRUM = 42161;
  const USDC_ARBITRUM = USDC[ARBITRUM] as Address;

  /** Y's 600 USDC on Arbitrum is bridged to W on Base; Y has no ETH there, so it needs a top-up of its burn gas. */
  function refuel(depositWei: bigint) {
    vi.mocked(getGasRefuelQuote).mockImplementation(async (fromChainId, toChainId) => ({
      provider: "gaszip",
      fromChainId,
      toChainId,
      depositWei,
      expectedWei: 1_200_000_000_000_000n,
      minDeliveredWei: 1_200_000_000_000_000n,
      tx: { to: "0x1111111111111111111111111111111111111111" as Address, data: "0x", value: depositWei },
    }));
  }
  /** Native balances: `w` for W on Base, `polygon` for anyone on Polygon, nothing elsewhere. */
  function balances(w: bigint, polygon = 0n) {
    vi.mocked(getNativeBalance).mockImplementation(async (chain, address) => {
      if (chain.id === 137) return polygon;
      return chain.id === BASE && address.toLowerCase() === WALLET.toLowerCase() ? w : 0n;
    });
  }

  test("a receiver only pays for gas when it is connected", async () => {
    // W sends its USDC on Base to Y without ETH there. Y has plenty everywhere; W has POL on Polygon.
    refuel(1_900_000_000_000_000n);
    vi.mocked(getNativeBalance).mockImplementation(async (chain, address) => {
      if (address.toLowerCase() === Y.toLowerCase()) return 100n * ETH;
      return chain.id === 137 ? 10n * ETH : 0n;
    });
    const send = (connected: Address[]) =>
      plan([token(USDC_BASE, 1500_000000n, BASE, "USDC", 6)], usdcOnBase(Y), undefined, connected);

    const [fromSender] = await send([WALLET]);
    expect(fromSender).toMatchObject({ type: "gas-topup", chainId: 137 });
    expect(fromSender.inputTokens[0].walletAddress).toBe(WALLET);

    const [fromReceiver] = await send([WALLET, Y]);
    expect(fromReceiver).toMatchObject({ type: "gas-topup", chainId: BASE });
    expect(fromReceiver.inputTokens[0].walletAddress).toBe(Y);
  });

  test("pay 2,000 USDC: the holding wallet's ETH for its own claim and payment isn't used for a top-up", async () => {
    // W has 0.002 ETH on Base and needs 0.0002 (claim + payment): 0.0018 is spare, the deposit is 0.0019.
    balances(2_000_000_000_000_000n);
    refuel(1_900_000_000_000_000n);
    const sources = [
      token(USDC_BASE, 1500_000000n, BASE, "USDC", 6),
      token(USDC_ARBITRUM, 600_000000n, ARBITRUM, "USDC", 6, Y),
    ];

    await expect(plan(sources, usdcOnBase(), pay(2000_000000n), [WALLET, Y])).rejects.toThrow(
      /Your connected wallets can't cover the gas on/,
    );

    // With POL on Polygon, that pays the top-up instead.
    balances(2_000_000_000_000_000n, 10n * ETH);
    const steps = await plan(sources, usdcOnBase(), pay(2000_000000n), [WALLET, Y]);
    expect(steps[0]).toMatchObject({ type: "gas-topup", chainId: 137 });
    expect(steps[steps.length - 1].exactAmount).toBe(2000_000000n);
  });

  test("pay 1 ETH: a top-up never takes the ETH the payment and its fees need", async () => {
    // W selected 1.0005 ETH (its whole balance) and gets 0.001 ETH from Y's bridged USDC (0.000995 at minimum).
    // It spends 1 ETH − 0.000995 of its own plus 0.0003 gas (claim, swap, payment): 0.001195 spare < 0.0019.
    balances(1_000_500_000_000_000_000n);
    refuel(1_900_000_000_000_000n);
    vi.mocked(getSwapQuote).mockResolvedValue(token(zeroAddress, 1_000_000_000_000_000n, BASE, "ETH", 18));
    const sources = [
      token(zeroAddress, 1_000_500_000_000_000_000n, BASE, "ETH", 18),
      token(USDC_ARBITRUM, 600_000000n, ARBITRUM, "USDC", 6, Y),
    ];

    await expect(plan(sources, ethOnBase, pay(ETH), [WALLET, Y])).rejects.toThrow(
      /Your connected wallets can't cover the gas on/,
    );
  });
  test("a consolidation still funds top-ups from native coin it moves, keeping its own gas", async () => {
    // Consolidate to USDC on Base. A selects all its 0.05 ETH on Arbitrum; B has USDC on Optimism and no ETH; no
    // other wallet has native coin. The executor shrinks A's swap at run time, so A can pay the top-ups.
    const A = WALLET;
    const B = Y;
    const ARB_BALANCE = 50_000_000_000_000_000n;
    vi.mocked(getNativeBalance).mockImplementation(async (chain, address) =>
      chain.id === ARBITRUM && address.toLowerCase() === A.toLowerCase() ? ARB_BALANCE : 0n,
    );
    refuel(1_900_000_000_000_000n);
    vi.mocked(getSwapQuote).mockResolvedValue(token(USDC_ARBITRUM, 150_000000n, ARBITRUM, "USDC", 6, A));

    const steps = await plan(
      [token(zeroAddress, ARB_BALANCE, ARBITRUM, "ETH", 18, A), token(USDC_OPTIMISM, 600_000000n, 10, "USDC", 6, B)],
      usdcOnBase(A),
      undefined,
      [A, B],
    );

    const topUp = steps[0];
    expect(topUp).toMatchObject({ type: "gas-topup", chainId: ARBITRUM });
    expect(topUp.inputTokens[0].walletAddress).toBe(A);
    const ownGas = steps
      .filter((s) => s.type !== "gas-topup" && s.chainId === ARBITRUM && s.inputTokens[0]?.walletAddress === A)
      .reduce((sum, s) => sum + (s.estimatedGas?.gasCostWei ?? 0n), 0n);
    expect(ownGas).toBeGreaterThan(0n);
    expect(topUp.inputTokens[0].amount).toBeLessThanOrEqual(ARB_BALANCE - ownGas);
  });
  test("a payment plan never funds a top-up from native coin that feeds the payment", async () => {
    // As above, but paying 745 USDC from A: gathered 750 (150 from A's ETH, 600 from B). A top-up from A's ETH
    // would shrink its swap at run time and the payment would fall short, so planning refuses it.
    const A = WALLET;
    const ARB_BALANCE = 50_000_000_000_000_000n;
    vi.mocked(getNativeBalance).mockImplementation(async (chain, address) =>
      chain.id === ARBITRUM && address.toLowerCase() === A.toLowerCase() ? ARB_BALANCE : 0n,
    );
    refuel(1_900_000_000_000_000n);
    vi.mocked(getSwapQuote).mockResolvedValue(token(USDC_ARBITRUM, 150_000000n, ARBITRUM, "USDC", 6, A));

    await expect(
      plan(
        [token(zeroAddress, ARB_BALANCE, ARBITRUM, "ETH", 18, A), token(USDC_OPTIMISM, 600_000000n, 10, "USDC", 6, Y)],
        usdcOnBase(A),
        pay(745_000000n),
        [A, Y],
      ),
    ).rejects.toThrow(/Your connected wallets can't cover the gas on/);
  });

  test("a top-up for a paused payment never refuels from what the holding wallet holds for it", async () => {
    // W gathered 0.99 ETH on Base for a 1 ETH payment and has 0.992 there. It adds USDC on Arbitrum, where it has
    // no ETH: the burn there needs a refuel. W's spare on Base without the run's 0.99 + fee is under the deposit.
    const ARB_USDC = token(USDC_ARBITRUM, 600_000000n, ARBITRUM, "USDC", 6);
    refuel(1_900_000_000_000_000n);
    vi.mocked(getSwapQuote).mockResolvedValue(token(zeroAddress, 10_000_000_000_000_000n, BASE, "ETH", 18));
    balances(992_000_000_000_000_000n);
    const topUp = (held?: { chainId: number; walletAddress: Address; wei: bigint }[]) =>
      planConsolidation([ARB_USDC], ethOnBase, [WALLET], undefined, undefined, undefined, undefined, undefined, held);

    // Without knowing, planning would take it from W on Base.
    expect((await topUp())[0]).toMatchObject({ type: "gas-topup", chainId: BASE });
    await expect(
      topUp([{ chainId: BASE, walletAddress: WALLET, wei: 990_000_000_000_000_000n + FEE }]),
    ).rejects.toThrow(/Your connected wallets can't cover the gas on/);

    // A 2,000 USDC payment: W keeps the payment's gas on Base. 0.00205 ETH less the claim's 0.0001 covers the
    // deposit, less the payment's 0.0001 too it doesn't.
    balances(2_050_000_000_000_000n);
    const toUsdc = (held?: { chainId: number; walletAddress: Address; wei: bigint }[]) =>
      planConsolidation(
        [ARB_USDC],
        usdcOnBase(),
        [WALLET],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        held,
      );
    expect((await toUsdc())[0]).toMatchObject({ type: "gas-topup", chainId: BASE });
    await expect(toUsdc([{ chainId: BASE, walletAddress: WALLET, wei: FEE }])).rejects.toThrow(
      /Your connected wallets can't cover the gas on/,
    );
    // POL on Polygon pays it then.
    balances(2_050_000_000_000_000n, 10n * ETH);
    expect((await toUsdc([{ chainId: BASE, walletAddress: WALLET, wei: FEE }]))[0]).toMatchObject({
      type: "gas-topup",
      chainId: 137,
    });
  });
});
test("a held reserve above today's balance is counted in the deposit once", async () => {
  const donor = "0x7777777777777777777777777777777777777777";
  vi.mocked(getNativeBalance).mockImplementation(async (c, a) =>
    c.id === BASE ? (a === donor ? 10n ** 18n : 10n) : 0n,
  );
  const steps = await planConsolidation(
    [token(USDC_BASE, 1000000n, BASE, "USDC", 6)],
    usdcOnBase(donor),
    [WALLET, donor],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    [{ chainId: BASE, walletAddress: WALLET, wei: 30n }],
  );
  expect(steps[0].gasFunding?.maxDepositWei).toBe("100000000000020");
});
