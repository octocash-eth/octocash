import {
  type Account,
  type Address,
  type Chain,
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  type Hex,
  type HttpTransport,
  pad,
  parseAbi,
  type WalletClient,
  zeroAddress,
} from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { consumeGenerator, WALLET } from "../../test/test-helpers";
import type { ConsolidationState, RouteStepData, TokenAmount, TransactionStep } from "./types";

// Routing, Circle and the account transports are mocked: these tests cover the
// route step's orchestration in execution.ts (guard, re-search, drift, send,
// output attribution), not the calldata (route-calls.test.ts) or transports.
vi.mock("./routing", () => ({
  getOwnQuote: vi.fn(),
  buildRouteCalls: vi.fn(),
  simulateRouteDelivery: vi.fn(),
}));
vi.mock("./routing/settler-guard", () => ({
  getLiveSettler: vi.fn(),
  invalidateLiveSettler: vi.fn(),
}));
vi.mock("./cctp");
// Automocking would empty the exported event ABI arrays; keep non-functions real.
vi.mock("./omnibridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./omnibridge")>();
  return Object.fromEntries(
    Object.entries(actual).map(([key, value]) => [key, typeof value === "function" ? vi.fn() : value]),
  );
});
vi.mock("./gas-refuel");
vi.mock("./delora", async () => {
  const actual = await vi.importActual<typeof import("./delora")>("./delora");
  return { ...actual, getSwapQuote: vi.fn(), executeDeloraSwap: vi.fn(), buildDeloraCalls: vi.fn() };
});
vi.mock("./gas-estimation", async () => {
  const actual = await vi.importActual<typeof import("./gas-estimation")>("./gas-estimation");
  return { ...actual, fetchMaxFeePerGas: vi.fn().mockResolvedValue(1_000_000_000n) };
});
vi.mock("./safe-send-calls", async () => {
  const actual = await vi.importActual<typeof import("./safe-send-calls")>("./safe-send-calls");
  return { ...actual, prepareStepSendCalls: vi.fn() };
});
vi.mock("./public-client", () => ({
  getPublicClient: vi.fn(() => ({ readContract: vi.fn().mockResolvedValue(2n ** 128n) })),
  retryOnRateLimit: vi.fn(<T>(fn: () => Promise<T>) => fn()),
}));
vi.mock("./gas", () => ({ getNativeBalance: vi.fn().mockResolvedValue(2n ** 128n) }));
vi.mock("./errors", async () => {
  const actual = await vi.importActual<typeof import("./errors")>("./errors");
  return { ...actual, createTransactionError: vi.fn(actual.createTransactionError) };
});

import { tokenMessenger } from "~/data/cctp-contracts";
import { HOME_OMNIBRIDGE, USDC_ON_XDAI } from "~/data/omnibridge-contracts";
import { PINNED_SETTLER } from "~/data/settler";
import { executeCCTPMint, getBridgeFee, retrieveAttestations } from "./cctp";
import { createTransactionError } from "./errors";
import { estimateRemainingChainOps, executeConsolidationPlan, QuoteDriftError } from "./execution";
import { getNativeBalance } from "./gas";
import { omnibridgeInitiatedAbi, retrieveOmnibridgeClaims } from "./omnibridge";
import { getPublicClient } from "./public-client";
import { buildRouteCalls, getOwnQuote, simulateRouteDelivery } from "./routing";
import { getLiveSettler, invalidateLiveSettler } from "./routing/settler-guard";
import type { QuotedHop, Route } from "./routing/types";
import { prepareStepSendCalls, type StepSendHooks } from "./safe-send-calls";

const BASE = 8453;
const ARB = 42161;
const SETTLER = PINNED_SETTLER[BASE];
const SAFE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const WETH = "0x4200000000000000000000000000000000000006" as Address;
const DAI = "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb" as Address;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" as Address;

const walletClient = {
  account: { address: WALLET } as Account,
  chain: { id: BASE } as Chain,
} as unknown as WalletClient<HttpTransport, Chain, Account>;

const afterFee = (x: bigint) => x - (x * 1_000n) / 1_000_000n;

