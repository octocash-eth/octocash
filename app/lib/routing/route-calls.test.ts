// @vitest-environment node
import {
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  pad,
  parseAbi,
  zeroAddress,
} from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const publicClient = { readContract: vi.fn(), getBalance: vi.fn(), simulateCalls: vi.fn() };
vi.mock("../public-client", () => ({ getPublicClient: () => publicClient }));
vi.mock("../cctp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cctp")>()),
  getBridgeFee: vi.fn(),
}));
vi.mock("../tokens", () => ({ buildERC20ApprovalCalls: vi.fn() }));

import { chainIdToDomain, tokenMessenger } from "~/data/cctp-contracts";
import { ALLOWANCE_HOLDER, PINNED_SETTLER, SETTLER_NATIVE } from "~/data/settler";
import { USDC } from "~/data/token-contracts";
import type { RouteStepData, TokenAmount, TransactionStep } from "~/lib/types";
import { getBridgeFee, getDestinationCaller } from "../cctp";
import { buildERC20ApprovalCalls } from "../tokens";
import {
  buildPlannedRouteCalls,
  buildRouteCalls,
  orderRouteLegs,
  RouteLegConflictError,
  simulateRouteDelivery,
} from "./route-calls";
import {
  burnAction,
  feeAction,
  hopAction,
  sweepAction,
  transferFromAction,
  unwrapAction,
  wrapAction,
} from "./settler-actions";
import type { QuotedHop, Route } from "./types";

const BASE = 8453;
const ARB = 42161;
const settler = PINNED_SETTLER[BASE];
const WETH: Address = "0x4200000000000000000000000000000000000006";
const USDBC: Address = "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA";
const BASE_USDC = USDC[BASE];
const sender: Address = getAddress("0x00000000000000000000000000000000000a11ce");
const recipient: Address = getAddress("0x00000000000000000000000000000000000b0b00");
const NOW = new Date("2026-12-09T12:00:00Z");
const DEADLINE = BigInt(Math.floor(NOW.getTime() / 1000) + 30 * 60);

const settlerAbi = parseAbi([
  "struct AllowedSlippage { address recipient; address buyToken; uint256 minAmountOut; }",
  "function execute(AllowedSlippage slippage, bytes[] actions, bytes32 zid) payable returns (bool)",
]);
const execAbi = parseAbi([
  "function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)",
]);
const tmAbi = parseAbi([
  "event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)",
]);

const hop = (tokenIn: Address, tokenOut: Address, amountIn: bigint, amountOut: bigint): QuotedHop => ({
  venue: "uniswap-v3",
  tokenIn,
  tokenOut,
  fee: 500,
  forkId: 0,
  amountIn,
  amountOut,
  gasUnits: 100_000n,
});
const route = (hops: QuotedHop[]): Route => ({
  chainId: BASE,
  tokenIn: hops[0].tokenIn,
  tokenOut: hops[hops.length - 1].tokenOut,
  amountIn: hops[0].amountIn,
  amountOut: hops[hops.length - 1].amountOut,
  hops,
  gasUnits: 0n,
});
const ta = (token: Address, amount: bigint, symbol = "TKN", decimals = 18): TokenAmount => ({
  token,
  amount,
  chainId: BASE,
  walletAddress: sender,
  symbol,
  decimals,
});
const usdcOut = ta(BASE_USDC, 0n, "USDC", 6);

function step(data: Partial<RouteStepData> & Pick<RouteStepData, "legs">, outputToken = usdcOut): TransactionStep {
  return {
    id: "s1",
    type: "route",
    firstMoveFees: true,
    status: "pending",
    chainId: BASE,
    inputTokens: [data.legs[0].input],
    outputToken,
    route: {
      mode: "allowance-holder",
      settler,
      outputToken: BASE_USDC,
      ending: { kind: "payout", recipient },
      ...data,
    },
  };
}

const wethLeg = (amount = 10n ** 18n, out = 3_000_000_000n) => ({
  input: ta(WETH, amount, "WETH"),
  route: route([hop(WETH, BASE_USDC, amount, out)]),
});

const slip = (x: bigint) => (x * 9950n) / 10_000n;
const afterFee = (x: bigint) => x - (x * 2000n) / 1_000_000n;

const decodeExec = (data: Hex) => decodeFunctionData({ abi: execAbi, data });
const decodeExecute = (data: Hex) => {
  const { args } = decodeFunctionData({ abi: settlerAbi, data });
  return { slippage: args[0], actions: args[1] as Hex[] };
};

function mockBalances(map: Record<string, bigint>, native = 0n) {
  publicClient.readContract.mockImplementation(
    async ({ address }: { address: Address }) => map[address.toLowerCase()] ?? 0n,
  );
  publicClient.getBalance.mockResolvedValue(native);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  publicClient.readContract.mockReset();
  publicClient.getBalance.mockReset();
  publicClient.simulateCalls.mockReset();
  vi.mocked(getBridgeFee).mockReset();
  vi.mocked(buildERC20ApprovalCalls).mockReset();
  vi.mocked(buildERC20ApprovalCalls).mockImplementation(async (t) => {
    const tok = Array.isArray(t) ? t[0] : t;
    return [
      {
        to: tok.token,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ALLOWANCE_HOLDER, tok.amount] }),
      },
    ];
  });
});
afterEach(() => vi.useRealTimers());

