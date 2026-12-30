// @vitest-environment node
import { USDC_ETHEREUM as USDC_ADDRESS, USDC_OPTIMISM, WALLET, WBTC_ADDRESS } from "test/test-helpers";
import { type Address, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type AccountsMap,
  type SafeAccount,
  type SmartAccount,
  toAccountsRecord,
  type WalletAccount,
} from "./accounts";
import type { ConsolidationState, TokenAmount, TransactionStep } from "./types";

// Mock external dependencies BEFORE imports (mirrors planning.test.ts)
vi.mock("./delora");
vi.mock("./cctp");
// Own Settler routes never quote here, so every swap stays on Delora as before.
vi.mock("./routing", () => ({ getOwnQuote: vi.fn().mockResolvedValue(null) }));
vi.mock("./public-client", () => ({
  getPublicClient: vi.fn(() => ({
    getCode: vi.fn(({ address }: { address: string }) =>
      // The contract wallets report code everywhere; EOAs report none.
      Promise.resolve(hasCode(address) ? "0x608060" : "0x"),
    ),
  })),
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
// Accept the test's synthetic 0zk address so the Safe-mode Railgun rejection
// (not the address-format validation) is what the test exercises.
vi.mock("./railgun", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./railgun")>()),
  isRailgunAddress: (address?: string) => typeof address === "string" && address.startsWith("0zk"),
  decodeRailgunAddress: () => ({}),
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
    maxFeePerGas: { 1: 20000000000n, 10: 1000000n, 100: 1500000000n, 8453: 10000000n },
    nativeSymbol: { 1: "ETH", 10: "ETH", 100: "XDAI", 8453: "ETH" },
  }),
  estimateChainGasCosts: vi.fn().mockResolvedValue({
    totalGasCost: 100000000000000n,
    maxFeePerGas: 20000000000n,
    perOperation: [],
  }),
  estimateOperationsForChainWallet: vi.fn().mockReturnValue(["swap"]),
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
import { planTopUp } from "./payment-topup";
import { planConsolidation } from "./planning";
import { getPublicClient } from "./public-client";

const SAFE = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa" as Address;
const SAFE_B = "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB" as Address;
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const EXECUTOR2 = "0x4444444444444444444444444444444444444444" as Address;
const SMART = "0x5555555555555555555555555555555555555555" as Address;
const TOKEN_A = "0x00000000000000000000000000000000000000aa" as Address;
const TOKEN_B = "0x00000000000000000000000000000000000000bb" as Address;

const hasCode = (address: string) =>
  [SAFE, SAFE_B, SMART].some((wallet) => wallet.toLowerCase() === address.toLowerCase());

function safeAccount(address: Address, deployedChains: number[], threshold = 2): SafeAccount {
  return {
    kind: "safe",
    address,
    ownerAddress: OWNER,
    deployments: Object.fromEntries(
      deployedChains.map((chainId) => [
        chainId,
        { chainId, owners: [OWNER], threshold, nonce: 0, version: "1.4.1", controlled: true },
      ]),
    ),
    fetchedAt: 0,
  };
}

const mapOf = (...accounts: WalletAccount[]): AccountsMap =>
  new Map(accounts.map((account) => [account.address.toLowerCase(), account]));

const safeAccounts = (deployedChains: number[]): AccountsMap => mapOf(safeAccount(SAFE, deployedChains));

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

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSwapQuoteWithLegs).mockImplementation(async (input, output) => ({
    output: await getSwapQuote(input, output),
    legs: [],
  }));
  // clearAllMocks doesn't reset implementations — re-establish the default
  // (contract wallets have code everywhere, everything else is an EOA) so per-test
  // overrides can't leak forward.
  vi.mocked(getPublicClient).mockImplementation(
    () =>
      ({
        getCode: vi.fn(({ address }: { address: string }) => Promise.resolve(hasCode(address) ? "0x608060" : "0x")),
      }) as never,
  );
});