/** Quoted output for `amount` of `tokenIn`, at a fixed rate per input token. */
const RATE: Record<string, (amount: bigint) => bigint> = {
  [WETH.toLowerCase()]: (a) => (a * 3_000n) / 10n ** 12n, // 1 WETH -> 3000 USDC
  [zeroAddress]: (a) => (a * 3_000n) / 10n ** 12n,
  [DAI.toLowerCase()]: (a) => (a * 999n) / 10n ** 15n, // 1 DAI -> 0.999 USDC
  [USDC_BASE.toLowerCase()]: (a) => (a * 10n ** 18n) / 3_000_000_000n, // 3000 USDC -> 1 WETH
};
let rateFactor = { num: 1n, den: 1n };

const route = (tokenIn: Address, tokenOut: Address, amountIn: bigint, amountOut: bigint): Route => {
  const hop: QuotedHop = {
    venue: "uniswap-v3",
    tokenIn: tokenIn === zeroAddress ? WETH : tokenIn,
    tokenOut,
    fee: 500,
    forkId: 0,
    amountIn,
    amountOut,
    gasUnits: 100_000n,
  };
  return { chainId: BASE, tokenIn, tokenOut, amountIn, amountOut, hops: [hop], gasUnits: 100_000n };
};

const token = (address: Address, amount: bigint, wallet: Address = WALLET, extra: Partial<TokenAmount> = {}) => ({
  token: address,
  amount,
  chainId: BASE,
  walletAddress: wallet,
  symbol: "TKN",
  decimals: 18,
  ...extra,
});

function routeStep(opts: {
  id?: string;
  mode: RouteStepData["mode"];
  inputs: TokenAmount[];
  burn?: boolean;
  wallet?: Address;
  quotedAt?: number;
  safe?: boolean;
}): TransactionStep {
  const id = opts.id ?? "step-1";
  const wallet = opts.wallet ?? WALLET;
  const legs = opts.inputs.map((input) => ({
    input,
    route: route(input.token, USDC_BASE, input.amount, RATE[input.token.toLowerCase()](input.amount)),
  }));
  const net = afterFee(legs.reduce((sum, l) => sum + l.route.amountOut, 0n));
  const outputToken: TokenAmount = opts.burn
    ? { token: USDC_ARB, amount: net - BRIDGE_FEE, chainId: ARB, walletAddress: WALLET, symbol: "USDC", decimals: 6 }
    : { token: USDC_BASE, amount: net, chainId: BASE, walletAddress: wallet, symbol: "USDC", decimals: 6 };
  return {
    id,
    type: "route",
    status: "pending",
    chainId: BASE,
    inputTokens: opts.inputs as [TokenAmount, ...TokenAmount[]],
    outputToken: { ...outputToken, provenance: id },
    quotedAt: opts.quotedAt ?? Date.now(),
    route: {
      mode: opts.mode,
      settler: SETTLER,
      legs,
      outputToken: USDC_BASE,
      ending: opts.burn
        ? { kind: "burn", destinationChainId: ARB, mintRecipient: WALLET }
        : { kind: "payout", recipient: wallet },
    },
    ...(opts.safe
      ? {
          execution: {
            via: "safe" as const,
            safeAddress: SAFE,
            ownerAddress: WALLET,
            threshold: 1,
            safeVersion: "1.4.1",
            batchId: `batch-${id}`,
          },
        }
      : {}),
  };
}

function makeState(steps: TransactionStep[]): ConsolidationState {
  return {
    id: "c1",
    plan: steps,
    currentStepIndex: 0,
    status: "ready",
    results: {},
    sourceTokens: steps.flatMap((s) => s.inputTokens),
    destinationToken: steps[steps.length - 1].outputToken,
    accounts: {
      [SAFE.toLowerCase()]: {
        kind: "safe",
        address: SAFE,
        ownerAddress: WALLET,
        deployments: {
          [BASE]: { chainId: BASE, owners: [WALLET], threshold: 1, nonce: 0, version: "1.4.1", controlled: true },
        },
        fetchedAt: 0,
      },
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

const BRIDGE_FEE = 1_000_000n;
const APPROVE = { to: WETH, data: "0x095ea7b3" as Hex };
const EXEC = { to: "0x0000000000001fF3684f28c67538d4D072C22734" as Address, data: "0x2213bc0b" as Hex };

const dfbAbi = parseAbi([
  "event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)",
]);
const depositForBurnLog = (amount: bigint, depositor: Address) => ({
  address: tokenMessenger[BASE] as Address,
  topics: encodeEventTopics({
    abi: dfbAbi,
    eventName: "DepositForBurn",
    args: { burnToken: USDC_BASE, depositor, minFinalityThreshold: 1000 },
  }) as Hex[],
  data: encodeAbiParameters(
    [
      { type: "uint256" },
      { type: "bytes32" },
      { type: "uint32" },
      { type: "bytes32" },
      { type: "bytes32" },
      { type: "uint256" },
      { type: "bytes" },
    ],
    [amount, pad(WALLET), 3, pad(tokenMessenger[ARB]), pad("0x0"), 1_100_000n, "0x"],
  ),
});
const transferLog = (tokenAddress: Address, to: Address, value: bigint) => ({
  address: tokenAddress,
  topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: SETTLER, to } }) as Hex[],
  data: encodeAbiParameters([{ type: "uint256" }], [value]),
});