describe("buildRouteCalls: allowance-holder", () => {
  test("no second debit or slippage deduction on a paid balance", async () => {
    const leg = wethLeg();
    leg.input.provenance = "claim";
    leg.route.feeExempt = true;
    mockBalances({ [WETH.toLowerCase()]: leg.input.amount });
    const { calls, minOutput } = await buildRouteCalls(step({ legs: [leg] }), sender);
    const { actions } = decodeExecute(decodeExec(calls[1].data as Hex).args[4]);
    expect(actions).not.toContain(feeAction(BASE_USDC));
    expect(minOutput).toBe(slip(leg.route.amountOut));
  });

  test("approve then exec with the pull as action 0", async () => {
    const leg = wethLeg();
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n });
    const { calls, minOutput } = await buildRouteCalls(step({ legs: [leg] }), sender);

    expect(calls).toHaveLength(2);
    expect(calls[0].to).toBe(WETH);
    expect(calls[1].to).toBe(ALLOWANCE_HOLDER);
    const exec = decodeExec(calls[1].data as Hex);
    expect(exec.args[0]).toBe(settler);
    expect(exec.args[1]).toBe(WETH);
    expect(exec.args[2]).toBe(leg.input.amount);
    expect(exec.args[3]).toBe(settler);
    const { slippage, actions } = decodeExecute(exec.args[4]);
    expect(actions[0]).toBe(transferFromAction(settler, WETH, leg.input.amount, DEADLINE));
    expect(actions[1]).toBe(hopAction(settler, leg.route.hops[0], slip(3_000_000_000n)));
    // A V3 hop can fill partially: what is left of the input goes back to the sender.
    expect(actions[2]).toBe(sweepAction(WETH, sender));
    expect(actions[3]).toBe(feeAction(BASE_USDC));
    expect(actions).toHaveLength(4);
    const expectedMin = slip(afterFee(3_000_000_000n));
    expect(slippage).toEqual({ recipient, buyToken: BASE_USDC, minAmountOut: expectedMin });
    expect(minOutput).toBe(expectedMin);
  });

  test("uses buildERC20ApprovalCalls for the AllowanceHolder approval", async () => {
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n });
    await buildRouteCalls(step({ legs: [wethLeg()] }), sender);
    expect(buildERC20ApprovalCalls).toHaveBeenCalledWith(
      expect.objectContaining({ token: WETH, amount: 10n ** 18n }),
      ALLOWANCE_HOLDER,
    );
  });

  test("clamps the input to the live balance and scales the hop minimums", async () => {
    const leg = wethLeg(10n ** 18n, 3_000_000_000n);
    mockBalances({ [WETH.toLowerCase()]: 5n * 10n ** 17n });
    const { calls, minOutput } = await buildRouteCalls(step({ legs: [leg] }), sender);

    const exec = decodeExec(calls[1].data as Hex);
    expect(exec.args[2]).toBe(5n * 10n ** 17n);
    const { actions, slippage } = decodeExecute(exec.args[4]);
    expect(actions[0]).toBe(transferFromAction(settler, WETH, 5n * 10n ** 17n, DEADLINE));
    expect(actions[1]).toBe(hopAction(settler, leg.route.hops[0], slip(1_500_000_000n)));
    expect(slippage.minAmountOut).toBe(slip(afterFee(1_500_000_000n)));
    expect(minOutput).toBe(slip(afterFee(1_500_000_000n)));
    expect(buildERC20ApprovalCalls).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 5n * 10n ** 17n }),
      ALLOWANCE_HOLDER,
    );
  });

  test("native input sends value and wraps first", async () => {
    const amount = 3n * 10n ** 17n;
    const leg = { input: ta(zeroAddress, amount, "ETH"), route: route([hop(WETH, BASE_USDC, amount, 900_000_000n)]) };
    mockBalances({}, 10n ** 18n);
    const { calls } = await buildRouteCalls(step({ legs: [leg] }), sender);

    expect(buildERC20ApprovalCalls).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].to).toBe(ALLOWANCE_HOLDER);
    expect(calls[0].value).toBe(amount);
    const exec = decodeExec(calls[0].data as Hex);
    expect(exec.args[1]).toBe(SETTLER_NATIVE);
    expect(exec.args[2]).toBe(amount);
    const { actions } = decodeExecute(exec.args[4]);
    expect(actions[0]).toBe(wrapAction(WETH));
    expect(actions[1]).toBe(hopAction(settler, leg.route.hops[0], slip(900_000_000n)));
  });

  test("a saved USDC sell with no fee marker keeps its original wrapped native fee", async () => {
    const leg = {
      input: ta(BASE_USDC, 1_500_000_000n, "USDC", 6),
      route: route([hop(BASE_USDC, WETH, 1_500_000_000n, 5n * 10n ** 17n)]),
    };
    mockBalances({ [BASE_USDC.toLowerCase()]: 2_000_000_000n });
    const { calls, minOutput } = await buildRouteCalls(
      step({ legs: [leg], outputToken: zeroAddress }, ta(zeroAddress, 0n, "ETH")),
      sender,
    );
    const { actions, slippage } = decodeExecute(decodeExec(calls[1].data as Hex).args[4]);
    expect(actions.slice(2)).toEqual([sweepAction(BASE_USDC, sender), feeAction(WETH), unwrapAction(WETH)]);
    const expectedMin = slip(afterFee(5n * 10n ** 17n));
    expect(slippage).toEqual({ recipient, buyToken: SETTLER_NATIVE, minAmountOut: expectedMin });
    expect(minOutput).toBe(expectedMin);
  });

  test("native output whose Route.tokenOut is the zero address ends in the last hop's wrapped native", async () => {
    const leg = {
      input: ta(BASE_USDC, 1_500_000_000n, "USDC", 6),
      route: { ...route([hop(BASE_USDC, WETH, 1_500_000_000n, 5n * 10n ** 17n)]), tokenOut: zeroAddress },
    };
    mockBalances({ [BASE_USDC.toLowerCase()]: 2_000_000_000n });
    const { calls, minOutput } = await buildRouteCalls(
      step({ legs: [leg], outputToken: zeroAddress }, ta(zeroAddress, 0n, "ETH")),
      sender,
    );
    const { actions, slippage } = decodeExecute(decodeExec(calls[1].data as Hex).args[4]);
    expect(actions.slice(2)).toEqual([sweepAction(BASE_USDC, sender), feeAction(WETH), unwrapAction(WETH)]);
    const expectedMin = slip(afterFee(5n * 10n ** 17n));
    expect(slippage).toEqual({ recipient, buyToken: SETTLER_NATIVE, minAmountOut: expectedMin });
    expect(minOutput).toBe(expectedMin);
  });

  test("rejects more than one leg", async () => {
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n });
    await expect(buildRouteCalls(step({ legs: [wethLeg(), wethLeg()] }), sender)).rejects.toThrow(/exactly one leg/);
  });

  test("rejects a leg with no balance", async () => {
    mockBalances({});
    await expect(buildRouteCalls(step({ legs: [wethLeg()] }), sender)).rejects.toThrow(/balance/i);
  });
});