describe("planConsolidation with a Safe source", () => {
  test("tags Safe steps, batches independent swaps, and leaves the claim untagged", async () => {
    const sourceTokens = [
      erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA"),
      erc20(TOKEN_B, 2n * 10n ** 18n, 10, SAFE, "BBB"),
    ];
    const destinationToken = {
      token: USDC_ADDRESS,
      chainId: 1,
      walletAddress: WALLET,
      symbol: "USDC",
      decimals: 6,
    };

    vi.mocked(getSwapQuote).mockImplementation(async (inputs) => {
      const [first] = Array.isArray(inputs) ? inputs : [inputs];
      return {
        token: USDC_OPTIMISM,
        amount: first.token === TOKEN_A ? 1_000_000n : 2_000_000n,
        chainId: 10,
        walletAddress: SAFE,
        symbol: "USDC",
        decimals: 6,
      };
    });
    vi.mocked(getBridgeFee).mockResolvedValue(0n);

    const steps = await planConsolidation(
      sourceTokens,
      destinationToken,
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([10, 1]),
    );

    const swaps = steps.filter((s) => s.type === "swap");
    const bridge = steps.find((s) => s.type === "bridge");
    const claim = steps.find((s) => s.type === "claim");
    const transfer = steps.find((s) => s.type === "transfer");

    expect(swaps).toHaveLength(2);
    for (const swap of swaps) {
      expect(swap.execution).toMatchObject({
        via: "safe",
        safeAddress: SAFE,
        ownerAddress: OWNER,
        threshold: 2,
        safeVersion: "1.4.1",
      });
    }
    // Independent swaps from the same Safe on the same chain share one batch.
    expect(swaps[0].execution?.batchId).toBe(swaps[1].execution?.batchId);

    // The bridge consumes the swaps' outputs, so it starts its own group.
    expect(bridge?.execution?.via).toBe("safe");
    expect(bridge?.execution?.batchId).not.toBe(swaps[0].execution?.batchId);

    // The CCTP mint is permissionless — never a Safe transaction — but its
    // recipient is the SAFE (strict custody), never the EOA destination.
    expect(claim).toBeDefined();
    expect(claim?.execution).toBeUndefined();
    expect(claim?.outputToken.walletAddress).toBe(SAFE);

    // The EOA destination gets exactly one final transfer from the Safe.
    expect(transfer).toBeDefined();
    expect(transfer?.inputTokens[0].walletAddress).toBe(SAFE);
    expect(transfer?.outputToken.walletAddress).toBe(WALLET);
    expect(transfer?.execution?.via).toBe("safe");

    // Safe exec overhead is charged once per batch group: both swaps share a
    // group so exactly one of them carries the extra gas units.
    const boosted = swaps.filter((s) => (s.estimatedGas?.gasUnits ?? 0n) > 5000n);
    expect(boosted).toHaveLength(1);
  });

  test("rejects a Safe source token on a chain without a controlled deployment", async () => {
    const sourceTokens = [erc20(TOKEN_A, 10n ** 18n, 8453, SAFE, "AAA")];
    const destinationToken = { token: USDC_ADDRESS, chainId: 1, walletAddress: WALLET, symbol: "USDC", decimals: 6 };

    await expect(
      planConsolidation(sourceTokens, destinationToken, [WALLET, OWNER, SAFE], undefined, safeAccounts([10])),
    ).rejects.toThrow(/SafeNotDeployedError.*8453|SafeNotDeployedError.*Base/);
  });

  test("strict custody: an UNCONNECTED EOA destination still gets a Safe intermediate + final transfer", async () => {
    const STRANGER = "0x9999999999999999999999999999999999999999" as Address;
    const sourceTokens = [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")];
    const destinationToken = { token: USDC_ADDRESS, chainId: 1, walletAddress: STRANGER, symbol: "USDC", decimals: 6 };
    vi.mocked(getBridgeFee).mockResolvedValue(0n);

    const steps = await planConsolidation(
      sourceTokens,
      destinationToken,
      [OWNER, SAFE],
      undefined,
      safeAccounts([10, 1]),
    );

    // Bridged USDC mints into the SAFE on mainnet, never onto any EOA.
    const claim = steps.find((s) => s.type === "claim");
    expect(claim?.outputToken.walletAddress).toBe(SAFE);

    const transfer = steps.find((s) => s.type === "transfer");
    expect(transfer?.inputTokens[0].walletAddress).toBe(SAFE);
    expect(transfer?.outputToken.walletAddress).toBe(STRANGER);
    expect(transfer?.execution?.via).toBe("safe");
  });

  test("the final swap pays out directly to the destination wallet — no trailing transfer", async () => {
    const STRANGER = "0x9999999999999999999999999999999999999999" as Address;
    const sourceTokens = [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")];
    // Destination WBTC at an EOA: the Safe executes the final swap and the
    // router delivers WBTC straight to the destination — full actual amount,
    // one Safe transaction, no transfer step and no floor dust.
    const destinationToken = { token: WBTC_ADDRESS, chainId: 1, walletAddress: STRANGER, symbol: "WBTC", decimals: 8 };

    vi.mocked(getSwapQuote).mockImplementation(async (_inputs, output) => ({
      token: WBTC_ADDRESS,
      amount: 100_000n,
      chainId: 1,
      // Delora delivers to the quote target's wallet — the destination EOA.
      walletAddress: (output as TokenAmount).walletAddress,
      symbol: "WBTC",
      decimals: 8,
    }));
    vi.mocked(getBridgeFee).mockResolvedValue(0n);

    const steps = await planConsolidation(
      sourceTokens,
      destinationToken,
      [OWNER, SAFE],
      undefined,
      safeAccounts([10, 1]),
    );

    // Custody: the mint still lands on the SAFE...
    const claim = steps.find((s) => s.type === "claim");
    expect(claim?.outputToken.walletAddress).toBe(SAFE);

    // ...and the Safe-executed final swap pays the destination directly.
    const finalSwap = steps.find((s) => s.type === "swap" && s.chainId === 1);
    expect(finalSwap?.execution?.via).toBe("safe");
    expect(finalSwap?.inputTokens[0].walletAddress).toBe(SAFE);
    expect(finalSwap?.outputToken.walletAddress).toBe(STRANGER);
    expect(steps.filter((s) => s.type === "transfer")).toHaveLength(0);
  });

  test("rejects a destination chain where no candidate Safe is controlled", async () => {
    const sourceTokens = [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")];
    // Destination on Base: the Safe is controlled on Optimism only, and the
    // destination is a plain EOA — no Safe can custody the bridged funds.
    const destinationToken = { token: USDC_ADDRESS, chainId: 8453, walletAddress: WALLET, symbol: "USDC", decimals: 6 };
    vi.mocked(getBridgeFee).mockResolvedValue(0n);

    await expect(
      planConsolidation(sourceTokens, destinationToken, [WALLET, OWNER, SAFE], undefined, safeAccounts([10])),
    ).rejects.toThrow(new RegExp(`Safe ${SAFE} isn't on Base`));
  });

  test("a Safe and an account together are still refused", async () => {
    const sourceTokens = [
      erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC"),
      erc20(USDC_OPTIMISM, 5_000_000n, 10, WALLET, "USDC"),
    ];
    const destinationToken = { token: USDC_ADDRESS, chainId: 1, walletAddress: WALLET, symbol: "USDC", decimals: 6 };

    await expect(
      planConsolidation(sourceTokens, destinationToken, [WALLET, OWNER, SAFE], undefined, safeAccounts([10, 1])),
    ).rejects.toThrow(/A Safe and your wallets can't be used in the same run/);
  });

  test("Railgun destinations work with Safe-held sources: the SAFE shields (no EOA custody)", async () => {
    const sourceTokens = [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")];
    const destinationToken = {
      token: USDC_ADDRESS,
      chainId: 1,
      walletAddress: "0x0000000000000000000000000000000000000000" as Address,
      symbol: "USDC",
      decimals: 6,
      railgunAddress:
        "0zk1qyqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
    };
    vi.mocked(getBridgeFee).mockResolvedValue(0n);

    const steps = await planConsolidation(
      sourceTokens,
      destinationToken,
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([10, 1]),
    );

    // Bridged USDC mints into the SAFE (Safe mode: the intermediate is a
    // source Safe controlled on the destination chain)...
    const claim = steps.find((s) => s.type === "claim");
    expect(claim?.outputToken.walletAddress).toBe(SAFE);

    // ...and the SAFE itself deposits into Railgun as a Safe transaction —
    // the shield key comes from the owner EOA's signature, never the funds.
    const shield = steps.find((s) => s.type === "shield");
    expect(shield).toBeDefined();
    expect(shield?.inputTokens[0].walletAddress).toBe(SAFE);
    expect(shield?.execution?.via).toBe("safe");
    expect(shield?.railgunAddress).toBe(destinationToken.railgunAddress);
  });

  test("still rejects unregistered contract wallets, pointing at the Safe flow", async () => {
    const CONTRACT = "0xCcCCccccCCCCcCCCCCCcCcCcCCCcCcccccccCccC" as Address;
    vi.mocked(getPublicClient).mockImplementation(
      () =>
        ({
          getCode: vi.fn(({ address }: { address: string }) =>
            Promise.resolve(address.toLowerCase() === CONTRACT.toLowerCase() ? "0x608060" : "0x"),
          ),
        }) as never,
    );

    const sourceTokens = [erc20(TOKEN_A, 10n ** 18n, 10, CONTRACT, "AAA")];
    const destinationToken = { token: USDC_ADDRESS, chainId: 1, walletAddress: WALLET, symbol: "USDC", decimals: 6 };

    await expect(
      planConsolidation(sourceTokens, destinationToken, [WALLET, CONTRACT], undefined, undefined),
    ).rejects.toThrow(/We don't know the wallet.*Safes page/s);
  });
});

describe("separate executor when the owner lacks gas", () => {
  const USDC_DEST = { token: USDC_OPTIMISM, chainId: 10, walletAddress: WALLET, symbol: "USDC", decimals: 6 };

  /** Per-(chain, wallet) balances; anything unlisted is broke. */
  function mockBalances(table: Record<string, bigint>) {
    vi.mocked(getNativeBalance).mockImplementation(async (chain, wallet) => {
      return table[`${chain.id}:${wallet.toLowerCase()}`] ?? 0n;
    });
  }

  afterEach(() => {
    // Restore the module-level default (10 ETH everywhere) — clearAllMocks
    // clears calls, not implementations, so an override would leak forward.
    vi.mocked(getNativeBalance).mockReset().mockResolvedValue(10_000_000_000_000_000_000n);
  });

  test("stamps a funded connected EOA as executor instead of refueling the owner", async () => {
    const sourceTokens = [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")];
    mockBalances({
      [`10:${OWNER.toLowerCase()}`]: 0n, // the signer can't pay execTransaction gas
      [`10:${EXECUTOR2.toLowerCase()}`]: 5n * 10n ** 18n,
      [`10:${WALLET.toLowerCase()}`]: 1n * 10n ** 18n,
    });

    const steps = await planConsolidation(
      sourceTokens,
      USDC_DEST,
      [WALLET, OWNER, EXECUTOR2, SAFE],
      undefined,
      safeAccounts([10]),
    );

    const transfer = steps.find((s) => s.type === "transfer");
    expect(transfer?.execution).toMatchObject({ via: "safe", ownerAddress: OWNER });
    // Richest sufficient candidate wins (EXECUTOR2 over the 1-ETH destination).
    expect(transfer?.execution?.via === "safe" && transfer.execution.executorAddress).toBe(EXECUTOR2);
    expect(steps.filter((s) => s.type === "gas-topup")).toHaveLength(0);
  });

  test("a Safe run can still have its fees paid by another connected account, never by a smart wallet", async () => {
    const smart: SmartAccount = {
      kind: "smart",
      address: SMART,
      deployments: { 10: { chainId: 10, atomic: "supported" } },
      fetchedAt: 0,
    };
    // The smart wallet has the most, but only plain accounts submit for a Safe.
    mockBalances({
      [`10:${SMART.toLowerCase()}`]: 50n * 10n ** 18n,
      [`10:${EXECUTOR2.toLowerCase()}`]: 1n * 10n ** 18n,
    });

    const steps = await planConsolidation(
      [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")],
      USDC_DEST,
      [SMART, OWNER, EXECUTOR2, SAFE],
      undefined,
      mapOf(safeAccount(SAFE, [10]), smart),
    );

    expect(steps.map((s) => s.type)).toEqual(["transfer"]);
    expect(steps[0].execution).toMatchObject({ via: "safe", safeAddress: SAFE, executorAddress: EXECUTOR2 });
  });

  test("a funded owner keeps executing itself — no stamp, no top-up", async () => {
    const sourceTokens = [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")];
    mockBalances({
      [`10:${OWNER.toLowerCase()}`]: 1n * 10n ** 18n,
      [`10:${EXECUTOR2.toLowerCase()}`]: 5n * 10n ** 18n,
    });

    const steps = await planConsolidation(
      sourceTokens,
      USDC_DEST,
      [WALLET, OWNER, EXECUTOR2, SAFE],
      undefined,
      safeAccounts([10]),
    );

    const transfer = steps.find((s) => s.type === "transfer");
    expect(transfer?.execution?.via === "safe" && transfer.execution.executorAddress).toBeUndefined();
    expect(steps.filter((s) => s.type === "gas-topup")).toHaveLength(0);
  });

  test("no funded candidate on the chain → falls back to refueling the owner", async () => {
    const sourceTokens = [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")];
    // Everyone is broke on chain 10; WALLET holds 10 POL on Polygon, so the
    // refuel fallback bridges gas to the owner instead.
    mockBalances({
      [`137:${WALLET.toLowerCase()}`]: 10n * 10n ** 18n,
    });
    vi.mocked(getGasRefuelQuote).mockResolvedValue({
      provider: "delora",
      fromChainId: 137,
      toChainId: 10,
      depositWei: 5_500_000_000_000_000n,
      expectedWei: 2_000_000_000_000_000n,
      minDeliveredWei: 2_000_000_000_000_000n,
      tx: { to: EXECUTOR2, data: "0x" as `0x${string}`, value: 5_500_000_000_000_000n },
    });

    const steps = await planConsolidation(
      sourceTokens,
      USDC_DEST,
      [WALLET, OWNER, EXECUTOR2, SAFE],
      undefined,
      safeAccounts([10]),
    );

    const topUp = steps.find((s) => s.type === "gas-topup");
    expect(topUp).toBeDefined();
    expect(topUp?.gasTopUpDestinations?.some((d) => d.chainId === 10 && d.address === OWNER)).toBe(true);
    const transfer = steps.find((s) => s.type === "transfer");
    expect(transfer?.execution?.via === "safe" && transfer.execution.executorAddress).toBeUndefined();
  });

  test("the owner of a receiving Safe doesn't pay for gas while it isn't connected", async () => {
    // The owner has the most, so it would be picked first.
    mockBalances({
      [`10:${OWNER.toLowerCase()}`]: 50n * 10n ** 18n,
      [`137:${WALLET.toLowerCase()}`]: 10n * 10n ** 18n,
    });
    vi.mocked(getGasRefuelQuote).mockResolvedValue({
      provider: "delora",
      fromChainId: 137,
      toChainId: 10,
      depositWei: 5_500_000_000_000_000n,
      expectedWei: 2_000_000_000_000_000n,
      minDeliveredWei: 2_000_000_000_000_000n,
      tx: { to: EXECUTOR2, data: "0x" as `0x${string}`, value: 5_500_000_000_000_000n },
    });
    const payer = async (connected: Address[]) => {
      const [topUp] = await planConsolidation(
        [erc20(USDC_OPTIMISM, 5_000_000n, 10, WALLET, "USDC")],
        { ...USDC_DEST, walletAddress: SAFE },
        connected,
        undefined,
        safeAccounts([10]),
      );
      expect(topUp.type).toBe("gas-topup");
      return topUp.inputTokens[0].walletAddress;
    };
    expect(await payer([WALLET, SAFE])).toBe(WALLET);
    expect(await payer([WALLET, OWNER, SAFE])).toBe(OWNER);
  });

  test("full pipeline: stamps only the chains where the owner is broke", async () => {
    const sourceTokens = [erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA")];
    const destinationToken = { token: USDC_ADDRESS, chainId: 1, walletAddress: WALLET, symbol: "USDC", decimals: 6 };
    vi.mocked(getSwapQuote).mockResolvedValue({
      token: USDC_OPTIMISM,
      amount: 5_000_000n,
      chainId: 10,
      walletAddress: SAFE,
      symbol: "USDC",
      decimals: 6,
    });
    vi.mocked(getBridgeFee).mockResolvedValue(0n);
    mockBalances({
      [`10:${OWNER.toLowerCase()}`]: 0n, // broke on the source chain...
      [`1:${OWNER.toLowerCase()}`]: 1n * 10n ** 18n, // ...but funded on mainnet
      [`10:${EXECUTOR2.toLowerCase()}`]: 5n * 10n ** 18n,
    });

    const steps = await planConsolidation(
      sourceTokens,
      destinationToken,
      [WALLET, OWNER, EXECUTOR2, SAFE],
      undefined,
      safeAccounts([10, 1]),
    );

    // Chain-10 Safe steps (swap, bridge) get the separate executor...
    const chain10Safe = steps.filter((s) => s.chainId === 10 && s.execution?.via === "safe");
    expect(chain10Safe.length).toBeGreaterThan(0);
    for (const step of chain10Safe) {
      expect(step.execution?.via === "safe" && step.execution.executorAddress).toBe(EXECUTOR2);
    }
    // ...while mainnet Safe steps stay with the funded owner.
    const chain1Safe = steps.filter((s) => s.chainId === 1 && s.execution?.via === "safe");
    expect(chain1Safe.length).toBeGreaterThan(0);
    for (const step of chain1Safe) {
      expect(step.execution?.via === "safe" && step.execution.executorAddress).toBeUndefined();
    }
    expect(steps.filter((s) => s.type === "gas-topup")).toHaveLength(0);
  });
});

/** Every swap brings `amount` of what was asked for, to the wallet it was asked for. */
const quoteOf = (amount: bigint) =>
  vi.mocked(getSwapQuote).mockImplementation(async (_inputs, output) => ({ ...(output as TokenAmount), amount }));

const on = (chainId: number, walletAddress: Address, token = USDC_ADDRESS, symbol = "USDC", decimals = 6) => ({
  token,
  chainId,
  walletAddress,
  symbol,
  decimals,
});

describe("planConsolidation from accounts to a Safe", () => {
  beforeEach(() => {
    vi.mocked(getBridgeFee).mockResolvedValue(0n);
    quoteOf(100_000n);
  });

  const bridgedAndSwapped = () =>
    planConsolidation(
      [erc20(USDC_OPTIMISM, 5_000_000n, 10, WALLET, "USDC")],
      on(1, SAFE, WBTC_ADDRESS, "WBTC", 8),
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([1]),
    );

  test("accounts to a Safe: no step is signed by the Safe", async () => {
    const steps = await bridgedAndSwapped();

    expect(steps.map((s) => s.type)).toEqual(["bridge", "attestation", "claim", "swap", "transfer"]);
    for (const step of steps) {
      expect(step.execution).toBeUndefined();
      for (const input of step.inputTokens) expect(input.walletAddress).toBe(WALLET);
    }
    // Nothing reaches the Safe before the last step.
    for (const step of steps.slice(0, -1)) expect(step.outputToken.walletAddress).toBe(WALLET);
  });

  test("accounts to a Safe: the last step pays the Safe the full amount", async () => {
    const swapped = (await bridgedAndSwapped()).at(-1);
    expect(swapped).toMatchObject({ type: "transfer", chainId: 1 });
    expect(swapped?.outputToken).toMatchObject({ token: WBTC_ADDRESS, amount: 100_000n, walletAddress: SAFE });

    // Two accounts that already hold the token there: one gathers, and the Safe is paid once.
    const steps = await planConsolidation(
      [erc20(USDC_ADDRESS, 3_000_000n, 1, WALLET, "USDC"), erc20(USDC_ADDRESS, 2_000_000n, 1, EXECUTOR2, "USDC")],
      on(1, SAFE),
      [WALLET, EXECUTOR2, OWNER, SAFE],
      undefined,
      safeAccounts([1]),
    );
    expect(steps.filter((s) => s.outputToken.walletAddress === SAFE)).toEqual([steps.at(-1)]);
    expect(steps.at(-1)?.outputToken).toMatchObject({ amount: 5_000_000n, walletAddress: SAFE });
    expect(steps.some((s) => s.execution)).toBe(false);
  });

  test("accounts to a Safe on a network where it isn't deployed is refused", async () => {
    for (const connected of [
      [WALLET, SAFE],
      [WALLET], // also when the caller leaves the Safe out
    ]) {
      await expect(
        planConsolidation(
          [erc20(USDC_OPTIMISM, 5_000_000n, 10, WALLET, "USDC")],
          on(1, SAFE),
          connected,
          undefined,
          safeAccounts([10]),
        ),
      ).rejects.toThrow(/SafeNotDeployedError.*Ethereum/);
    }
  });

  test("a payment from accounts to a Safe of one's own is refused where that Safe isn't", async () => {
    const pay = (chains: number[]) =>
      planConsolidation(
        [erc20(USDC_ADDRESS, 5_000_000n, 1, WALLET, "USDC")],
        on(1, WALLET),
        [WALLET, SAFE],
        undefined,
        safeAccounts(chains),
        undefined,
        undefined,
        { recipient: SAFE, amount: 4_000_000n },
      );
    await expect(pay([10])).rejects.toThrow(/SafeNotDeployedError.*Ethereum/);
    const steps = await pay([1]);
    expect(steps).toHaveLength(1);
    expect(steps[0].execution).toBeUndefined();
    // Known as deployed, but there is no code anymore.
    vi.mocked(getPublicClient).mockImplementation(() => ({ getCode: vi.fn().mockResolvedValue("0x") }) as never);
    await expect(pay([1])).rejects.toThrow(/SafeNotDeployedError.*no contract code/);
  });

  test("a Safe on Gnosis only can receive: the account does the mainnet hop", async () => {
    const steps = await planConsolidation(
      [erc20(USDC_OPTIMISM, 50_000_000n, 10, WALLET, "USDC")],
      on(100, SAFE, TOKEN_B, "BBB", 18),
      [WALLET, OWNER, SAFE],
      undefined,
      safeAccounts([100]),
    );

    expect(steps.some((s) => s.type === "gnosis-bridge")).toBe(true);
    expect(steps.some((s) => s.execution)).toBe(false);
    expect(steps.filter((s) => s.outputToken.walletAddress === SAFE)).toEqual([steps.at(-1)]);
  });
});

describe("one Safe per run", () => {
  beforeEach(() => {
    vi.mocked(getBridgeFee).mockResolvedValue(0n);
    quoteOf(100_000n);
  });
  const CONNECTED = [WALLET, OWNER, SAFE, SAFE_B];

  test("sources from two Safes are refused", async () => {
    await expect(
      planConsolidation(
        [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC"), erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE_B, "USDC")],
        on(1, WALLET),
        CONNECTED,
        undefined,
        mapOf(safeAccount(SAFE, [1, 10]), safeAccount(SAFE_B, [1, 10])),
      ),
    ).rejects.toThrow(/one Safe at a time/i);
  });

  test("Safe A to Safe B: A does all the work, B only receives", async () => {
    const steps = await planConsolidation(
      [
        erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC"),
        erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA"),
        erc20(WBTC_ADDRESS, 7n, 1, SAFE, "WBTC"),
      ],
      on(1, SAFE_B, WBTC_ADDRESS, "WBTC", 8),
      CONNECTED,
      undefined,
      mapOf(safeAccount(SAFE, [1, 10]), safeAccount(SAFE_B, [1, 10])),
    );

    const signed = steps.filter((s) => s.execution);
    expect(signed.map((s) => s.type)).toEqual(["swap", "bridge", "swap", "transfer"]);
    for (const step of signed) expect(step.execution).toMatchObject({ via: "safe", safeAddress: SAFE });
    for (const step of steps) {
      for (const input of step.inputTokens) expect(input.walletAddress).toBe(SAFE);
    }
    const toB = steps.filter((s) => s.outputToken.walletAddress !== SAFE);
    expect(toB.map((s) => [s.type, s.outputToken.walletAddress])).toEqual([
      ["swap", SAFE_B],
      ["transfer", SAFE_B],
    ]);
  });

  test("the same Safe batches fresh and already charged USDC with separate fee terms", async () => {
    const steps = await planConsolidation(
      [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC"), erc20(USDC_ADDRESS, 1_000_000n, 1, SAFE, "USDC")],
      on(1, WALLET, WBTC_ADDRESS, "WBTC", 8),
      CONNECTED,
      undefined,
      mapOf(safeAccount(SAFE.toLowerCase() as Address, [1, 10])),
    );
    const swaps = steps.filter((s) => s.type === "swap");
    expect(swaps).toHaveLength(2);
    expect(swaps[0].execution?.batchId).toBe(swaps[1].execution?.batchId);
    expect(swaps.map((s) => s.inputTokens[0].walletAddress)).toEqual([SAFE, SAFE]);
    expect(swaps.filter((s) => s.inputTokens[0].provenance)).toHaveLength(1);
    expect(steps.find((s) => s.type === "bridge")?.bridgeFeeMode).toBe("batch");
  });

  test("Safe A to a network where only B exists is refused and says A isn't on that network", async () => {
    await expect(
      planConsolidation(
        [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")],
        on(1, SAFE_B),
        CONNECTED,
        undefined,
        mapOf(safeAccount(SAFE, [10]), safeAccount(SAFE_B, [1, 10])),
      ),
    ).rejects.toThrow(new RegExp(`PlanningError: Safe ${SAFE} isn't on Ethereum`));
  });

  test("the Safe's code on the destination network is read again before money is sent there", async () => {
    vi.mocked(getPublicClient).mockImplementation(
      (chainId) =>
        ({
          getCode: vi.fn(({ address }: { address: string }) =>
            Promise.resolve(hasCode(address) && chainId !== 1 ? "0x608060" : "0x"),
          ),
        }) as never,
    );
    await expect(
      planConsolidation(
        [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")],
        on(1, WALLET),
        CONNECTED,
        undefined,
        safeAccounts([1, 10]),
      ),
    ).rejects.toThrow(/SafeNotDeployedError.*no contract code on Ethereum/);
  });

  test("a token of a Safe on a network it doesn't control is refused", async () => {
    const safe = safeAccount(SAFE, [1, 10]);
    safe.deployments[10].controlled = false;
    for (const destination of [on(1, SAFE), on(1, WALLET), on(10, WALLET, USDC_OPTIMISM)]) {
      await expect(
        planConsolidation(
          [erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC")],
          destination,
          CONNECTED,
          undefined,
          mapOf(safe),
        ),
      ).rejects.toThrow(/SafeNotDeployedError/);
    }
  });

  test("a Gnosis route from a Safe that isn't on mainnet is refused", async () => {
    await expect(
      planConsolidation(
        [erc20(USDC_OPTIMISM, 50_000_000n, 10, SAFE, "USDC")],
        on(100, WALLET),
        CONNECTED,
        undefined,
        safeAccounts([10, 100]),
      ),
    ).rejects.toThrow(/mainnet hop.*isn't\s+deployed/s);
  });

  test("a swap that would bring a Safe's money to another wallet on the way is refused", async () => {
    vi.mocked(getSwapQuote).mockImplementation(async (_inputs, output) => ({
      ...(output as TokenAmount),
      amount: 100_000n,
      walletAddress: OWNER,
    }));
    await expect(
      planConsolidation(
        [erc20(TOKEN_A, 10n ** 18n, 10, SAFE, "AAA")],
        on(1, WALLET),
        CONNECTED,
        undefined,
        safeAccounts([1, 10]),
      ),
    ).rejects.toThrow(new RegExp(`money from Safe ${SAFE} can't go through another wallet`));
  });
});

describe("a payment from a Safe", () => {
  const ETH = 10n ** 18n;
  const RECIPIENT = "0x9e2100000000000000000000000000000000b7d4" as Address;
  const accounts = mapOf(safeAccount(SAFE, [1, 10]), safeAccount(SAFE_B, [1, 10]));
  const pay = (sources: TokenAmount[], holding: ReturnType<typeof on>, amount: bigint, recipient = RECIPIENT) =>
    planConsolidation(sources, holding, [WALLET, OWNER, SAFE, SAFE_B], undefined, accounts, undefined, undefined, {
      recipient,
      amount,
    });

  beforeEach(() => {
    vi.mocked(getBridgeFee).mockResolvedValue(0n);
    quoteOf(3_000_000n);
  });

  test("a payment from a Safe gathers in that Safe and pays last, in its own batch", async () => {
    const steps = await pay(
      [
        erc20(USDC_OPTIMISM, 5_000_000n, 10, SAFE, "USDC"),
        erc20(TOKEN_A, ETH, 1, SAFE, "AAA"),
        erc20(USDC_ADDRESS, 1_000_000n, 1, SAFE, "USDC"),
      ],
      on(1, SAFE),
      8_500_000n,
    );

    expect(steps.map((s) => s.type)).toEqual(["bridge", "attestation", "claim", "swap", "transfer"]);
    const payment = steps[4];
    expect(payment).toMatchObject({ exactAmount: 8_500_000n, execution: { via: "safe", safeAddress: SAFE } });
    expect(payment.outputToken).toMatchObject({ amount: 8_500_000n, walletAddress: RECIPIENT });
    for (const step of steps) for (const input of step.inputTokens) expect(input.walletAddress).toBe(SAFE);
    for (const step of steps.slice(0, -1)) {
      expect(step.outputToken.walletAddress).toBe(SAFE);
      expect(step.execution?.batchId).not.toBe(payment.execution?.batchId);
    }
  });

  test("a Safe pays its whole ETH balance: its owner pays the fee", async () => {
    vi.mocked(getNativeBalance).mockImplementation(async (_chain, wallet) => (wallet === SAFE ? ETH : 10n * ETH));
    const eth = on(1, SAFE, zeroAddress, "ETH", 18);
    const steps = await pay([erc20(zeroAddress, ETH, 1, SAFE, "ETH")], eth, ETH);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ exactAmount: ETH, execution: { via: "safe", safeAddress: SAFE } });

    // Short by the amount alone, never by a fee.
    await expect(pay([erc20(zeroAddress, ETH, 1, SAFE, "ETH")], eth, ETH + 5n)).rejects.toMatchObject({ missing: 5n });
    vi.mocked(getNativeBalance)
      .mockReset()
      .mockResolvedValue(10n * ETH);
  });

  test("a top-up from that same Safe plans, as the run page asks for it", async () => {
    const payment = (await pay([erc20(USDC_ADDRESS, 5_000_000n, 1, SAFE, "USDC")], on(1, SAFE), 4_000_000n))[0];
    const paused: ConsolidationState = {
      id: "run-1",
      kind: "payment",
      plan: [payment],
      currentStepIndex: 0,
      status: "paused",
      results: {},
      sourceTokens: payment.inputTokens,
      destinationToken: on(1, SAFE),
      accounts: toAccountsRecord(accounts),
      payment: { recipient: RECIPIENT, amount: 4_000_000n },
      createdAt: 1,
      updatedAt: 1,
    };
    // Only the owner is connected: a Safe never is.
    const steps = await planTopUp(paused, erc20(TOKEN_A, ETH, 10, SAFE, "AAA"), [OWNER]);

    expect(steps.map((s) => s.type)).toEqual(["swap", "bridge", "attestation", "claim"]);
    for (const step of steps) {
      for (const input of step.inputTokens) expect(input.walletAddress).toBe(SAFE);
      expect(step.outputToken.walletAddress).toBe(SAFE);
      if (step.execution) expect(step.execution).toMatchObject({ via: "safe", safeAddress: SAFE });
    }
  });

  test("it is refused when it would gather anywhere else, or use other money", async () => {
    const inA = erc20(USDC_ADDRESS, 5_000_000n, 1, SAFE, "USDC");
    const inB = { ...inA, walletAddress: SAFE_B };
    const inWallet = { ...inA, walletAddress: WALLET };
    await expect(pay([inA], on(1, WALLET), 1_000_000n)).rejects.toThrow(/PlanningError.*gather/);
    await expect(pay([inA], on(1, SAFE_B), 1_000_000n)).rejects.toThrow(/PlanningError.*gather/);
    await expect(pay([inWallet], on(1, SAFE), 1_000_000n)).rejects.toThrow(/PlanningError.*gather/);
    await expect(pay([inA, inB], on(1, SAFE), 1_000_000n)).rejects.toThrow(/one Safe at a time/i);
    await expect(pay([inA, inWallet], on(1, SAFE), 1_000_000n)).rejects.toThrow(/same run/);
    await expect(pay([inA], on(1, SAFE), 1_000_000n, SAFE)).rejects.toThrow(/Choose a different recipient/);
    await expect(pay([inA], on(8453, SAFE), 1_000_000n)).rejects.toThrow(/Safe.*Base/);
  });
});