const sendCallsMock = vi.fn();

/** The QuoteDriftError the executor classified, if any. */
const driftError = (): QuoteDriftError | undefined =>
  vi
    .mocked(createTransactionError)
    .mock.calls.map(([error]) => error)
    .find((error): error is QuoteDriftError => error instanceof QuoteDriftError);

beforeEach(() => {
  vi.clearAllMocks();
  rateFactor = { num: 1n, den: 1n };
  vi.mocked(prepareStepSendCalls).mockReturnValue(sendCallsMock);
  vi.mocked(getLiveSettler).mockResolvedValue(SETTLER);
  vi.mocked(getBridgeFee).mockResolvedValue(BRIDGE_FEE);
  vi.mocked(getOwnQuote).mockImplementation(async (input, target) => {
    const out = (RATE[input.token.toLowerCase()](input.amount) * rateFactor.num) / rateFactor.den;
    return {
      route: route(input.token, target.token, input.amount, out),
      output: { ...target, chainId: input.chainId, walletAddress: input.walletAddress, amount: afterFee(out) },
      gasUnits: 100_000n,
      settler: SETTLER,
    };
  });
  vi.mocked(buildRouteCalls).mockResolvedValue({ calls: [APPROVE, EXEC], minOutput: 1n });
  vi.mocked(simulateRouteDelivery).mockResolvedValue(undefined);
});