describe("USDC fees", () => {
  const sell = { ...hop(BASE_USDC, WETH, 998_000n, 500_000n), feeBeforeSwap: true as const };
  const usdc = { input: ta(BASE_USDC, 1_000_000n), route: { ...route([sell]), amountIn: 1_000_000n } };
  const acquire = hop(USDBC, BASE_USDC, 1_000_100n, 1_000_000n);
  const via = { input: ta(USDBC, acquire.amountIn), route: route([acquire, sell]) };

  test("pulls full USDC, pays before selling, then unwraps without a second fee", async () => {
    mockBalances({ [BASE_USDC.toLowerCase()]: usdc.input.amount });
    const payout = step({ legs: [usdc], outputToken: zeroAddress }, ta(zeroAddress, 0n));
    const { calls, minOutput } = await buildRouteCalls(payout, sender);
    expect(minOutput).toBe(slip(sell.amountOut));
    for (const batch of [calls, buildPlannedRouteCalls(payout)]) {
      const exec = decodeExec(batch[1].data as Hex);
      expect(exec.args[2]).toBe(usdc.input.amount);
      expect(decodeExecute(exec.args[4]).actions).toEqual([
        transferFromAction(settler, BASE_USDC, usdc.input.amount, DEADLINE),
        feeAction(BASE_USDC),
        hopAction(settler, sell, minOutput),
        sweepAction(BASE_USDC, sender),
        unwrapAction(WETH),
      ]);
    }
  });

  test("takes a mixed batch's output fee before adding the USDC-paying leg's output", async () => {
    const direct = hop(USDBC, WETH, 1_000_100n, 490_000n);
    const other = { input: via.input, route: route([direct]) };
    mockBalances({ [BASE_USDC.toLowerCase()]: usdc.input.amount, [USDBC.toLowerCase()]: direct.amountIn });
    const payout = step({ mode: "atomic", legs: [usdc, other], outputToken: WETH }, ta(WETH, 0n));
    const { calls, minOutput } = await buildRouteCalls(payout, sender);
    expect(minOutput).toBe(slip(afterFee(direct.amountOut) + sell.amountOut));
    expect(decodeExecute(calls[2].data as Hex).actions).toEqual([
      hopAction(settler, direct, slip(direct.amountOut)),
      feeAction(WETH),
      feeAction(BASE_USDC),
      hopAction(settler, sell, slip(sell.amountOut)),
      sweepAction(USDBC, sender),
      sweepAction(BASE_USDC, sender),
    ]);
  });

  test("sells the USDC input before routing through USDC and returns partial fills between legs", async () => {
    mockBalances({ [BASE_USDC.toLowerCase()]: usdc.input.amount, [USDBC.toLowerCase()]: via.input.amount });
    const payout = step({ mode: "atomic", legs: [via, usdc], outputToken: WETH }, ta(WETH, 0n));
    const { calls, minOutput } = await buildRouteCalls(payout, sender);
    expect(minOutput).toBe(slip(sell.amountOut * 2n));
    expect(decodeExecute(calls[2].data as Hex).actions).toEqual([
      feeAction(BASE_USDC),
      hopAction(settler, sell, slip(sell.amountOut)),
      sweepAction(BASE_USDC, sender),
      hopAction(settler, acquire, slip(acquire.amountOut)),
      feeAction(BASE_USDC),
      hopAction(settler, sell, slip(sell.amountOut)),
      sweepAction(BASE_USDC, sender),
      sweepAction(USDBC, sender),
    ]);
  });

  test("flags a batch for splitting if the output-fee leg would consume the USDC leg's input", () => {
    const other = getAddress("0x0000000000000000000000000000000000000001");
    expect(() =>
      orderRouteLegs([
        { token: USDBC, hops: via.route.hops },
        { token: other, hops: [hop(other, USDBC, 1n, 2n), hop(USDBC, WETH, 2n, 3n)] },
      ]),
    ).toThrow(RouteLegConflictError);
  });

  test("rejects a fee marker on a non-USDC sell", () => {
    const leg = wethLeg();
    leg.route.hops[0].feeBeforeSwap = true;
    expect(() => buildPlannedRouteCalls(step({ legs: [leg] }))).toThrow(/USDC sell/);
  });
});

