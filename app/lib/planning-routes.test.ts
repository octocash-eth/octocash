import { USDC_ETHEREUM, USDC_OPTIMISM, WALLET } from "test/test-helpers";
import { type Address, zeroAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { USDC_ON_XDAI } from "~/data/omnibridge-contracts";
import { PINNED_SETTLER } from "~/data/settler";
import type { AccountsMap, SafeAccount } from "./accounts";
import type { PlanArtifacts } from "./gas-estimation";
import type { OwnQuote } from "./routing";
import type { Hop } from "./routing/types";
import type { TokenAmount, TransactionStep } from "./types";

// The artifacts of the last planned consolidation (route decisions, unroutable tokens).
const planned = vi.hoisted(() => ({ artifacts: undefined as unknown }));

// Mock external dependencies BEFORE imports (mirrors planning-smart.test.ts).
vi.mock("./delora");
vi.mock("./cctp");
vi.mock("./routing", () => ({ getOwnQuote: vi.fn() }));
vi.mock("./omnibridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./omnibridge")>()),
  getOmnibridgeMinPerTx: vi.fn(),
  resolveOmnibridgeTokenPair: vi.fn(),
}));
vi.mock("./public-client", () => ({
  getPublicClient: vi.fn(() => ({
    getCode: vi.fn(({ address }: { address: string }) =>
      Promise.resolve(address.toLowerCase() === SAFE.toLowerCase() ? "0x608060" : "0x"),
    ),
  })),
}));
vi.mock("./gas", () => ({
  getNativeBalance: vi.fn().mockResolvedValue(10_000_000_000_000_000_000n),
  findRichestSource: vi.fn().mockResolvedValue(null),
}));
vi.mock("./api/delora", () => ({
  // No prices: gas never moves the race, outputs alone decide it.
  fetchDeloraPrices: vi.fn().mockResolvedValue(new Map()),
  deloraPriceKey: (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`,
}));
vi.mock("./gas-refuel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gas-refuel")>()),
  getGasRefuelQuote: vi.fn(),
}));
vi.mock("./gas-estimation", () => ({
  buildGasContext: vi.fn().mockResolvedValue({
    maxFeePerGas: { 1: 20000000000n, 10: 1000000n, 100: 1500000000n, 8453: 10000000n, 42161: 100000000n },
    nativeSymbol: { 1: "ETH", 10: "ETH", 100: "XDAI", 8453: "ETH", 42161: "ETH" },
  }),
  estimateChainGasCosts: vi.fn().mockResolvedValue({
    totalGasCost: 100000000000000n,
    maxFeePerGas: 20000000000n,
    perOperation: [],
  }),
  estimateDestinationChainOperations: vi.fn().mockReturnValue(["cctp-claim", "swap"]),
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
  simulateRouteSteps: vi.fn(async (steps: TransactionStep[]) => steps.map(() => "ok")),
  buildSwapLegSimOps: vi.fn(() => []),
  buildBridgeSimOps: vi.fn(() => []),
  buildOmnibridgeSimOps: vi.fn(() => []),
  emptyPlanArtifacts: () => {
    planned.artifacts = { swapLegs: new Map(), unroutable: [], unquoted: [], routeDecisions: [] };
    return planned.artifacts;
  },
  formatGasCostNative: vi.fn((wei: bigint) => (Number(wei) / 1e18).toString()),
  GAS_BUDGETS: {
    "cctp-approval": 65_000n,
    "cctp-burn": 200_000n,
    "erc20-approval": 65_000n,
    "omnibridge-relay": 350_000n,
  },
}));

import { fetchDeloraPrices } from "./api/delora";
import { getBridgeFee } from "./cctp";
import { getSwapQuote, getSwapQuoteWithLegs } from "./delora";
import { getNativeBalance } from "./gas";
import { measureOpsGas, simulateRouteSteps } from "./gas-estimation";
import { getOmnibridgeMinPerTx, resolveOmnibridgeTokenPair } from "./omnibridge";
import { planConsolidation } from "./planning";
import { getPublicClient } from "./public-client";
import { getOwnQuote } from "./routing";

const SAFE = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa" as Address;
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const TOKEN_A = "0x00000000000000000000000000000000000000aa" as Address;
const TOKEN_B = "0x00000000000000000000000000000000000000bb" as Address;
const TOKEN_C = "0x00000000000000000000000000000000000000cc" as Address;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const USDC_ARBITRUM = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" as Address;
const USDC_GNOSIS = "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0" as Address;
const WBTC_GNOSIS = "0x8e5bBbb09Ed1ebdE8674Cda39A0c169401db4252" as Address;
const BRIDGE_FEE = 100n;
/** Stands in for the Gnosis Settler, which has no pinned address yet. */
const GNOSIS_SETTLER = "0x5e771e5e771e5e771e5e771e5e771e5e771e5e77" as Address;

const erc20 = (
  token: Address,
  amount: bigint,
  chainId: number,
  walletAddress: Address,
  symbol: string,
): TokenAmount => ({
  token,
  amount,
  chainId,
  walletAddress,
  symbol,
  decimals: 18,
});

const usdcSpec = (token: Address, chainId: number, walletAddress: Address) => ({
  token,
  chainId,
  walletAddress,
  symbol: "USDC",
  decimals: 6,
});

function safeAccounts(deployedChains: number[]): AccountsMap {
  const safe: SafeAccount = {
    kind: "safe",
    address: SAFE,
    ownerAddress: OWNER,
    deployments: Object.fromEntries(
      deployedChains.map((chainId) => [
        chainId,
        { chainId, owners: [OWNER], threshold: 1, nonce: 0, version: "1.4.1", controlled: true },
      ]),
    ),
    fetchedAt: 0,
  };
  return new Map([[SAFE.toLowerCase(), safe]]);
}

/** Per input token: what our router and Delora quote (absent = no route). */
let ownOut: Map<string, bigint>;
let deloraOut: Map<string, bigint>;
/** Per input token: the hops of our route (default none). */
let ownHops: Map<string, Hop[]>;

beforeEach(() => {
  vi.clearAllMocks();
  ownOut = new Map();
  deloraOut = new Map();
  ownHops = new Map();
  vi.mocked(getBridgeFee).mockResolvedValue(BRIDGE_FEE);
  vi.mocked(getNativeBalance).mockResolvedValue(10_000_000_000_000_000_000n);
  vi.mocked(fetchDeloraPrices).mockResolvedValue(new Map());
  vi.mocked(getSwapQuote).mockImplementation(async (input, output) => {
    const amount = deloraOut.get((Array.isArray(input) ? input[0] : input).token.toLowerCase());
    if (amount === undefined) throw new Error("ExternalAPIError: NO_AVAILABLE_QUOTES: No adapters available");
    return { ...output, amount };
  });
  vi.mocked(getSwapQuoteWithLegs).mockImplementation(async (input, output) => ({
    output: await getSwapQuote(input, output),
    legs: [],
  }));
  vi.mocked(getOwnQuote).mockImplementation(async (input, target): Promise<OwnQuote | null> => {
    const amount = ownOut.get(input.token.toLowerCase());
    if (amount === undefined) return null;
    return {
      route: {
        chainId: input.chainId,
        tokenIn: input.token,
        tokenOut: target.token,
        amountIn: input.amount,
        amountOut: amount,
        hops: (ownHops.get(input.token.toLowerCase()) ?? []) as never,
        gasUnits: 150_000n,
      },
      output: { ...target, chainId: input.chainId, walletAddress: input.walletAddress, amount },
      gasUnits: 150_000n,
      settler: PINNED_SETTLER[input.chainId] ?? GNOSIS_SETTLER,
    };
  });
  vi.mocked(simulateRouteSteps).mockImplementation(async (steps) => steps.map(() => "ok"));
  vi.mocked(getOmnibridgeMinPerTx).mockResolvedValue(0n);
  vi.mocked(resolveOmnibridgeTokenPair).mockResolvedValue(null);
  vi.mocked(getPublicClient).mockImplementation(
    () =>
      ({
        getCode: vi.fn(({ address }: { address: string }) =>
          Promise.resolve(address.toLowerCase() === SAFE.toLowerCase() ? "0x608060" : "0x"),
        ),
      }) as never,
  );
});

describe("planConsolidation with own Settler routes", () => {
  test("EOA on Base with two tokens bridging to Arbitrum creates two burn-ending route steps feeding one attestation", async () => {
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
    deloraOut.set(TOKEN_A, 1_900_000n).set(TOKEN_B, 2_900_000n);

    const steps = await planConsolidation(
      [erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA"), erc20(TOKEN_B, 10n ** 18n, 8453, WALLET, "BBB")],
      usdcSpec(USDC_ARBITRUM, 42161, WALLET),
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "route", "attestation", "claim"]);
    const routes = steps.filter((s) => s.type === "route");
    for (const [i, route] of routes.entries()) {
      expect(route.chainId).toBe(8453);
      expect(route.route).toMatchObject({
        mode: "allowance-holder",
        settler: PINNED_SETTLER[8453],
        outputToken: USDC_BASE,
        ending: { kind: "burn", destinationChainId: 42161, mintRecipient: WALLET },
      });
      expect(route.route?.legs).toHaveLength(1);
      expect(route.outputToken).toMatchObject({
        token: USDC_ARBITRUM,
        chainId: 42161,
        walletAddress: WALLET,
        amount: [2_000_000n, 3_000_000n][i] - BRIDGE_FEE,
        provenance: route.id,
      });
    }
    const attestation = steps.find((s) => s.type === "attestation") as TransactionStep;
    expect(attestation.inputTokens.map((t) => t.provenance)).toEqual(routes.map((r) => r.id));
    const claim = steps.find((s) => s.type === "claim") as TransactionStep;
    expect(claim.outputToken.amount).toBe(5_000_000n - 2n * BRIDGE_FEE);
  });

  test("an EOA's extra CCTP mint is priced on the destination: two Ethereum tokens bound for Base burn per token", async () => {
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
    // Per-token-burn saves 75k gas at Ethereum's 20 gwei and pays one extra mint at Base's 0.01 gwei.
    // Priced at Ethereum's gas, that mint would have looked dearer than the saving.
    vi.mocked(fetchDeloraPrices).mockResolvedValue(
      new Map<`${number}:${string}`, number>([
        ["1:0x0000000000000000000000000000000000000000", 3000],
        ["8453:0x0000000000000000000000000000000000000000", 3000],
        [`1:${USDC_ETHEREUM.toLowerCase()}`, 1],
      ]),
    );

    const steps = await planConsolidation(
      [erc20(TOKEN_A, 10n ** 18n, 1, WALLET, "AAA"), erc20(TOKEN_B, 10n ** 18n, 1, WALLET, "BBB")],
      usdcSpec(USDC_BASE, 8453, WALLET),
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "route", "attestation", "claim"]);
    for (const route of steps.filter((s) => s.type === "route")) {
      expect(route.route?.ending).toMatchObject({ kind: "burn", destinationChainId: 8453 });
    }
    expect(fetchDeloraPrices).toHaveBeenCalledWith([
      { chainId: 8453, token: zeroAddress },
      { chainId: 1, token: USDC_ETHEREUM },
    ]);
  });

  test("EOA with three tokens bridging to Ethereum creates payout route steps then one bridge step", async () => {
    ownOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 2_000_000n).set(TOKEN_C, 3_000_000n);
    // ETH at $3,000 on both chains: two extra mints at Ethereum's 20 gwei cost more than one bridge step on Base.
    vi.mocked(fetchDeloraPrices).mockResolvedValue(
      new Map<`${number}:${string}`, number>([
        ["8453:0x0000000000000000000000000000000000000000", 3000],
        ["1:0x0000000000000000000000000000000000000000", 3000],
        [`8453:${USDC_BASE.toLowerCase()}`, 1],
      ]),
    );

    const steps = await planConsolidation(
      [
        erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA"),
        erc20(TOKEN_B, 10n ** 18n, 8453, WALLET, "BBB"),
        erc20(TOKEN_C, 10n ** 18n, 8453, WALLET, "CCC"),
      ],
      usdcSpec(USDC_ETHEREUM, 1, WALLET),
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "route", "route", "bridge", "attestation", "claim"]);
    const routes = steps.filter((s) => s.type === "route");
    for (const route of routes) {
      expect(route.route).toMatchObject({
        mode: "allowance-holder",
        outputToken: USDC_BASE,
        ending: { kind: "payout", recipient: WALLET },
      });
      expect(route.outputToken).toMatchObject({ token: USDC_BASE, chainId: 8453, provenance: route.id });
    }
    const bridge = steps.find((s) => s.type === "bridge") as TransactionStep;
    expect(bridge.inputTokens.map((t) => t.provenance).sort()).toEqual(routes.map((r) => r.id).sort());
    expect(bridge.outputToken.amount).toBe(6_000_000n - BRIDGE_FEE);
  });

  test("Safe with three tokens bridging to Ethereum stays one atomic burn step where an EOA would swap then bridge", async () => {
    ownOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 2_000_000n).set(TOKEN_C, 3_000_000n);

    const steps = await planConsolidation(
      [
        erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA"),
        erc20(TOKEN_B, 10n ** 18n, 10, SAFE, "BBB"),
        erc20(TOKEN_C, 10n ** 18n, 10, SAFE, "CCC"),
      ],
      usdcSpec(USDC_ETHEREUM, 1, WALLET),
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([10, 1]),
    );

    const routes = steps.filter((s) => s.type === "route");
    expect(routes).toHaveLength(1);
    expect(steps.some((s) => s.type === "bridge")).toBe(false);
    expect(routes[0].route).toMatchObject({
      mode: "atomic",
      ending: { kind: "burn", destinationChainId: 1, mintRecipient: SAFE },
    });
  });

  test("Safe on Optimism creates one atomic route step with all legs", async () => {
    ownOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 2_000_000n);
    deloraOut.set(TOKEN_A, 900_000n).set(TOKEN_B, 1_900_000n);

    const steps = await planConsolidation(
      [
        erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA"),
        erc20(TOKEN_A, 5n * 10n ** 17n, 10, SAFE, "AAA"),
        erc20(TOKEN_B, 10n ** 18n, 10, SAFE, "BBB"),
      ],
      usdcSpec(USDC_ETHEREUM, 1, WALLET),
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([10, 1]),
    );

    const routes = steps.filter((s) => s.type === "route");
    expect(routes).toHaveLength(1);
    expect(steps.some((s) => s.type === "swap" || s.type === "bridge")).toBe(false);
    const [route] = routes;
    expect(route.inputTokens).toHaveLength(3);
    expect(route.route?.mode).toBe("atomic");
    // Same-token entries merge into one leg.
    expect(route.route?.legs.map((l) => [l.input.token, l.input.amount])).toEqual([
      [TOKEN_A, 15n * 10n ** 17n],
      [TOKEN_B, 10n ** 18n],
    ]);
    // Strict Safe custody: the mint lands on the Safe, never on the EOA destination.
    expect(route.route?.ending).toEqual({ kind: "burn", destinationChainId: 1, mintRecipient: SAFE });
    expect(route.outputToken).toMatchObject({
      token: USDC_ETHEREUM,
      chainId: 1,
      amount: 3_000_000n - BRIDGE_FEE,
      provenance: route.id,
    });
    expect(route.execution).toMatchObject({ via: "safe", safeAddress: SAFE });
    const attestation = steps.find((s) => s.type === "attestation") as TransactionStep;
    expect(attestation.inputTokens.map((t) => t.provenance)).toEqual([route.id]);
  });

  test("a Delora-won token yields a swap step and the group uses today's shape", async () => {
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 1_000_000n);
    deloraOut.set(TOKEN_A, 1_900_000n).set(TOKEN_B, 1_500_000n);

    const steps = await planConsolidation(
      [erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA"), erc20(TOKEN_B, 10n ** 18n, 8453, WALLET, "BBB")],
      usdcSpec(USDC_ARBITRUM, 42161, WALLET),
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "swap", "bridge", "attestation", "claim"]);
    const [route, swap, bridge] = steps;
    expect(route.route?.ending).toEqual({ kind: "payout", recipient: WALLET });
    expect(route.inputTokens[0].token).toBe(TOKEN_A);
    expect(swap.inputTokens[0].token).toBe(TOKEN_B);
    expect(bridge.inputTokens.map((t) => t.provenance).sort()).toEqual([route.id, swap.id].sort());
    expect(bridge.outputToken.amount).toBe(3_500_000n - BRIDGE_FEE);
  });

  test("Gnosis sources keep their existing steps while no Settler is pinned there", async () => {
    deloraOut.set(WBTC_GNOSIS.toLowerCase(), 50_000_000n);
    vi.mocked(getOwnQuote).mockRejectedValue(
      Object.assign(new Error("Settler on chain 100 unavailable"), { name: "SettlerUnavailableError" }),
    );
    vi.mocked(getSwapQuote).mockImplementation(async (input, output) => {
      const amount = deloraOut.get((Array.isArray(input) ? input[0] : input).token.toLowerCase());
      if (amount === undefined) throw new Error("NO_AVAILABLE_QUOTES");
      return { ...output, token: USDC_GNOSIS, amount };
    });

    const steps = await planConsolidation(
      [{ token: WBTC_GNOSIS, amount: 50000n, chainId: 100, walletAddress: WALLET, symbol: "WBTC", decimals: 8 }],
      usdcSpec(USDC_ETHEREUM, 1, WALLET),
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toMatchInlineSnapshot(`
      [
        "swap",
        "gnosis-bridge",
        "gnosis-wait",
        "gnosis-claim",
      ]
    `);
  });

  test("existing USDC on an EOA chain still gets a plain bridge step", async () => {
    ownOut.set(TOKEN_A, 2_000_000n);
    deloraOut.set(TOKEN_A, 1_000_000n);

    const steps = await planConsolidation(
      [erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA"), { ...usdcSpec(USDC_BASE, 8453, WALLET), amount: 7_000_000n }],
      usdcSpec(USDC_ARBITRUM, 42161, WALLET),
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "bridge", "attestation", "claim"]);
    const [route, bridge, attestation] = steps;
    expect(route.route?.ending.kind).toBe("burn");
    expect(bridge.inputTokens).toEqual([expect.objectContaining({ token: USDC_BASE, amount: 7_000_000n })]);
    expect(attestation.inputTokens.map((t) => t.provenance).sort()).toEqual([route.id, bridge.id].sort());
  });

  test("destination-chain tokens become payout route steps to the destination wallet", async () => {
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
    deloraOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 1_000_000n);

    const steps = await planConsolidation(
      [erc20(TOKEN_A, 10n ** 18n, 10, WALLET, "AAA"), erc20(TOKEN_B, 10n ** 18n, 10, WALLET, "BBB")],
      usdcSpec(USDC_OPTIMISM, 10, WALLET),
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "route"]);
    for (const route of steps) {
      expect(route.route).toMatchObject({
        mode: "allowance-holder",
        outputToken: USDC_OPTIMISM,
        ending: { kind: "payout", recipient: WALLET },
      });
      expect(route.outputToken).toMatchObject({ token: USDC_OPTIMISM, chainId: 10, walletAddress: WALLET });
    }
  });

  test("route steps are singleton batch groups", async () => {
    // A wins on our route; B and C only route through Delora → mixed shape.
    ownOut.set(TOKEN_A, 2_000_000n);
    deloraOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 1_000_000n).set(TOKEN_C, 1_000_000n);

    const steps = await planConsolidation(
      [
        erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA"),
        erc20(TOKEN_B, 10n ** 18n, 10, SAFE, "BBB"),
        erc20(TOKEN_C, 10n ** 18n, 10, SAFE, "CCC"),
      ],
      usdcSpec(USDC_ETHEREUM, 1, WALLET),
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([10, 1]),
    );

    const route = steps.find((s) => s.type === "route") as TransactionStep;
    const swaps = steps.filter((s) => s.type === "swap");
    expect(swaps).toHaveLength(2);
    expect(route.execution?.via).toBe("safe");
    const routeBatch = route.execution?.batchId;
    expect(steps.filter((s) => s.execution?.batchId === routeBatch)).toHaveLength(1);
    expect(swaps[0].execution?.batchId).toBe(swaps[1].execution?.batchId);
  });

  test("a Safe's mixed group runs its own winners as one atomic payout step beside the Delora swap", async () => {
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
    deloraOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 1_000_000n).set(TOKEN_C, 1_000_000n);

    const steps = await planConsolidation(
      [
        erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA"),
        erc20(TOKEN_B, 10n ** 18n, 10, SAFE, "BBB"),
        erc20(TOKEN_C, 10n ** 18n, 10, SAFE, "CCC"),
      ],
      usdcSpec(USDC_ETHEREUM, 1, WALLET),
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([10, 1]),
    );

    const routes = steps.filter((s) => s.type === "route");
    const swaps = steps.filter((s) => s.type === "swap");
    const bridges = steps.filter((s) => s.type === "bridge");
    expect(routes).toHaveLength(1);
    expect(swaps).toHaveLength(1);
    expect(bridges).toHaveLength(1);
    const [route] = routes;
    expect(route.route?.mode).toBe("atomic");
    expect(route.route?.legs.map((l) => l.input.token)).toEqual([TOKEN_A, TOKEN_B]);
    expect(route.route?.ending).toEqual({ kind: "payout", recipient: SAFE });
    expect(route.outputToken).toMatchObject({ token: USDC_OPTIMISM, chainId: 10, amount: 5_000_000n });
    expect(swaps[0].inputTokens[0].token).toBe(TOKEN_C);
    expect(bridges[0].inputTokens.map((t) => t.provenance).sort()).toEqual([route.id, swaps[0].id].sort());
  });

  test("records each token's provider and reason in the route decisions", async () => {
    const TOKEN_D = "0x00000000000000000000000000000000000000dd" as Address;
    const TOKEN_E = "0x00000000000000000000000000000000000000ee" as Address;
    // Optimism prices make one gas unit worth one USDC wei.
    vi.mocked(fetchDeloraPrices).mockResolvedValue(
      new Map<`${number}:${string}`, number>([
        [`10:${zeroAddress}`, 1_000_000],
        [`10:${USDC_OPTIMISM.toLowerCase()}`, 1],
      ]) as never,
    );
    vi.mocked(getSwapQuoteWithLegs).mockImplementation(async (input, output) => ({
      output: await getSwapQuote(input, output),
      legs: [{ gasLimitHint: 100_000n }] as never,
    }));
    // Optimism: A wins on our route; B's Delora edge (stage 1) loses to the
    // Safe's single atomic transaction; D routes nowhere. Base: E is Delora's.
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 1_000_000n).set(TOKEN_E, 1_000_000n);
    deloraOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 1_050_000n).set(TOKEN_E, 2_000_000n);

    await planConsolidation(
      [
        erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA"),
        erc20(TOKEN_B, 10n ** 18n, 10, SAFE, "BBB"),
        erc20(TOKEN_D, 10n ** 18n, 10, SAFE, "DDD"),
        erc20(TOKEN_E, 10n ** 18n, 8453, SAFE, "EEE"),
      ],
      usdcSpec(USDC_ETHEREUM, 1, WALLET),
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([10, 8453, 1]),
    );

    const artifacts = planned.artifacts as PlanArtifacts;
    const byToken = Object.fromEntries(artifacts.routeDecisions.map((d) => [d.token, [d.provider, d.reason]]));
    expect(byToken).toEqual({
      [TOKEN_A]: ["own", "own-better"],
      [TOKEN_B]: ["own", "group-shape"],
      [TOKEN_D]: ["none", "no-own-route"],
      [TOKEN_E]: ["delora", "delora-better"],
    });
    expect(artifacts.unroutable.map((t) => t.token)).toEqual([TOKEN_D]);
  });

  test("a failed Settler guard logs settler-unavailable with the own error, apart from no route", async () => {
    vi.mocked(getOwnQuote).mockImplementation(async (input) => {
      if (input.token === TOKEN_A) {
        throw Object.assign(new Error("Settler on chain 8453 unavailable"), { name: "SettlerUnavailableError" });
      }
      return null;
    });
    deloraOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 1_000_000n);

    await planConsolidation(
      [erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA"), erc20(TOKEN_B, 10n ** 18n, 8453, WALLET, "BBB")],
      usdcSpec(USDC_ARBITRUM, 42161, WALLET),
      [WALLET],
    );

    const decisions = (planned.artifacts as PlanArtifacts).routeDecisions;
    expect(decisions.find((d) => d.token === TOKEN_A)).toMatchObject({
      provider: "delora",
      reason: "settler-unavailable",
      ownError: "Settler on chain 8453 unavailable",
    });
    expect(decisions.find((d) => d.token === TOKEN_B)).toMatchObject({ provider: "delora", reason: "no-own-route" });
    expect(decisions.find((d) => d.token === TOKEN_B)?.ownError).toBeUndefined();
  });

  test("logs the plan's route decisions once, amounts as strings", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    ownOut.set(TOKEN_A, 2_000_000n);
    deloraOut.set(TOKEN_A, 1_900_000n).set(TOKEN_B, 2_900_000n);

    await planConsolidation(
      [erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA"), erc20(TOKEN_B, 10n ** 18n, 8453, WALLET, "BBB")],
      usdcSpec(USDC_ARBITRUM, 42161, WALLET),
      [WALLET],
    );

    const calls = info.mock.calls.filter(([label]) => label === "[routing] decisions");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual([
      {
        chainId: 8453,
        wallet: WALLET,
        token: TOKEN_A,
        provider: "own",
        reason: "own-better",
        ownOut: "2000000",
        deloraOut: "1900000",
      },
      {
        chainId: 8453,
        wallet: WALLET,
        token: TOKEN_B,
        provider: "delora",
        reason: "no-own-route",
        deloraOut: "2900000",
      },
    ]);
    info.mockRestore();
  });

  describe("route steps whose planning simulation reverts", () => {
    /** Route steps (by their input tokens) that revert in simulation. */
    const revertWhen = (reverts: (tokens: Address[]) => boolean) =>
      vi
        .mocked(simulateRouteSteps)
        .mockImplementation(async (drafts) =>
          drafts.map((d) => (reverts(d.inputTokens.map((t) => t.token)) ? "reverted" : "ok")),
        );
    const decision = (token: Address) =>
      (planned.artifacts as PlanArtifacts).routeDecisions.find((d) => d.token === token);

    test("an EOA token whose own route reverts is re-raced on Delora alone", async () => {
      ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
      deloraOut.set(TOKEN_A, 1_500_000n).set(TOKEN_B, 2_900_000n);
      revertWhen((tokens) => tokens.includes(TOKEN_A));

      const steps = await planConsolidation(
        [erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA"), erc20(TOKEN_B, 10n ** 18n, 8453, WALLET, "BBB")],
        usdcSpec(USDC_ARBITRUM, 42161, WALLET),
        [WALLET],
      );

      const swap = steps.find((s) => s.type === "swap") as TransactionStep;
      expect(swap.inputTokens[0].token).toBe(TOKEN_A);
      expect(swap.outputToken.amount).toBe(1_500_000n);
      const routes = steps.filter((s) => s.type === "route");
      expect(routes.map((r) => r.inputTokens[0].token)).toEqual([TOKEN_B]);
      expect(decision(TOKEN_A)).toMatchObject({
        provider: "delora",
        reason: "own-sim-reverted",
        ownOut: 2_000_000n,
        deloraOut: 1_500_000n,
      });
      expect(decision(TOKEN_B)).toMatchObject({ provider: "own" });
      // The Delora swap's USDC is bridged; B still burns in its route.
      const bridge = steps.find((s) => s.type === "bridge") as TransactionStep;
      expect(bridge.inputTokens.map((t) => t.provenance)).toEqual([swap.id]);
    });

    test("a reverting own route that Delora can't route either leaves the token unroutable", async () => {
      ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
      deloraOut.set(TOKEN_B, 2_900_000n);
      revertWhen((tokens) => tokens.includes(TOKEN_A));

      const steps = await planConsolidation(
        [erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA"), erc20(TOKEN_B, 10n ** 18n, 8453, WALLET, "BBB")],
        usdcSpec(USDC_ARBITRUM, 42161, WALLET),
        [WALLET],
      );

      expect(steps.some((s) => s.inputTokens.some((t) => t.token === TOKEN_A))).toBe(false);
      expect((planned.artifacts as PlanArtifacts).unroutable.map((t) => t.token)).toEqual([TOKEN_A]);
      expect(decision(TOKEN_A)).toMatchObject({ provider: "none", reason: "own-sim-reverted" });
    });

    test("a transient Delora error during the re-race drops the token with a try-again warning, not a liquidity one", async () => {
      ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
      deloraOut.set(TOKEN_B, 2_900_000n);
      revertWhen((tokens) => tokens.includes(TOKEN_A));
      vi.mocked(getSwapQuote).mockImplementation(async (input, output) => {
        const token = (Array.isArray(input) ? input[0] : input).token;
        if (token === TOKEN_A) throw new Error("ExternalAPIError: Delora API error: 503 Service Unavailable");
        const amount = deloraOut.get(token.toLowerCase());
        if (amount === undefined) throw new Error("ExternalAPIError: NO_AVAILABLE_QUOTES: No adapters available");
        return { ...output, amount };
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const warnings: string[] = [];

      const steps = await planConsolidation(
        [erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA"), erc20(TOKEN_B, 10n ** 18n, 8453, WALLET, "BBB")],
        usdcSpec(USDC_ARBITRUM, 42161, WALLET),
        [WALLET],
        undefined,
        undefined,
        warnings,
      );

      expect(steps.some((s) => s.inputTokens.some((t) => t.token === TOKEN_A))).toBe(false);
      expect(steps.filter((s) => s.type === "route").map((r) => r.inputTokens[0].token)).toEqual([TOKEN_B]);
      expect((planned.artifacts as PlanArtifacts).unroutable).toEqual([]);
      expect((planned.artifacts as PlanArtifacts).unquoted.map((t) => t.token)).toEqual([TOKEN_A]);
      expect(decision(TOKEN_A)).toMatchObject({ provider: "none", reason: "own-sim-reverted" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("AAA"), expect.stringContaining("503"));
      expect(warnings).toEqual(["Couldn't get a swap quote for AAA right now, so it was left out. Try again shortly."]);
      warn.mockRestore();
    });

    test("a transient Delora error that leaves nothing to plan fails with a try-again error", async () => {
      ownOut.set(TOKEN_A, 2_000_000n);
      revertWhen((tokens) => tokens.includes(TOKEN_A));
      vi.mocked(getSwapQuote).mockRejectedValue(
        new Error("ExternalAPIError: Delora API error: 503 Service Unavailable"),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(
        planConsolidation([erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA")], usdcSpec(USDC_ARBITRUM, 42161, WALLET), [
          WALLET,
        ]),
      ).rejects.toThrow("PlanningError: Couldn't get a swap quote for AAA right now. Try again shortly.");
      warn.mockRestore();
    });

    test("an atomic step that reverts drops only the legs that revert alone", async () => {
      ownOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 2_000_000n).set(TOKEN_C, 3_000_000n);
      deloraOut.set(TOKEN_A, 900_000n).set(TOKEN_B, 1_900_000n).set(TOKEN_C, 2_900_000n);
      revertWhen((tokens) => tokens.includes(TOKEN_B));

      const steps = await planConsolidation(
        [
          erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA"),
          erc20(TOKEN_B, 10n ** 18n, 10, SAFE, "BBB"),
          erc20(TOKEN_C, 10n ** 18n, 10, SAFE, "CCC"),
        ],
        usdcSpec(USDC_ETHEREUM, 1, WALLET),
        [WALLET, OWNER, SAFE],
        undefined,
        safeAccounts([10, 1]),
      );

      const routes = steps.filter((s) => s.type === "route");
      expect(routes).toHaveLength(1);
      expect(routes[0].route?.mode).toBe("atomic");
      expect(routes[0].route?.legs.map((l) => l.input.token)).toEqual([TOKEN_A, TOKEN_C]);
      const swaps = steps.filter((s) => s.type === "swap");
      expect(swaps.map((s) => s.inputTokens[0].token)).toEqual([TOKEN_B]);
      expect(decision(TOKEN_B)).toMatchObject({ provider: "delora", reason: "own-sim-reverted" });
      expect(decision(TOKEN_A)).toMatchObject({ provider: "own" });
      // Whole step, then each leg alone, then the two that passed together.
      expect(vi.mocked(simulateRouteSteps).mock.calls.map(([d]) => d.map((s) => s.inputTokens.length))).toEqual([
        [3],
        [1, 1, 1],
        [2],
      ]);
    });

    test("legs that revert only together each get their own atomic step", async () => {
      ownOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 2_000_000n);
      deloraOut.set(TOKEN_A, 900_000n).set(TOKEN_B, 1_900_000n);
      revertWhen((tokens) => tokens.length > 1);

      const steps = await planConsolidation(
        [erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA"), erc20(TOKEN_B, 10n ** 18n, 10, SAFE, "BBB")],
        usdcSpec(USDC_ETHEREUM, 1, WALLET),
        [WALLET, OWNER, SAFE],
        undefined,
        safeAccounts([10, 1]),
      );

      const routes = steps.filter((s) => s.type === "route");
      expect(routes.map((r) => [r.route?.mode, r.route?.legs.map((l) => l.input.token)])).toEqual([
        ["atomic", [TOKEN_A]],
        ["atomic", [TOKEN_B]],
      ]);
      expect(routes.every((r) => r.route?.ending.kind === "burn")).toBe(true);
      expect(steps.some((s) => s.type === "swap")).toBe(false);
    });

    test("an RPC without eth_simulateV1 keeps the planned routes", async () => {
      ownOut.set(TOKEN_A, 2_000_000n);
      deloraOut.set(TOKEN_A, 1_500_000n);
      vi.mocked(simulateRouteSteps).mockImplementation(async (drafts) => drafts.map(() => "unknown"));

      const steps = await planConsolidation(
        [erc20(TOKEN_A, 10n ** 18n, 8453, WALLET, "AAA")],
        usdcSpec(USDC_ARBITRUM, 42161, WALLET),
        [WALLET],
      );

      expect(steps.filter((s) => s.type === "route")).toHaveLength(1);
      expect(decision(TOKEN_A)).toMatchObject({ provider: "own", reason: "own-better" });
    });
  });

  describe("atomic legs that route through each other's inputs", () => {
    const WETH_OP = "0x4200000000000000000000000000000000000006" as Address;
    const h = (tokenIn: Address, tokenOut: Address): Hop => ({ venue: "uniswap-v3", tokenIn, tokenOut, fee: 500 });
    const plan = (tokens: Address[]) =>
      planConsolidation(
        tokens.map((t) => erc20(t, 10n ** 18n, 10, SAFE, t.slice(-3))),
        usdcSpec(USDC_ETHEREUM, 1, WALLET),
        [WALLET, OWNER, SAFE],
        undefined,
        safeAccounts([10, 1]),
      );

    test("WETH and a token routed through WETH stay in one atomic step", async () => {
      ownOut.set(WETH_OP.toLowerCase(), 3_000_000n).set(TOKEN_A, 1_000_000n);
      ownHops.set(WETH_OP.toLowerCase(), [h(WETH_OP, USDC_OPTIMISM)]);
      ownHops.set(TOKEN_A, [h(TOKEN_A, WETH_OP), h(WETH_OP, USDC_OPTIMISM)]);

      const steps = await plan([TOKEN_A, WETH_OP]);

      const routes = steps.filter((s) => s.type === "route");
      expect(routes).toHaveLength(1);
      expect(routes[0].route?.legs.map((l) => l.input.token)).toEqual([TOKEN_A, WETH_OP]);
    });

    test("a cycle moves the conflicting tokens to their own atomic steps", async () => {
      ownOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 2_000_000n).set(TOKEN_C, 3_000_000n);
      ownHops.set(TOKEN_A, [h(TOKEN_A, TOKEN_B), h(TOKEN_B, USDC_OPTIMISM)]);
      ownHops.set(TOKEN_B, [h(TOKEN_B, TOKEN_A), h(TOKEN_A, USDC_OPTIMISM)]);
      ownHops.set(TOKEN_C, [h(TOKEN_C, USDC_OPTIMISM)]);

      const steps = await plan([TOKEN_A, TOKEN_B, TOKEN_C]);

      const routes = steps.filter((s) => s.type === "route");
      expect(routes.map((r) => [r.route?.mode, r.route?.legs.map((l) => l.input.token)])).toEqual([
        ["atomic", [TOKEN_C]],
        ["atomic", [TOKEN_A]],
        ["atomic", [TOKEN_B]],
      ]);
      expect(steps.some((s) => s.type === "swap")).toBe(false);
    });
  });

  describe("native capping on own routes", () => {
    const ONE_ETH = 10n ** 18n;
    // Balance == selected amount, measured gas 0.0005 ETH → capped to balance − gas.
    const CAPPED = ONE_ETH - 500_000_000_000_000n;
    const eth = (): TokenAmount => ({
      token: zeroAddress,
      amount: ONE_ETH,
      chainId: 8453,
      walletAddress: WALLET,
      symbol: "ETH",
      decimals: 18,
    });
    const plan = () =>
      planConsolidation([eth(), erc20(TOKEN_A, ONE_ETH, 8453, WALLET, "AAA")], usdcSpec(USDC_ARBITRUM, 42161, WALLET), [
        WALLET,
      ]);
    const nativeDecision = () =>
      (planned.artifacts as PlanArtifacts).routeDecisions.find((d) => d.token === zeroAddress);
    /** Our router stops quoting native below the selected amount. */
    const ownRefusesCapped = () => {
      const quote = vi.mocked(getOwnQuote).getMockImplementation();
      vi.mocked(getOwnQuote).mockImplementation(async (input, target, ctx) =>
        input.token === zeroAddress && input.amount < ONE_ETH ? null : (quote?.(input, target, ctx) ?? null),
      );
    };

    beforeEach(() => {
      vi.mocked(getNativeBalance).mockResolvedValue(ONE_ETH);
      ownOut.set(zeroAddress, 3_000_000n).set(TOKEN_A, 2_000_000n);
      deloraOut.set(zeroAddress, 2_500_000n).set(TOKEN_A, 1_000_000n);
    });

    test("re-quotes our route with the capped amount", async () => {
      const steps = await plan();

      expect(vi.mocked(getOwnQuote).mock.calls.map(([input]) => input.amount)).toContain(CAPPED);
      const nativeRoute = steps.find((s) => s.type === "route" && s.inputTokens[0].token === zeroAddress);
      expect(nativeRoute?.route?.legs[0].input.amount).toBe(CAPPED);
      expect(nativeRoute?.inputTokens[0].amount).toBe(CAPPED);
      expect(nativeRoute?.route?.ending.kind).toBe("burn");
      expect(nativeDecision()).toMatchObject({ provider: "own", reason: "own-better" });
    });

    test("reserves gas for own routes with the settler-route budget, as execution does", async () => {
      await plan();

      const [, , simOps] = vi.mocked(measureOpsGas).mock.calls[0];
      const ops = simOps.map((s) => s.op);
      expect(ops.filter((op) => op === "settler-route")).toHaveLength(2);
      expect(ops).not.toContain("swap");
    });

    test("falls back to a Delora swap when our route no longer quotes the capped amount", async () => {
      ownRefusesCapped();

      const steps = await plan();

      const swap = steps.find((s) => s.type === "swap") as TransactionStep;
      expect(swap.inputTokens[0]).toMatchObject({ token: zeroAddress, amount: CAPPED });
      // The rest of the per-token-burn group keeps burning in its route.
      const route = steps.find((s) => s.type === "route") as TransactionStep;
      expect(route.inputTokens[0].token).toBe(TOKEN_A);
      expect(route.route?.ending.kind).toBe("burn");
      const bridge = steps.find((s) => s.type === "bridge") as TransactionStep;
      expect(bridge.inputTokens.map((t) => t.provenance)).toEqual([swap.id]);
      expect(nativeDecision()).toMatchObject({ provider: "delora", reason: "no-own-route" });
    });

    test("drops the native when neither provider routes the capped amount", async () => {
      ownRefusesCapped();
      vi.mocked(getSwapQuote).mockImplementation(async (input, output) => {
        const first = Array.isArray(input) ? input[0] : input;
        if (first.token === zeroAddress && first.amount < ONE_ETH) throw new Error("NO_AVAILABLE_QUOTES");
        const amount = deloraOut.get(first.token.toLowerCase());
        if (amount === undefined) throw new Error("NO_AVAILABLE_QUOTES");
        return { ...output, amount };
      });

      const steps = await plan();

      expect(steps.some((s) => s.inputTokens.some((t) => t.token === zeroAddress && s.type !== "gas-topup"))).toBe(
        false,
      );
      expect(steps.filter((s) => s.type === "route").map((s) => s.inputTokens[0].token)).toEqual([TOKEN_A]);
      expect(nativeDecision()).toMatchObject({ provider: "none", reason: "no-own-route" });
    });
  });
});

describe("planConsolidation on Gnosis exits", () => {
  const USDC_MAINNET = usdcSpec(USDC_ETHEREUM, 1, WALLET);
  const gnosisErc20 = (token: Address, wallet: Address, symbol: string) =>
    erc20(token, 10n ** 18n, 100, wallet, symbol);
  const usdcE = (wallet: Address, amount: bigint): TokenAmount => ({
    ...usdcSpec(USDC_GNOSIS, 100, wallet),
    symbol: "USDC.e",
    amount,
  });
  const decisions = () => (planned.artifacts as PlanArtifacts).routeDecisions;

  test("gnosis egress, Safe, own wins: one atomic omnibridge route step, no gnosis-bridge, wait and claim take its output", async () => {
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
    deloraOut.set(TOKEN_A, 1_900_000n).set(TOKEN_B, 2_900_000n);

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, SAFE, "AAA"), gnosisErc20(TOKEN_B, SAFE, "BBB")],
      USDC_MAINNET,
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([100, 1]),
    );

    // Strict Safe custody: the Safe is its own mainnet hub, then the claimed USDC moves to the destination.
    expect(steps.map((s) => s.type)).toEqual(["route", "gnosis-wait", "gnosis-claim", "transfer"]);
    const [route, wait, claim] = steps;
    expect(route.chainId).toBe(100);
    expect(route.route).toMatchObject({
      mode: "atomic",
      outputToken: USDC_GNOSIS,
      ending: { kind: "omnibridge", receiver: SAFE, bridgedToken: USDC_ON_XDAI },
    });
    expect(route.outputToken).toMatchObject({
      token: USDC_ETHEREUM,
      chainId: 1,
      walletAddress: SAFE,
      amount: 5_000_000n,
      provenance: route.id,
    });
    expect(wait.inputTokens.map((t) => t.provenance)).toEqual([route.id]);
    expect(claim.inputTokens.map((t) => t.provenance)).toEqual([route.id]);
    expect(wait.outputToken.amount).toBe(5_000_000n);
    expect(claim.outputToken).toMatchObject({ token: USDC_ETHEREUM, amount: 5_000_000n, walletAddress: SAFE });
    expect(route.execution).toMatchObject({ via: "safe", safeAddress: SAFE });
    expect(getOmnibridgeMinPerTx).toHaveBeenCalledWith("egress", USDC_ON_XDAI);
  });

  test("gnosis egress, Safe whose atomic relay loses a leg to Delora pays out and bridges once", async () => {
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
    deloraOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 1_000_000n);
    vi.mocked(simulateRouteSteps).mockImplementation(async (drafts) =>
      drafts.map((d) => (d.inputTokens.some((t) => t.token === TOKEN_B) ? "reverted" : "ok")),
    );

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, SAFE, "AAA"), gnosisErc20(TOKEN_B, SAFE, "BBB")],
      USDC_MAINNET,
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([100, 1]),
    );

    expect(steps.map((s) => s.type)).toEqual([
      "route",
      "swap",
      "gnosis-bridge",
      "gnosis-wait",
      "gnosis-claim",
      "transfer",
    ]);
    const [route, swap, bridge] = steps;
    expect(route.route?.ending).toEqual({ kind: "payout", recipient: SAFE });
    expect(bridge.inputTokens.map((t) => t.provenance).sort()).toEqual([route.id, swap.id].sort());
  });

  test("gnosis egress, EOA with 3 tokens: own payouts plus one gnosis-bridge, one message", async () => {
    ownOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 2_000_000n).set(TOKEN_C, 3_000_000n);

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, WALLET, "AAA"), gnosisErc20(TOKEN_B, WALLET, "BBB"), gnosisErc20(TOKEN_C, WALLET, "CCC")],
      USDC_MAINNET,
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toEqual([
      "route",
      "route",
      "route",
      "gnosis-bridge",
      "gnosis-wait",
      "gnosis-claim",
    ]);
    const routes = steps.filter((s) => s.type === "route");
    for (const route of routes) {
      expect(route.route).toMatchObject({ mode: "allowance-holder", ending: { kind: "payout", recipient: WALLET } });
      expect(route.outputToken).toMatchObject({ token: USDC_GNOSIS, chainId: 100 });
    }
    const bridge = steps.find((s) => s.type === "gnosis-bridge") as TransactionStep;
    expect(bridge.inputTokens.map((t) => t.provenance).sort()).toEqual(routes.map((r) => r.id).sort());
    expect(bridge.outputToken.amount).toBe(6_000_000n);
  });

  test("gnosis egress, wallet holds USDC.e and WETH: payout plus one gnosis-bridge carrying both", async () => {
    ownOut.set(TOKEN_A, 2_000_000n);
    deloraOut.set(TOKEN_A, 1_000_000n);

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, WALLET, "WETH"), usdcE(WALLET, 7_000_000n)],
      USDC_MAINNET,
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "gnosis-bridge", "gnosis-wait", "gnosis-claim"]);
    const [route, bridge] = steps;
    expect(route.route?.ending).toEqual({ kind: "payout", recipient: WALLET });
    expect(bridge.inputTokens).toEqual([
      expect.objectContaining({ provenance: route.id, amount: 2_000_000n }),
      expect.objectContaining({ token: USDC_GNOSIS, amount: 7_000_000n }),
    ]);
    expect(bridge.outputToken.amount).toBe(9_000_000n);
  });

  test("gnosis egress, held USDC.e keeps a Safe off the relaying shape too", async () => {
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, SAFE, "AAA"), gnosisErc20(TOKEN_B, SAFE, "BBB"), usdcE(SAFE, 7_000_000n)],
      USDC_MAINNET,
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([100, 1]),
    );

    expect(steps.filter((s) => s.type === "gnosis-bridge")).toHaveLength(1);
    expect(steps.filter((s) => s.route?.ending.kind === "omnibridge")).toHaveLength(0);
    // One atomic payout step (one Safe proposal), not one allowance-holder step per token.
    const routes = steps.filter((s) => s.type === "route");
    expect(routes).toHaveLength(1);
    expect(routes[0].route).toMatchObject({ mode: "atomic", ending: { kind: "payout", recipient: SAFE } });
    expect(routes[0].route?.legs.map((l) => l.input.token)).toEqual([TOKEN_A, TOKEN_B]);
  });

  test("gnosis egress, Safe relay below the Omnibridge minimum: one atomic payout step plus one gnosis-bridge", async () => {
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
    vi.mocked(getOmnibridgeMinPerTx).mockResolvedValue(5_000_001n);

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, SAFE, "AAA"), gnosisErc20(TOKEN_B, SAFE, "BBB")],
      USDC_MAINNET,
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([100, 1]),
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "gnosis-bridge", "gnosis-wait", "gnosis-claim", "transfer"]);
    const [route, bridge] = steps;
    expect(route.route).toMatchObject({ mode: "atomic", ending: { kind: "payout", recipient: SAFE } });
    expect(bridge.inputTokens.map((t) => t.provenance)).toEqual([route.id]);
  });

  test("gnosis egress, single-token EOA below the Omnibridge minimum per tx: not relaying", async () => {
    ownOut.set(TOKEN_A, 2_000_000n);
    vi.mocked(getOmnibridgeMinPerTx).mockResolvedValue(2_000_001n);

    const steps = await planConsolidation([gnosisErc20(TOKEN_A, WALLET, "AAA")], USDC_MAINNET, [WALLET]);

    expect(steps.map((s) => s.type)).toEqual(["route", "gnosis-bridge", "gnosis-wait", "gnosis-claim"]);
    expect(steps[0].route?.ending.kind).toBe("payout");
    expect(getOmnibridgeMinPerTx).toHaveBeenCalledWith("egress", USDC_ON_XDAI);
  });

  test("gnosis egress, single-token EOA at the Omnibridge minimum relays in the route", async () => {
    ownOut.set(TOKEN_A, 2_000_000n);
    vi.mocked(getOmnibridgeMinPerTx).mockResolvedValue(2_000_000n);

    const steps = await planConsolidation([gnosisErc20(TOKEN_A, WALLET, "AAA")], USDC_MAINNET, [WALLET]);

    expect(steps.map((s) => s.type)).toEqual(["route", "gnosis-wait", "gnosis-claim"]);
    expect(steps[0].route).toMatchObject({
      mode: "allowance-holder",
      ending: { kind: "omnibridge", receiver: WALLET, bridgedToken: USDC_ON_XDAI },
    });
  });

  test("gnosis egress, Safe relay that drops below the minimum after a dropped leg pays out and bridges once", async () => {
    // 5M clears the minimum before verification; B's leg reverts and Delora can't route it.
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
    vi.mocked(getOmnibridgeMinPerTx).mockResolvedValue(4_000_000n);
    vi.mocked(simulateRouteSteps).mockImplementation(async (drafts) =>
      drafts.map((d) => (d.inputTokens.some((t) => t.token === TOKEN_B) ? "reverted" : "ok")),
    );

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, SAFE, "AAA"), gnosisErc20(TOKEN_B, SAFE, "BBB")],
      USDC_MAINNET,
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([100, 1]),
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "gnosis-bridge", "gnosis-wait", "gnosis-claim", "transfer"]);
    const [route, bridge] = steps;
    expect(route.route).toMatchObject({ mode: "atomic", ending: { kind: "payout", recipient: SAFE } });
    expect(route.inputTokens.map((t) => t.token)).toEqual([TOKEN_A]);
    expect(bridge.inputTokens.map((t) => t.provenance)).toEqual([route.id]);
    expect(bridge.outputToken.amount).toBe(2_000_000n);
  });

  test("gnosis egress, a failed minimum lookup falls back to swap-then-bridge", async () => {
    ownOut.set(TOKEN_A, 2_000_000n);
    vi.mocked(getOmnibridgeMinPerTx).mockRejectedValue(new Error("RPC down"));

    const steps = await planConsolidation([gnosisErc20(TOKEN_A, WALLET, "AAA")], USDC_MAINNET, [WALLET]);

    expect(steps.map((s) => s.type)).toEqual(["route", "gnosis-bridge", "gnosis-wait", "gnosis-claim"]);
  });

  test("gnosis egress, Settler unavailable: Delora swaps plus gnosis-bridge as before, decisions logged settler-unavailable", async () => {
    vi.mocked(getOwnQuote).mockRejectedValue(
      Object.assign(new Error("Settler on chain 100 unavailable"), { name: "SettlerUnavailableError" }),
    );
    deloraOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 2_000_000n);

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, WALLET, "AAA"), gnosisErc20(TOKEN_B, WALLET, "BBB")],
      USDC_MAINNET,
      [WALLET],
    );

    // Snapshot of the plan before Gnosis exits raced (same inputs, base commit).
    expect(steps.map((s) => s.type)).toMatchInlineSnapshot(`
      [
        "swap",
        "swap",
        "gnosis-bridge",
        "gnosis-wait",
        "gnosis-claim",
      ]
    `);
    expect(decisions().map((d) => [d.token, d.provider, d.reason])).toEqual([
      [TOKEN_A, "delora", "settler-unavailable"],
      [TOKEN_B, "delora", "settler-unavailable"],
    ]);
  });

  // Safe-held and address-held tokens can't share a plan, so the relaying wallet here is a
  // single-token EOA rather than a Safe.
  test("gnosis egress, two wallets (one relaying, one bridging): one wait whose inputs are both outputs", async () => {
    ownOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 2_000_000n).set(TOKEN_C, 3_000_000n);

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, OWNER, "AAA"), gnosisErc20(TOKEN_B, WALLET, "BBB"), gnosisErc20(TOKEN_C, WALLET, "CCC")],
      USDC_MAINNET,
      [WALLET, OWNER],
    );

    const relaying = steps.filter((s) => s.route?.ending.kind === "omnibridge");
    const bridges = steps.filter((s) => s.type === "gnosis-bridge");
    expect(relaying).toHaveLength(1);
    expect(relaying[0].inputTokens.map((t) => t.walletAddress)).toEqual([OWNER]);
    expect(relaying[0].route?.ending).toEqual({ kind: "omnibridge", receiver: WALLET, bridgedToken: USDC_ON_XDAI });
    expect(bridges).toHaveLength(1);
    expect(bridges[0].inputTokens.map((t) => t.walletAddress)).toEqual([WALLET, WALLET]);
    expect(bridges[0].outputToken.walletAddress).toBe(WALLET);
    const waits = steps.filter((s) => s.type === "gnosis-wait");
    expect(waits).toHaveLength(1);
    expect(waits[0].inputTokens.map((t) => t.provenance).sort()).toEqual([relaying[0].id, bridges[0].id].sort());
    expect(waits[0].outputToken.amount).toBe(6_000_000n);
    const claim = steps.find((s) => s.type === "gnosis-claim") as TransactionStep;
    expect(claim.inputTokens.map((t) => t.provenance).sort()).toEqual([relaying[0].id, bridges[0].id].sort());
    expect(claim.outputToken).toMatchObject({ amount: 6_000_000n, walletAddress: WALLET });
  });

  test("gnosis egress on a direct route relays the destination token's twin", async () => {
    const GNO_GNOSIS = "0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb" as Address;
    const GNO_MAINNET = "0x6810e776880C02933D47DB1b9fc05908e5386b96" as Address;
    vi.mocked(resolveOmnibridgeTokenPair).mockResolvedValue({ gnosisToken: GNO_GNOSIS, mainnetToken: GNO_MAINNET });
    ownOut.set(TOKEN_A, 2n * 10n ** 18n);

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, WALLET, "AAA")],
      { token: GNO_MAINNET, chainId: 1, walletAddress: WALLET, symbol: "GNO", decimals: 18 },
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "gnosis-wait", "gnosis-claim"]);
    expect(steps[0].route).toMatchObject({
      outputToken: GNO_GNOSIS,
      ending: { kind: "omnibridge", receiver: WALLET, bridgedToken: GNO_GNOSIS },
    });
    expect(steps[0].outputToken).toMatchObject({ token: GNO_MAINNET, chainId: 1, symbol: "GNO", decimals: 18 });
    expect(getOmnibridgeMinPerTx).toHaveBeenCalledWith("egress", GNO_GNOSIS);
  });

  test("gnosis-only plan: Gnosis swaps race with a payout ending", async () => {
    ownOut.set(TOKEN_A, 2_000_000n).set(TOKEN_B, 3_000_000n);
    deloraOut.set(TOKEN_A, 1_000_000n).set(TOKEN_B, 1_000_000n);

    const steps = await planConsolidation(
      [gnosisErc20(TOKEN_A, WALLET, "AAA"), gnosisErc20(TOKEN_B, WALLET, "BBB")],
      { ...usdcSpec(USDC_GNOSIS, 100, WALLET), symbol: "USDC.e" },
      [WALLET],
    );

    expect(steps.map((s) => s.type)).toEqual(["route", "route"]);
    for (const route of steps) {
      expect(route.chainId).toBe(100);
      expect(route.route?.ending).toEqual({ kind: "payout", recipient: WALLET });
    }
    expect(getOmnibridgeMinPerTx).not.toHaveBeenCalled();
  });
});