describe("route step execution", () => {
  test("executes an allowance-holder route: approve then exec, actual output from DepositForBurn", async () => {
    const step = routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)], burn: true, quotedAt: 0 });
    const burned = 2_996_500_000n;
    sendCallsMock.mockResolvedValue(["0xburn", [[], [depositForBurnLog(burned, WALLET)]]]);

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(finalValue.status).toBe("completed");
    expect(getLiveSettler).toHaveBeenCalledWith(BASE);
    expect(getBridgeFee).toHaveBeenCalledWith(burned, BASE, ARB, "fast");
    // The stale route was re-searched once and the fresh route adopted.
    expect(getOwnQuote).toHaveBeenCalledTimes(1);
    const freshRoute = await vi.mocked(getOwnQuote).mock.results[0].value;
    const built = vi.mocked(buildRouteCalls).mock.calls[0][0];
    expect(built.route?.legs[0].route).toEqual(freshRoute.route);
    expect(vi.mocked(buildRouteCalls).mock.calls[0][1]).toBe(WALLET);
    expect(simulateRouteDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ id: "step-1" }),
      WALLET,
      [APPROVE, EXEC],
      1n,
    );
    expect(vi.mocked(simulateRouteDelivery).mock.invocationCallOrder[0]).toBeLessThan(
      sendCallsMock.mock.invocationCallOrder[0],
    );
    expect(sendCallsMock).toHaveBeenCalledWith("route", BASE, WALLET, [APPROVE, EXEC], "atomic-steps", undefined);
    expect(finalValue.results["step-1"]).toMatchObject({
      status: "success",
      transactionHash: "0xburn",
      // R14: the post-fee destination amount, in bridge-step units.
      actualOutput: { token: USDC_ARB, chainId: ARB, amount: burned - BRIDGE_FEE, provenance: "step-1" },
    });
  });

  test("executes an atomic route through the Safe transport as one submission", async () => {
    const step = routeStep({
      mode: "atomic",
      inputs: [token(WETH, 10n ** 18n, SAFE), token(DAI, 10n ** 21n, SAFE)],
      wallet: SAFE,
      safe: true,
    });
    const calls = [
      { to: WETH, data: "0xa9059cbb" as Hex },
      { to: DAI, data: "0xa9059cbb" as Hex },
      { to: SETTLER, data: "0x1fff991f" as Hex },
    ];
    vi.mocked(buildRouteCalls).mockResolvedValue({ calls, minOutput: 1n });
    sendCallsMock.mockResolvedValue(["0xsafetx", [[transferLog(USDC_BASE, SAFE, 3_990_000_000n)]]]);

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(finalValue.status).toBe("completed");
    expect(sendCallsMock).toHaveBeenCalledTimes(1);
    expect(sendCallsMock).toHaveBeenCalledWith("route", BASE, SAFE, calls, "atomic-batch", undefined);
    expect(vi.mocked(buildRouteCalls).mock.calls[0][1]).toBe(SAFE);
    expect(finalValue.results["step-1"]).toMatchObject({
      transactionHash: "0xsafetx",
      actualOutput: { token: USDC_BASE, amount: 3_990_000_000n, provenance: "step-1" },
    });

    // A stale Safe proposal is rebuilt from a fresh guard check, search and build.
    const hooks = vi.mocked(prepareStepSendCalls).mock.calls[0][3] as StepSendHooks;
    expect(hooks.safe.rebuildCalls).toBeTypeOf("function");
    vi.mocked(getLiveSettler).mockClear();
    vi.mocked(getOwnQuote).mockClear();
    const rebuilt = [{ to: SETTLER, data: "0xfeed" as Hex }];
    vi.mocked(buildRouteCalls).mockResolvedValueOnce({ calls: rebuilt, minOutput: 1n });
    await expect(hooks.safe.rebuildCalls?.()).resolves.toEqual(rebuilt);
    expect(getLiveSettler).toHaveBeenCalledWith(BASE);
    expect(getOwnQuote).toHaveBeenCalledTimes(2);
  });

  test("refuses to execute when the live Settler differs from the step's", async () => {
    vi.mocked(getLiveSettler).mockResolvedValue(null);
    const step = routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)] });

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(finalValue.status).toBe("paused");
    expect(finalValue.results["step-1"].status).toBe("failed");
    expect(driftError()?.reason).toBe("settler-changed");
    expect(invalidateLiveSettler).toHaveBeenCalledWith(BASE);
    expect(buildRouteCalls).not.toHaveBeenCalled();
    expect(sendCallsMock).not.toHaveBeenCalled();
  });

  test("refuses to execute when the registry points at another Settler", async () => {
    vi.mocked(getLiveSettler).mockResolvedValue("0x00000000000000000000000000000000000000de");
    const step = routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)] });

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(finalValue.status).toBe("paused");
    expect(driftError()?.reason).toBe("settler-changed");
    expect(invalidateLiveSettler).toHaveBeenCalledWith(BASE);
    expect(sendCallsMock).not.toHaveBeenCalled();
  });

  // settler-route budget 600k × 1.3 × 1 gwei: what the native gas reservation keeps back.
  const GAS_RESERVE = 780_000_000_000_000n;

  test("a native input trimmed for gas compares drift against the trimmed baseline", async () => {
    // 2% of the native input goes to gas; the price itself is unchanged.
    vi.mocked(getNativeBalance).mockResolvedValueOnce(98n * 10n ** 16n + GAS_RESERVE);
    const step = routeStep({ mode: "allowance-holder", inputs: [token(zeroAddress, 10n ** 18n)] });
    sendCallsMock.mockResolvedValue(["0xok", [[transferLog(USDC_BASE, WALLET, 2_937_000_000n)]]]);

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(driftError()).toBeUndefined();
    expect(finalValue.status).toBe("completed");
    expect(vi.mocked(buildRouteCalls).mock.calls[0][0].route?.legs[0].input.amount).toBe(98n * 10n ** 16n);
  });

  test("a native input trimmed for gas still pauses on a real price move", async () => {
    vi.mocked(getNativeBalance).mockResolvedValueOnce(98n * 10n ** 16n + GAS_RESERVE);
    rateFactor = { num: 990n, den: 1_000n };
    const step = routeStep({ mode: "allowance-holder", inputs: [token(zeroAddress, 10n ** 18n)] });

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(finalValue.status).toBe("paused");
    const error = driftError();
    expect(error?.plannedAmount).toBe(afterFee(2_940_000_000n));
    expect(error?.freshAmount).toBe(afterFee((2_940_000_000n * 990n) / 1_000n));
    expect(sendCallsMock).not.toHaveBeenCalled();
  });

  test("re-searches the route and throws QuoteDriftError beyond tolerance", async () => {
    const step = routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)], quotedAt: 0 });
    const planned = step.outputToken.amount;
    rateFactor = { num: 990n, den: 1_000n }; // 1% worse than planned, beyond the 0.5% tolerance

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(finalValue.status).toBe("paused");
    const error = driftError();
    expect(error).toBeDefined();
    expect(error?.reason).toBeUndefined();
    expect(error?.plannedAmount).toBe(planned);
    expect(error?.freshAmount).toBe(afterFee(2_970_000_000n));
    // The paused plan shows the fresh quote.
    expect(finalValue.plan[0].outputToken.amount).toBe(afterFee(2_970_000_000n));
    expect(sendCallsMock).not.toHaveBeenCalled();
  });

  test("throws QuoteDriftError when a leg no longer has a route", async () => {
    vi.mocked(getOwnQuote).mockResolvedValue(null);
    const step = routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)], quotedAt: 0 });

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(finalValue.status).toBe("paused");
    const error = driftError();
    expect(error?.message).toMatch(/no route/i);
    expect(error?.message).not.toMatch(/has been updated/);
    expect(sendCallsMock).not.toHaveBeenCalled();
  });

  test("a Settler guard failing during the re-search reads as no route", async () => {
    vi.mocked(getOwnQuote).mockRejectedValue(
      Object.assign(new Error("Settler unavailable"), { name: "SettlerUnavailableError" }),
    );
    const step = routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)], quotedAt: 0 });

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(finalValue.status).toBe("paused");
    expect(driftError()?.reason).toBe("no-route");
    expect(sendCallsMock).not.toHaveBeenCalled();
  });

  test("within tolerance the fresh routes are adopted and the step executes", async () => {
    const step = routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)], quotedAt: 0 });
    rateFactor = { num: 998n, den: 1_000n }; // 0.2% worse: inside the tolerance
    sendCallsMock.mockResolvedValue(["0xok", [[], [transferLog(USDC_BASE, WALLET, 2_990_000_000n)]]]);

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(finalValue.status).toBe("completed");
    expect(vi.mocked(buildRouteCalls).mock.calls[0][0].route?.legs[0].route.amountOut).toBe(2_994_000_000n);
  });

  test("attestation collects the route step's burn tx hash", async () => {
    const step = routeStep({
      mode: "atomic",
      inputs: [token(WETH, 10n ** 18n, SAFE)],
      wallet: SAFE,
      safe: true,
      burn: true,
    });
    const attestation: TransactionStep = {
      id: "step-2",
      type: "attestation",
      status: "pending",
      chainId: ARB,
      inputTokens: [step.outputToken],
      outputToken: { ...step.outputToken, provenance: "step-2" },
    };
    sendCallsMock.mockResolvedValue(["0xbundle", [[depositForBurnLog(2_997_000_000n, SAFE)]]]);
    vi.mocked(retrieveAttestations).mockResolvedValue([
      { decodedMessage: { decodedMessageBody: { amount: "2997000000", feeExecuted: "1000000" } } },
    ] as never);

    const { finalValue } = await consumeGenerator(
      executeConsolidationPlan(makeState([step, attestation]), walletClient),
    );

    expect(finalValue.status).toBe("completed");
    expect(vi.mocked(retrieveAttestations).mock.calls[0][0]).toEqual([["0xbundle", BASE]]);
    expect(finalValue.results["step-2"].actualOutput?.amount).toBe(2_996_000_000n);
  });

  test("re-quotes a downstream route step when its inputs change", async () => {
    const first = routeStep({ id: "step-1", mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)] });
    const second = routeStep({
      id: "step-2",
      mode: "allowance-holder",
      inputs: [token(DAI, 10n ** 21n, WALLET, { provenance: "step-1" })],
    });
    sendCallsMock.mockResolvedValue(["0xtx", [[], [transferLog(USDC_BASE, WALLET, 5n * 10n ** 20n)]]]);
    vi.mocked(buildRouteCalls).mockImplementation(async (s) => {
      if (s.id === "step-1") return { calls: [APPROVE, EXEC], minOutput: 1n };
      throw new Error("stop after the re-quote");
    });

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([first, second]), walletClient));

    // step-1 delivered 500e18 (from its Transfer log), so step-2 re-quotes for that amount.
    expect(getOwnQuote).toHaveBeenCalledWith(
      expect.objectContaining({ token: DAI, amount: 5n * 10n ** 20n }),
      expect.objectContaining({ token: USDC_BASE }),
      { maxFeePerGas: 1_000_000_000n },
    );
    expect(finalValue.plan[1].outputToken.amount).toBe(afterFee(RATE[DAI.toLowerCase()](5n * 10n ** 20n)));
  });
});