describe("buildRouteCalls: atomic", () => {
  test("transfers precede a single execute with every leg's hops", async () => {
    const a = wethLeg(10n ** 18n, 3_000_000_000n);
    const b = {
      input: ta(USDBC, 800_000_000n, "USDbC", 6),
      route: route([hop(USDBC, BASE_USDC, 800_000_000n, 799_000_000n)]),
    };
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n, [USDBC.toLowerCase()]: 800_000_000n });
    const { calls, minOutput } = await buildRouteCalls(step({ mode: "atomic", legs: [a, b] }), sender);

    expect(calls).toHaveLength(3);
    for (const [i, [token, amount]] of (
      [
        [WETH, a.input.amount],
        [USDBC, b.input.amount],
      ] as const
    ).entries()) {
      expect(calls[i].to).toBe(token);
      expect(decodeFunctionData({ abi: erc20Abi, data: calls[i].data as Hex })).toEqual({
        functionName: "transfer",
        args: [settler, amount],
      });
    }
    expect(calls[2].to).toBe(settler);
    expect(calls[2].value ?? 0n).toBe(0n);
    const { actions, slippage } = decodeExecute(calls[2].data as Hex);
    expect(actions).toEqual([
      hopAction(settler, a.route.hops[0], slip(3_000_000_000n)),
      hopAction(settler, b.route.hops[0], slip(799_000_000n)),
      // Sweeps run after every leg's swaps, so none can take another leg's input.
      sweepAction(WETH, sender),
      sweepAction(USDBC, sender),
      feeAction(BASE_USDC),
    ]);
    const expectedMin = slip(afterFee(3_799_000_000n));
    expect(slippage).toEqual({ recipient, buyToken: BASE_USDC, minAmountOut: expectedMin });
    expect(minOutput).toBe(expectedMin);
    expect(buildERC20ApprovalCalls).not.toHaveBeenCalled();
  });

  test("native leg goes as value on execute, wrapped first", async () => {
    const amount = 2n * 10n ** 17n;
    const leg = { input: ta(zeroAddress, amount, "ETH"), route: route([hop(WETH, BASE_USDC, amount, 600_000_000n)]) };
    mockBalances({}, 10n ** 18n);
    const { calls } = await buildRouteCalls(step({ mode: "atomic", legs: [leg] }), sender);
    expect(calls).toHaveLength(1);
    expect(calls[0].to).toBe(settler);
    expect(calls[0].value).toBe(amount);
    expect(decodeExecute(calls[0].data as Hex).actions[0]).toBe(wrapAction(WETH));
  });
});

describe("atomic leg order (Settler sells its whole balance of a token at every hop)", () => {
  const X: Address = "0x00000000000000000000000000000000000000a1";
  const Y: Address = "0x00000000000000000000000000000000000000b1";
  // X routes through WETH: its WETH -> USDC hop would also sell a WETH leg's input.
  const xViaWeth = () => ({
    input: ta(X, 5n * 10n ** 18n, "X"),
    route: route([hop(X, WETH, 5n * 10n ** 18n, 10n ** 17n), hop(WETH, BASE_USDC, 10n ** 17n, 300_000_000n)]),
  });
  const swapTokens = (actions: Hex[]) =>
    actions
      .filter((a) => a !== feeAction(BASE_USDC))
      .map((a) => {
        const h = [...xViaWeth().route.hops, ...wethLeg().route.hops].find(
          (hh) => a === hopAction(settler, hh, slip(hh.amountOut)),
        );
        if (h) return `${h.tokenIn}>${h.tokenOut}`;
        if (a === wrapAction(WETH)) return "wrap";
        const swept = [WETH, X, Y].find((t) => a === sweepAction(t, sender));
        return swept ? `sweep ${swept}` : a;
      });

  test("both input orders run the WETH leg before the leg that routes through WETH", async () => {
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n, [X.toLowerCase()]: 10n ** 19n });
    const orders = [
      [wethLeg(), xViaWeth()],
      [xViaWeth(), wethLeg()],
    ];
    const results = [];
    for (const legs of orders) {
      const { calls } = await buildRouteCalls(step({ mode: "atomic", legs }), sender);
      results.push(swapTokens(decodeExecute(calls[calls.length - 1].data as Hex).actions));
      // The transfers follow the same order.
      expect(calls.slice(0, 2).map((c) => c.to)).toEqual([WETH, X]);
    }
    expect(results[0]).toEqual([
      `${WETH}>${BASE_USDC}`,
      `${X}>${WETH}`,
      `${WETH}>${BASE_USDC}`,
      `sweep ${WETH}`,
      `sweep ${X}`,
    ]);
    expect(results[1]).toEqual(results[0]);
  });

  test("a WETH leg runs before a native leg, whose wrap feeds its own WETH hop", async () => {
    const amount = 2n * 10n ** 17n;
    const eth = { input: ta(zeroAddress, amount, "ETH"), route: route([hop(WETH, BASE_USDC, amount, 600_000_000n)]) };
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n }, 10n ** 18n);
    for (const legs of [
      [eth, wethLeg()],
      [wethLeg(), eth],
    ]) {
      const { calls } = await buildRouteCalls(step({ mode: "atomic", legs }), sender);
      const { actions } = decodeExecute(calls[calls.length - 1].data as Hex);
      expect(actions.slice(0, 3)).toEqual([
        hopAction(settler, wethLeg().route.hops[0], slip(3_000_000_000n)),
        wrapAction(WETH),
        hopAction(settler, eth.route.hops[0], slip(600_000_000n)),
      ]);
    }
  });

  test("legs that route through each other's input throw RouteLegConflictError with the tokens", async () => {
    const xViaY = {
      input: ta(X, 10n ** 18n, "X"),
      route: route([hop(X, Y, 10n ** 18n, 10n ** 18n), hop(Y, BASE_USDC, 10n ** 18n, 1_000_000n)]),
    };
    const yViaX = {
      input: ta(Y, 10n ** 18n, "Y"),
      route: route([hop(Y, X, 10n ** 18n, 10n ** 18n), hop(X, BASE_USDC, 10n ** 18n, 1_000_000n)]),
    };
    mockBalances({ [X.toLowerCase()]: 10n ** 19n, [Y.toLowerCase()]: 10n ** 19n, [WETH.toLowerCase()]: 10n ** 19n });
    const error = await buildRouteCalls(step({ mode: "atomic", legs: [xViaY, yViaX, wethLeg()] }), sender).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RouteLegConflictError);
    expect((error as RouteLegConflictError).tokens).toEqual([X, Y]);
  });

  test("orderRouteLegs leaves independent legs in input order", () => {
    const usdbc = [hop(USDBC, BASE_USDC, 1n, 1n)];
    expect(
      orderRouteLegs([
        { token: USDBC, hops: usdbc },
        { token: WETH, hops: wethLeg().route.hops },
      ]),
    ).toEqual([0, 1]);
    expect(
      orderRouteLegs([
        { token: X, hops: xViaWeth().route.hops },
        { token: USDBC, hops: usdbc },
        { token: WETH, hops: wethLeg().route.hops },
      ]),
    ).toEqual([1, 2, 0]);
  });
});

describe("buildRouteCalls: sweeps after tick-walking hops (a partial fill must not leave input in Settler)", () => {
  const v2 = (tokenIn: Address, tokenOut: Address, amountIn: bigint, amountOut: bigint): QuotedHop => ({
    ...hop(tokenIn, tokenOut, amountIn, amountOut),
    venue: "uniswap-v2",
    pool: "0x00000000000000000000000000000000000000c2",
    fee: 30,
  });
  const X: Address = "0x00000000000000000000000000000000000000f1";
  const actionsOf = async (s: TransactionStep) => {
    const { calls } = await buildRouteCalls(s, sender);
    const last = calls[calls.length - 1];
    return decodeExecute(last.to === ALLOWANCE_HOLDER ? decodeExec(last.data as Hex).args[4] : (last.data as Hex))
      .actions;
  };

  test("a leg of V2 hops only gets no sweep", async () => {
    const leg = { input: ta(X, 10n ** 18n, "X"), route: route([v2(X, BASE_USDC, 10n ** 18n, 5_000_000n)]) };
    mockBalances({ [X.toLowerCase()]: 10n ** 18n });
    const actions = await actionsOf(step({ legs: [leg] }));
    expect(actions).toEqual([
      transferFromAction(settler, X, 10n ** 18n, DEADLINE),
      hopAction(settler, leg.route.hops[0], slip(5_000_000n)),
      feeAction(BASE_USDC),
    ]);
  });

  test("V3, Pancake V3 and V4 hops each sweep their input token, to the sender, not the payout recipient", async () => {
    for (const venue of ["uniswap-v3", "pancake-v3", "uniswap-v4"] as const) {
      const h = { ...hop(WETH, BASE_USDC, 10n ** 18n, 3_000_000_000n), venue, tickSpacing: 10 };
      const leg = { input: ta(WETH, 10n ** 18n, "WETH"), route: route([h]) };
      mockBalances({ [WETH.toLowerCase()]: 10n ** 18n });
      const actions = await actionsOf(step({ legs: [leg] }));
      expect(actions.slice(2)).toEqual([sweepAction(WETH, sender), feeAction(BASE_USDC)]);
    }
  });

  test("a multi-hop leg sweeps its input and every tick-walking hop's input token", async () => {
    const leg = {
      input: ta(X, 10n ** 18n, "X"),
      route: route([v2(X, WETH, 10n ** 18n, 10n ** 16n), hop(WETH, BASE_USDC, 10n ** 16n, 30_000_000n)]),
    };
    mockBalances({ [X.toLowerCase()]: 10n ** 18n });
    const actions = await actionsOf(step({ legs: [leg] }));
    expect(actions.slice(3)).toEqual([sweepAction(X, sender), sweepAction(WETH, sender), feeAction(BASE_USDC)]);
  });

  test("a native input sweeps the wrapped native it was wrapped into", async () => {
    const amount = 3n * 10n ** 17n;
    const leg = { input: ta(zeroAddress, amount, "ETH"), route: route([hop(WETH, BASE_USDC, amount, 900_000_000n)]) };
    mockBalances({}, 10n ** 18n);
    const actions = await actionsOf(step({ legs: [leg] }));
    expect(actions).toEqual([
      wrapAction(WETH),
      hopAction(settler, leg.route.hops[0], slip(900_000_000n)),
      sweepAction(WETH, sender),
      feeAction(BASE_USDC),
    ]);
  });

  test("atomic legs sharing a swept token sweep it once", async () => {
    const native = {
      input: ta(zeroAddress, 10n ** 17n, "ETH"),
      route: route([hop(WETH, BASE_USDC, 10n ** 17n, 300_000_000n)]),
    };
    mockBalances({ [WETH.toLowerCase()]: 10n ** 18n }, 10n ** 18n);
    const actions = await actionsOf(step({ mode: "atomic", legs: [wethLeg(), native] }));
    expect(actions.filter((a) => a === sweepAction(WETH, sender))).toHaveLength(1);
    expect(actions[actions.length - 2]).toBe(sweepAction(WETH, sender));
  });
});