describe("the route step after a claim takes the USDC the plan delivered", () => {
  const PLANNED = 3_000_000_000n;
  const SURPLUS = 400_000n; // Circle's fee came in under the planned buffer
  /** claim -> route (USDC -> WETH) on one chain, the route fed by the claim; the attestation is in. */
  function claimThenRoute(extraInputs: TokenAmount[] = []) {
    const usdc = (amount: bigint, extra: Partial<TokenAmount> = {}) =>
      token(USDC_BASE, amount, WALLET, { symbol: "USDC", decimals: 6, ...extra });
    const claim: TransactionStep = {
      id: "claim",
      type: "claim",
      status: "pending",
      chainId: BASE,
      inputTokens: [usdc(PLANNED)],
      outputToken: usdc(PLANNED, { provenance: "claim" }),
    };
    const swap = routeStep({
      id: "final",
      mode: "allowance-holder",
      inputs: [usdc(PLANNED, { provenance: "claim" }), ...extraInputs],
    });
    // Same-token inputs share one leg, as planning groups them.
    const total = swap.inputTokens.reduce((sum, t) => sum + t.amount, 0n);
    const [leg] = (swap.route as RouteStepData).legs;
    swap.route = {
      ...(swap.route as RouteStepData),
      outputToken: WETH,
      legs: [
        {
          input: { ...leg.input, amount: total, provenance: undefined },
          route: route(USDC_BASE, WETH, total, RATE[USDC_BASE.toLowerCase()](total)),
        },
      ],
    };
    const state = makeState([claim, swap]);
    state.metadata = {
      attestations: [
        {
          decodedMessage: {
            decodedMessageBody: { amount: String(PLANNED + 1_000_000n), feeExecuted: String(1_000_000n - SURPLUS) },
          },
        },
      ],
    } as never;
    return state;
  }

  beforeEach(() => {
    vi.mocked(executeCCTPMint).mockResolvedValue(["0xmint", []] as never);
    sendCallsMock.mockResolvedValue(["0xtx", [[transferLog(WETH, WALLET, 10n ** 18n)]]]);
  });

  test("a claim that delivered more than planned raises the route's input and re-quotes for it", async () => {
    const { finalValue } = await consumeGenerator(executeConsolidationPlan(claimThenRoute(), walletClient));

    expect(finalValue.status).toBe("completed");
    expect(getOwnQuote).toHaveBeenCalledWith(
      expect.objectContaining({ token: USDC_BASE, amount: PLANNED + SURPLUS }),
      expect.objectContaining({ token: WETH }),
      { maxFeePerGas: 1_000_000_000n },
    );
    const built = vi.mocked(buildRouteCalls).mock.calls[0][0];
    expect(built.route?.legs.map((l) => l.input.amount)).toEqual([PLANNED + SURPLUS]);
    expect(built.inputTokens.map((t) => t.amount)).toEqual([PLANNED + SURPLUS]);
  });

  test("USDC the wallet held that the plan did not count stays: only the plan's own inputs are raised", async () => {
    // The plan counted 50 USDC the wallet already held; the wallet holds far more (2^128, mocked).
    const held = token(USDC_BASE, 50_000_000n, WALLET, { symbol: "USDC", decimals: 6 });
    const { finalValue } = await consumeGenerator(executeConsolidationPlan(claimThenRoute([held]), walletClient));

    expect(finalValue.status).toBe("completed");
    const built = vi.mocked(buildRouteCalls).mock.calls[0][0];
    expect(built.route?.legs.map((l) => l.input.amount)).toEqual([PLANNED + SURPLUS + 50_000_000n]);
    expect(built.inputTokens.map((t) => t.amount)).toEqual([PLANNED + SURPLUS, 50_000_000n]);
  });
});