describe("buildRouteCalls: V4 hops on native-ETH pools", () => {
  const v4 = (
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint,
    amountOut: bigint,
    native: "in" | "out",
  ): QuotedHop => ({
    ...hop(tokenIn, tokenOut, amountIn, amountOut),
    venue: "uniswap-v4",
    tickSpacing: 10,
    native,
  });
  const actionsOf = async (s: TransactionStep) => {
    const { calls } = await buildRouteCalls(s, sender);
    const last = calls[calls.length - 1];
    return decodeExecute(last.to === ALLOWANCE_HOLDER ? decodeExec(last.data as Hex).args[4] : (last.data as Hex))
      .actions;
  };

  test("a WETH input unwraps before selling native, and wraps what a partial fill leaves for the sweep", async () => {
    const h = v4(WETH, BASE_USDC, 10n ** 18n, 3_000_000_000n, "in");
    mockBalances({ [WETH.toLowerCase()]: 10n ** 18n });
    const actions = await actionsOf(step({ legs: [{ input: ta(WETH, 10n ** 18n, "WETH"), route: route([h]) }] }));
    expect(actions).toEqual([
      transferFromAction(settler, WETH, 10n ** 18n, DEADLINE),
      unwrapAction(WETH),
      hopAction(settler, h, slip(3_000_000_000n)),
      wrapAction(WETH),
      sweepAction(WETH, sender),
      feeAction(BASE_USDC),
    ]);
  });

  test("a native input sells its ETH directly, without wrapping first", async () => {
    const amount = 3n * 10n ** 17n;
    const h = v4(WETH, BASE_USDC, amount, 900_000_000n, "in");
    mockBalances({}, 10n ** 18n);
    const actions = await actionsOf(step({ legs: [{ input: ta(zeroAddress, amount, "ETH"), route: route([h]) }] }));
    expect(actions).toEqual([
      hopAction(settler, h, slip(900_000_000n)),
      wrapAction(WETH),
      sweepAction(WETH, sender),
      feeAction(BASE_USDC),
    ]);
  });

  test("bought ETH is wrapped before a WETH hop, and a native payout unwraps it again at the end", async () => {
    const DAI: Address = "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb";
    const toEth = v4(DAI, WETH, 10n ** 21n, 3n * 10n ** 17n, "out");
    const ethToUsdc = hop(WETH, BASE_USDC, 3n * 10n ** 17n, 900_000_000n);
    mockBalances({ [DAI.toLowerCase()]: 10n ** 21n });
    const actions = await actionsOf(
      step({ legs: [{ input: ta(DAI, 10n ** 21n, "DAI"), route: route([toEth, ethToUsdc]) }] }),
    );
    expect(actions).toEqual([
      transferFromAction(settler, DAI, 10n ** 21n, DEADLINE),
      hopAction(settler, toEth, slip(3n * 10n ** 17n)),
      wrapAction(WETH),
      hopAction(settler, ethToUsdc, slip(900_000_000n)),
      sweepAction(DAI, sender),
      sweepAction(WETH, sender),
      feeAction(BASE_USDC),
    ]);

    const toNative = v4(BASE_USDC, WETH, 1_500_000_000n, 5n * 10n ** 17n, "out");
    mockBalances({ [BASE_USDC.toLowerCase()]: 1_500_000_000n });
    const payout = await actionsOf(
      step(
        {
          legs: [{ input: ta(BASE_USDC, 1_500_000_000n, "USDC", 6), route: route([toNative]) }],
          outputToken: zeroAddress,
        },
        ta(zeroAddress, 0n, "ETH"),
      ),
    );
    expect(payout).toEqual([
      transferFromAction(settler, BASE_USDC, 1_500_000_000n, DEADLINE),
      hopAction(settler, toNative, slip(5n * 10n ** 17n)),
      wrapAction(WETH),
      sweepAction(BASE_USDC, sender),
      feeAction(WETH),
      unwrapAction(WETH),
    ]);
  });

  test("a leg that touches Settler's ETH runs after a native leg, whose ETH it would otherwise take", () => {
    const usdcViaNative = {
      token: USDBC,
      hops: [hop(USDBC, WETH, 1n, 1n), v4(WETH, BASE_USDC, 1n, 1n, "in")],
    };
    const eth = { token: zeroAddress, hops: [hop(WETH, BASE_USDC, 1n, 1n)] };
    expect(orderRouteLegs([usdcViaNative, eth])).toEqual([1, 0]);
  });

  test("an ETH leg and a WETH leg through the same native pool don't conflict: the ETH leg sells only its ETH and runs first", () => {
    const ethLeg = { token: zeroAddress, hops: [v4(WETH, BASE_USDC, 1n, 1n, "in")] };
    const wethLeg = { token: WETH, hops: [v4(WETH, BASE_USDC, 1n, 1n, "in")] };
    expect(orderRouteLegs([wethLeg, ethLeg])).toEqual([1, 0]);
    expect(orderRouteLegs([ethLeg, wethLeg])).toEqual([0, 1]);
  });

  test("an atomic ETH + WETH step through a native pool sells the ETH before the WETH leg unwraps", async () => {
    const eth = 3n * 10n ** 17n;
    const ethHop = v4(WETH, BASE_USDC, eth, 900_000_000n, "in");
    const wethHop = v4(WETH, BASE_USDC, 10n ** 18n, 3_000_000_000n, "in");
    mockBalances({ [WETH.toLowerCase()]: 10n ** 18n }, 10n ** 18n);
    const actions = await actionsOf(
      step({
        mode: "atomic",
        legs: [
          { input: ta(WETH, 10n ** 18n, "WETH"), route: route([wethHop]) },
          { input: ta(zeroAddress, eth, "ETH"), route: route([ethHop]) },
        ],
      }),
    );
    expect(actions).toEqual([
      hopAction(settler, ethHop, slip(900_000_000n)),
      wrapAction(WETH),
      unwrapAction(WETH),
      hopAction(settler, wethHop, slip(3_000_000_000n)),
      wrapAction(WETH),
      sweepAction(WETH, sender),
      feeAction(BASE_USDC),
    ]);
  });
});