describe("route step reconcile", () => {
  const withReceipt = (logs: unknown[]) =>
    vi.mocked(getPublicClient).mockReturnValue({
      readContract: vi.fn().mockResolvedValue(2n ** 128n),
      getTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs }),
    } as never);

  test("a prior burn-route hash whose receipt has the DepositForBurn reconciles without re-sending", async () => {
    withReceipt([depositForBurnLog(2_997_000_000n, WALLET)]);
    const step = { ...routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)], burn: true }) };
    step.transactionHash = "0xprior";

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(sendCallsMock).not.toHaveBeenCalled();
    expect(finalValue.results["step-1"]).toMatchObject({
      status: "success",
      transactionHash: "0xprior",
      actualOutput: { amount: 2_997_000_000n - BRIDGE_FEE },
    });
  });

  test("a prior hash without a DepositForBurn is not the burn: the route executes afresh", async () => {
    withReceipt([transferLog(WETH, WALLET, 1n)]);
    sendCallsMock.mockResolvedValue(["0xfresh", [[], [depositForBurnLog(2_997_000_000n, WALLET)]]]);
    const step = { ...routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)], burn: true }) };
    step.transactionHash = "0xapprove";

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(sendCallsMock).toHaveBeenCalledTimes(1);
    expect(finalValue.results["step-1"]).toMatchObject({ status: "success", transactionHash: "0xfresh" });
  });
});

describe("route step reconcile: payouts", () => {
  const withReceipt = (logs: unknown[]) =>
    vi.mocked(getPublicClient).mockReturnValue({
      readContract: vi.fn().mockResolvedValue(2n ** 128n),
      getTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs }),
    } as never);
  const wethAbi = parseAbi(["event Withdrawal(address indexed src, uint256 wad)"]);
  const withdrawalLog = (src: Address, wad: bigint) => ({
    address: WETH,
    topics: encodeEventTopics({ abi: wethAbi, eventName: "Withdrawal", args: { src } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [wad]),
  });
  const erc20Payout = () => {
    const step = routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)] });
    step.transactionHash = "0xprior";
    return step;
  };
  const nativePayout = () => {
    const step = routeStep({ mode: "allowance-holder", inputs: [token(USDC_BASE, 3_000_000_000n)] });
    const data = step.route as RouteStepData;
    step.route = {
      ...data,
      outputToken: zeroAddress,
      legs: [
        {
          input: data.legs[0].input,
          route: { ...route(USDC_BASE, WETH, 3_000_000_000n, 10n ** 18n), tokenOut: zeroAddress },
        },
      ],
    };
    step.outputToken = { ...step.outputToken, token: zeroAddress, amount: afterFee(10n ** 18n), decimals: 18 };
    step.transactionHash = "0xprior";
    return step;
  };

  test("an ERC-20 payout reconciles from a Transfer of the output token to the recipient", async () => {
    withReceipt([transferLog(USDC_BASE, WALLET, 2_990_000_000n)]);
    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([erc20Payout()]), walletClient));
    expect(sendCallsMock).not.toHaveBeenCalled();
    expect(finalValue.results["step-1"]).toMatchObject({ status: "success", actualOutput: { amount: 2_990_000_000n } });
  });

  test("an approve-only receipt is not the ERC-20 payout: the route executes afresh", async () => {
    withReceipt([]);
    sendCallsMock.mockResolvedValue(["0xfresh", [[], [transferLog(USDC_BASE, WALLET, 2_990_000_000n)]]]);
    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([erc20Payout()]), walletClient));
    expect(sendCallsMock).toHaveBeenCalledTimes(1);
    expect(finalValue.results["step-1"]).toMatchObject({ status: "success", transactionHash: "0xfresh" });
  });

  test("a native payout reconciles from the Settler's WETH Withdrawal", async () => {
    withReceipt([withdrawalLog(SETTLER, 998_000_000_000_000_000n)]);
    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([nativePayout()]), walletClient));
    expect(sendCallsMock).not.toHaveBeenCalled();
    expect(finalValue.results["step-1"]).toMatchObject({
      status: "success",
      actualOutput: { amount: 998_000_000_000_000_000n },
    });
  });

  test("an approve-only receipt is not the native payout: the route executes afresh", async () => {
    withReceipt([withdrawalLog(WALLET, 10n ** 18n)]);
    sendCallsMock.mockResolvedValue(["0xfresh", [[], [withdrawalLog(SETTLER, 998_000_000_000_000_000n)]]]);
    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([nativePayout()]), walletClient));
    expect(sendCallsMock).toHaveBeenCalledTimes(1);
    expect(finalValue.results["step-1"]).toMatchObject({
      transactionHash: "0xfresh",
      actualOutput: { amount: 998_000_000_000_000_000n },
    });
  });
});