describe("buildRouteCalls: burn ending", () => {
  const burnStep = (mode: "allowance-holder" | "atomic" = "allowance-holder") =>
    step({ mode, legs: [wethLeg()], ending: { kind: "burn", destinationChainId: ARB, mintRecipient: recipient } });

  test("uses the existing CCTP fee helper with a 10% buffer, Multicall3 caller and no slippage check", async () => {
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n });
    vi.mocked(getBridgeFee).mockResolvedValue(1_000_000n);
    const { calls, minOutput } = await buildRouteCalls(burnStep(), sender);

    const expectedBurn = afterFee(3_000_000_000n);
    expect(getBridgeFee).toHaveBeenCalledWith(expectedBurn, BASE, ARB, "fast");
    const { actions, slippage } = decodeExecute(decodeExec(calls[1].data as Hex).args[4]);
    expect(actions[actions.length - 1]).toBe(
      burnAction(
        tokenMessenger[BASE],
        BASE_USDC,
        chainIdToDomain[ARB],
        pad(recipient).toLowerCase() as Hex,
        getDestinationCaller(ARB),
        1_100_000n,
        1000,
      ),
    );
    expect(actions[actions.length - 2]).toBe(feeAction(BASE_USDC));
    expect(slippage).toEqual({ recipient: zeroAddress, buyToken: zeroAddress, minAmountOut: 0n });
    expect(minOutput).toBe(slip(expectedBurn));
  });

  test("works in atomic mode", async () => {
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n });
    vi.mocked(getBridgeFee).mockResolvedValue(0n);
    const { calls } = await buildRouteCalls(burnStep("atomic"), sender);
    expect(calls[calls.length - 1].to).toBe(settler);
    expect(decodeExecute(calls[calls.length - 1].data as Hex).actions).toEqual([
      hopAction(settler, wethLeg().route.hops[0], slip(3_000_000_000n)),
      sweepAction(WETH, sender),
      feeAction(BASE_USDC),
      expect.any(String),
    ]);
  });
});

describe("simulateRouteDelivery", () => {
  const burnStep = () =>
    step({ legs: [wethLeg()], ending: { kind: "burn", destinationChainId: ARB, mintRecipient: recipient } });
  const burnLog = (
    over: {
      amount?: bigint;
      mintRecipient?: Hex;
      domain?: number;
      address?: Address;
      caller?: Hex;
      token?: Address;
    } = {},
  ) => ({
    address: over.address ?? tokenMessenger[BASE],
    topics: encodeEventTopics({
      abi: tmAbi,
      eventName: "DepositForBurn",
      args: { burnToken: over.token ?? BASE_USDC, depositor: settler, minFinalityThreshold: 1000 },
    }),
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
      [
        over.amount ?? 2_000n,
        over.mintRecipient ?? pad(recipient),
        over.domain ?? chainIdToDomain[ARB],
        pad("0x01"),
        over.caller ?? getDestinationCaller(ARB),
        0n,
        "0x",
      ],
    ),
  });
  const simOk = (logs: unknown[]) =>
    publicClient.simulateCalls.mockResolvedValue({ results: [{ status: "success", logs }] });
  const calls = [{ to: settler, data: "0x" as Hex }];

  test("accepts a burn that matches", async () => {
    simOk([burnLog()]);
    await expect(simulateRouteDelivery(burnStep(), sender, calls, 1_000n)).resolves.toBeUndefined();
  });

  test("rejects a burn whose mintRecipient differs", async () => {
    simOk([burnLog({ mintRecipient: pad(sender) })]);
    await expect(simulateRouteDelivery(burnStep(), sender, calls, 1_000n)).rejects.toThrow(/mintRecipient/);
  });

  test("rejects a burn to the wrong domain, a short burn, a missing burn and a revert", async () => {
    simOk([burnLog({ domain: 99 })]);
    await expect(simulateRouteDelivery(burnStep(), sender, calls, 1_000n)).rejects.toThrow(/domain/i);
    simOk([burnLog({ amount: 999n })]);
    await expect(simulateRouteDelivery(burnStep(), sender, calls, 1_000n)).rejects.toThrow(/minimum/i);
    simOk([]);
    await expect(simulateRouteDelivery(burnStep(), sender, calls, 1_000n)).rejects.toThrow(/DepositForBurn/);
    publicClient.simulateCalls.mockResolvedValue({ results: [{ status: "failure", error: new Error("boom") }] });
    await expect(simulateRouteDelivery(burnStep(), sender, calls, 1_000n)).rejects.toThrow(/reverted: boom/);
  });

  test("rejects a burn of another token or with another destinationCaller", async () => {
    simOk([burnLog({ token: WETH })]);
    await expect(simulateRouteDelivery(burnStep(), sender, calls, 1_000n)).rejects.toThrow(/not USDC/);
    simOk([burnLog({ caller: pad("0x02") })]);
    await expect(simulateRouteDelivery(burnStep(), sender, calls, 1_000n)).rejects.toThrow(/destinationCaller/);
  });

  test("ignores a DepositForBurn emitted by another contract", async () => {
    simOk([burnLog({ address: recipient })]);
    await expect(simulateRouteDelivery(burnStep(), sender, calls, 1_000n)).rejects.toThrow(/DepositForBurn/);
  });

  test("passes through when eth_simulateV1 is unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    publicClient.simulateCalls.mockRejectedValue(new Error("the method eth_simulateV1 does not exist"));
    await expect(simulateRouteDelivery(burnStep(), sender, calls, 1_000n)).resolves.toBeUndefined();
    await expect(simulateRouteDelivery(step({ legs: [wethLeg()] }), sender, calls, 1_000n)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test("payout endings require the recipient to receive the minimum", async () => {
    const transfer = (value: bigint) => ({
      address: BASE_USDC,
      topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: settler, to: recipient } }),
      data: encodeAbiParameters([{ type: "uint256" }], [value]),
    });
    const s = step({ legs: [wethLeg()] });
    simOk([transfer(1_000n)]);
    await expect(simulateRouteDelivery(s, sender, calls, 1_000n)).resolves.toBeUndefined();
    simOk([transfer(999n)]);
    await expect(simulateRouteDelivery(s, sender, calls, 1_000n)).rejects.toThrow(/below the quoted minimum/);
  });
});