describe("estimateRemainingChainOps for route steps", () => {
  test("remaining ops for a route step are approval + settler-route", () => {
    const step = routeStep({ mode: "allowance-holder", inputs: [token(WETH, 10n ** 18n)] });
    expect(estimateRemainingChainOps(step, makeState([step]))).toEqual(["erc20-approval", "settler-route"]);

    const native = routeStep({ mode: "allowance-holder", inputs: [token(zeroAddress, 10n ** 18n)] });
    expect(estimateRemainingChainOps(native, makeState([native]))).toEqual(["settler-route"]);

    const atomic = routeStep({
      mode: "atomic",
      inputs: [token(DAI, 10n ** 21n, SAFE), token(zeroAddress, 10n ** 17n, SAFE)],
      wallet: SAFE,
    });
    expect(estimateRemainingChainOps(atomic, makeState([atomic]))).toEqual(["transfer-erc20", "settler-route"]);
  });
});

describe("omnibridge route step execution", () => {
  const GNOSIS = 100;
  const USDC_MAINNET = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
  const RECEIVER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
  const PLANNED = 2_990_000_000n;

  const bridgingLog = (value: bigint, address: Address = HOME_OMNIBRIDGE) => ({
    address,
    topics: encodeEventTopics({
      abi: omnibridgeInitiatedAbi,
      eventName: "TokensBridgingInitiated",
      args: { token: USDC_ON_XDAI, sender: SETTLER, messageId: pad("0x01") },
    }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  });

  const omniStep = (): TransactionStep => {
    const base = routeStep({
      mode: "allowance-holder",
      inputs: [token(WETH, 10n ** 18n, WALLET, { chainId: GNOSIS })],
    });
    return {
      ...base,
      chainId: GNOSIS,
      outputToken: {
        token: USDC_MAINNET,
        amount: PLANNED,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
        provenance: base.id,
      },
      route: {
        ...(base.route as RouteStepData),
        ending: { kind: "omnibridge", receiver: WALLET, bridgedToken: USDC_ON_XDAI },
      },
    };
  };

  test("omnibridge route: actualOutput is the bridged value from the receipt", async () => {
    const step = omniStep();
    sendCallsMock.mockResolvedValue(["0xomni", [[], [bridgingLog(PLANNED - 5_000n)]]]);

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(finalValue.status).toBe("completed");
    expect(finalValue.results["step-1"].transactionHash).toBe("0xomni");
    expect(finalValue.results["step-1"].actualOutput?.amount).toBe(PLANNED - 5_000n);
  });

  test("omnibridge route: a receipt without TokensBridgingInitiated reconciles as reverted", async () => {
    // A prior hash whose receipt only has another contract's look-alike log is not the bridging tx.
    vi.mocked(getPublicClient).mockReturnValue({
      readContract: vi.fn().mockResolvedValue(2n ** 128n),
      getTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs: [bridgingLog(PLANNED, RECEIVER)] }),
    } as never);
    const step = { ...omniStep(), transactionHash: "0xapprove" };
    sendCallsMock.mockResolvedValue(["0xfresh", [[], [bridgingLog(PLANNED)]]]);

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step]), walletClient));

    expect(sendCallsMock).toHaveBeenCalledTimes(1);
    expect(finalValue.results["step-1"]).toMatchObject({ status: "success", transactionHash: "0xfresh" });
  });

  test("gnosis-wait collects claims from an omnibridge route step's tx", async () => {
    const step = omniStep();
    const wait: TransactionStep = {
      id: "gw-1",
      type: "gnosis-wait",
      status: "pending",
      chainId: 1,
      inputTokens: [step.outputToken],
      outputToken: { ...step.outputToken, provenance: "gw-1" },
    };
    const claim = {
      messageId: pad("0x01"),
      message: "0xdead",
      signatures: "0xbeef",
      amount: String(PLANNED),
      sourceTxHash: "0xomni",
    };
    vi.mocked(retrieveOmnibridgeClaims).mockResolvedValueOnce([claim] as never);
    sendCallsMock.mockResolvedValue(["0xomni", [[], [bridgingLog(PLANNED)]]]);

    const { finalValue } = await consumeGenerator(executeConsolidationPlan(makeState([step, wait]), walletClient));

    expect(retrieveOmnibridgeClaims).toHaveBeenCalledWith(["0xomni"], undefined, expect.any(Function));
    expect(finalValue.results["gw-1"].actualOutput?.amount).toBe(PLANNED);
  });
});