describe("native payout simulation", () => {
  const nativeStep = (to: Address) =>
    step(
      {
        legs: [
          {
            input: ta(BASE_USDC, 1_500_000_000n, "USDC", 6),
            route: route([hop(BASE_USDC, WETH, 1_500_000_000n, 5n * 10n ** 17n)]),
          },
        ],
        outputToken: zeroAddress,
        ending: { kind: "payout", recipient: to },
      },
      ta(zeroAddress, 0n, "ETH"),
    );
  const calls = [{ to: ALLOWANCE_HOLDER, data: "0x" as Hex }];
  const word = (n: bigint) => encodeAbiParameters([{ type: "uint256" }], [n]);
  const sim = (before: bigint, after: bigint) =>
    publicClient.simulateCalls.mockResolvedValue({
      results: [
        { status: "success", data: word(before) },
        { status: "success", data: "0x" },
        { status: "success", data: word(after) },
      ],
    });

  test.each([
    ["recipient = sender", sender],
    ["recipient != sender", recipient],
  ])("passes when the %s balance delta meets the minimum", async (_, to) => {
    sim(10n, 110n);
    await expect(simulateRouteDelivery(nativeStep(to), sender, calls, 100n)).resolves.toBeUndefined();
    const arg = publicClient.simulateCalls.mock.calls[0][0];
    expect(arg.account).toBe(sender);
    expect(arg.calls).toHaveLength(3);
    expect(
      decodeFunctionData({ abi: parseAbi(["function getEthBalance(address)"]), data: arg.calls[0].data }).args,
    ).toEqual([to]);
  });

  test("a short delivery throws", async () => {
    sim(10n, 109n);
    await expect(simulateRouteDelivery(nativeStep(recipient), sender, calls, 100n)).rejects.toThrow(
      /below the quoted minimum/,
    );
  });

  test("a revert throws and a missing eth_simulateV1 passes through", async () => {
    publicClient.simulateCalls.mockResolvedValue({ results: [{ status: "failure", error: new Error("boom") }] });
    await expect(simulateRouteDelivery(nativeStep(recipient), sender, calls, 100n)).rejects.toThrow(/reverted: boom/);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    publicClient.simulateCalls.mockRejectedValue(new Error("no eth_simulateV1"));
    await expect(simulateRouteDelivery(nativeStep(recipient), sender, calls, 100n)).resolves.toBeUndefined();
    warn.mockRestore();
  });
});

describe("buildRouteCalls guards", () => {
  test("approval uses the sender as walletAddress", async () => {
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n });
    const leg = wethLeg();
    leg.input.walletAddress = recipient;
    await buildRouteCalls(step({ legs: [leg] }), sender);
    expect(buildERC20ApprovalCalls).toHaveBeenCalledWith(
      expect.objectContaining({ walletAddress: sender }),
      ALLOWANCE_HOLDER,
    );
  });

  test("atomic legs sharing an input token throw", async () => {
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n });
    await expect(buildRouteCalls(step({ mode: "atomic", legs: [wethLeg(), wethLeg()] }), sender)).rejects.toThrow(
      /share the input token/,
    );
  });

  test("a native payout must end in wrapped native", async () => {
    mockBalances({ [BASE_USDC.toLowerCase()]: 2_000_000_000n });
    const leg = {
      input: ta(BASE_USDC, 1_000_000n, "USDC", 6),
      route: route([hop(BASE_USDC, USDBC, 1_000_000n, 999_000n)]),
    };
    await expect(
      buildRouteCalls(step({ legs: [leg], outputToken: zeroAddress }, ta(zeroAddress, 0n, "ETH")), sender),
    ).rejects.toThrow(/wrapped native/);
  });

  test("rejects an unpinned Settler and a non-Settler chain", async () => {
    mockBalances({ [WETH.toLowerCase()]: 10n ** 19n });
    await expect(buildRouteCalls(step({ legs: [wethLeg()], settler: recipient }), sender)).rejects.toThrow(
      /pinned Settler/,
    );
    await expect(buildRouteCalls({ ...step({ legs: [wethLeg()] }), chainId: 100 }, sender)).rejects.toThrow(
      /not routed/,
    );
  });
});
