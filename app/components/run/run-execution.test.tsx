import { cleanup, render, screen, within } from "@testing-library/react";
import { parse, stringify } from "superjson";
import { makeToken, WALLET } from "test/test-helpers";
import {
  type Account,
  type Address,
  type Chain,
  decodeFunctionData,
  erc20Abi,
  type Hex,
  type WalletClient,
} from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { withRetry, withSkip } from "~/hooks/use-consolidation-execution";
import { forgetUnsavedSends } from "~/lib/open-sends";
import { runOutcome } from "~/lib/run-outcome";
import { runTotals } from "~/lib/run-totals";
import type { ConsolidationState, TokenAmount, TransactionStep } from "~/lib/types";

// What the page says after the real executor skipped, cut and stopped steps. Only the chain, the wallet and the outside
// services are replaced.
vi.mock("~/lib/delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/delora")>()),
  executeDeloraSwap: vi.fn(),
  getSwapQuote: vi.fn(async (_in: unknown, out: TokenAmount) => out),
}));
vi.mock("~/lib/cctp");
vi.mock("~/lib/omnibridge");
vi.mock("~/lib/gas-refuel");
vi.mock("viem/actions", () => ({
  estimateGas: vi.fn(async () => 100_000n),
  getTransactionCount: vi.fn(async () => 5),
  waitForTransactionReceipt: vi.fn(),
}));
vi.mock("~/lib/gas", () => ({ getNativeBalance: vi.fn() }));
vi.mock("~/lib/public-client", () => ({
  retryOnRateLimit: <T,>(fn: () => Promise<T>) => fn(),
  getPublicClient: () => ({
    readContract: async () => 2n ** 128n,
    getBalance: async () => 2n ** 128n,
    getTransactionCount: async () => 5,
    getTransactionReceipt: async () => {
      throw Object.assign(new Error("not found"), { name: "TransactionReceiptNotFoundError" });
    },
  }),
}));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("~/context/currency-provider", () => ({ useFormatFiat: () => (usd: number) => `$${usd.toFixed(2)}` }));

import { waitForTransactionReceipt } from "viem/actions";
import { executeCCTPBurn, executeCCTPMint, retrieveAttestations } from "~/lib/cctp";
import { executeDeloraSwap } from "~/lib/delora";
import { executeConsolidationPlan } from "~/lib/execution";
import { RunSteps } from "./run-steps";

const ARB = 42161;
const OP = 10;
const BASE = 8453;
const USDC = {
  [ARB]: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  [OP]: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  [BASE]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
} as Record<number, Address>;
const USDT = "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2" as Address;
const WETH = "0x4200000000000000000000000000000000000006" as Address;
const EXTERNAL = "0x9999999999999999999999999999999999999999" as Address;
const HASH = `0x${"7".repeat(64)}` as Hex;

const usdc = (dollars: number, over: Partial<TokenAmount> = {}, chainId = BASE) =>
  makeToken(USDC[chainId], BigInt(Math.round(dollars * 1e6)), chainId, { symbol: "USDC", ...over });
const usdt = (dollars: number) => makeToken(USDT, BigInt(dollars * 1e6), BASE, { symbol: "USDT" });
const step = (over: Partial<TransactionStep> & Pick<TransactionStep, "id" | "type" | "inputTokens" | "outputToken">) =>
  ({ status: "pending", chainId: BASE, quotedAt: Date.now(), ...over }) as TransactionStep;

const swapped = (over: Partial<TransactionStep> = {}) =>
  step({
    id: "swap",
    type: "swap",
    inputTokens: [usdt(40)],
    outputToken: usdc(39.9, { provenance: "swap" }),
    ...over,
  });

const sendTransaction = vi.fn();
const wallet = {
  account: { address: WALLET } as Account,
  chain: { id: BASE } as Chain,
  switchChain: vi.fn(),
  addChain: vi.fn(),
  sendTransaction,
} as unknown as WalletClient;

const run = (over: Partial<ConsolidationState>): ConsolidationState => ({
  id: "run-1",
  currentStepIndex: 0,
  status: "ready",
  results: {},
  plan: [],
  sourceTokens: [],
  destinationToken: usdc(0),
  destinationIsOwn: true,
  prices: Object.fromEntries(
    [...Object.entries(USDC), [BASE, USDT]].map(([chainId, token]) => [`${chainId}:${String(token).toLowerCase()}`, 1]),
  ),
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

const leftovers = (state: ConsolidationState) => runOutcome(state).leftovers;
/** What arrives, when that is certain. */
function receivedAmount(state: ConsolidationState): bigint | undefined {
  const { amount, certainty } = runOutcome(state).received;
  return certainty === "exact" ? amount : undefined;
}

/** Runs until it ends or pauses. What comes back is what is stored. */
async function execute(state: ConsolidationState | null): Promise<ConsolidationState> {
  let last = state as ConsolidationState;
  const copy = (s: ConsolidationState): ConsolidationState => parse(stringify(s));
  for await (const next of executeConsolidationPlan(copy(last), wallet as never, { onInterimState: () => true }))
    last = copy(next);
  return last;
}
const rejection = () => Object.assign(new Error("User rejected the request."), { code: 4001 });
/** What the last transfer sent, read from its call. */
const transferredAmount = () =>
  decodeFunctionData({ abi: erc20Abi, data: sendTransaction.mock.lastCall?.[0].data }).args?.[1];
function shownSteps(state: ConsolidationState): string[] {
  cleanup();
  render(<RunSteps state={state} />);
  return within(screen.getByRole("list"))
    .getAllByRole("listitem")
    .map((item) => {
      const copy = item.cloneNode(true) as Element;
      for (const hidden of copy.querySelectorAll("[aria-hidden=true]")) hidden.remove();
      return (copy.textContent ?? "").replace(/\s+/g, " ").trim();
    });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  forgetUnsavedSends();
  sendTransaction.mockReset().mockResolvedValue(HASH);
  vi.mocked(waitForTransactionReceipt)
    .mockReset()
    .mockResolvedValue({ status: "success", logs: [], transactionHash: HASH } as never);
  vi.mocked(executeDeloraSwap)
    .mockReset()
    .mockImplementation(async (tokens, out, sendCalls, hints) => {
      const call = { to: USDT, data: "0x12345678" as Hex };
      const [transactionHash] = await sendCalls(
        "swap",
        tokens[0].chainId,
        tokens[0].walletAddress,
        [call],
        "atomic-steps",
        hints,
      );
      return { amount: out.amount, transactionHash };
    });
  vi.mocked(executeCCTPBurn).mockReset();
  vi.mocked(executeCCTPMint).mockReset();
  vi.mocked(retrieveAttestations).mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("a skipped input no longer counts", () => {
  const plan = () => [
    swapped(),
    step({
      id: "send",
      type: "transfer",
      inputTokens: [usdc(100), usdc(39.9, { provenance: "swap" })],
      outputToken: usdc(139.9, { walletAddress: EXTERNAL }),
    }),
  ];
  const state = () =>
    run({
      plan: plan(),
      sourceTokens: [usdt(40), usdc(100)],
      destinationToken: usdc(0, { walletAddress: EXTERNAL }),
      destinationIsOwn: false,
    });

  test("a transfer: 100 will arrive, not 139.90, and fees aren't a gain", async () => {
    vi.mocked(executeDeloraSwap).mockRejectedValue(rejection());
    const paused = await execute(state());
    expect(paused.status).toBe("paused");
    sendTransaction.mockRejectedValue(rejection());
    const again = await execute(withSkip(paused));
    expect(again.plan.map(({ status }) => status)).toEqual(["skipped", "failed"]);

    expect(receivedAmount(again)).toBe(100_000_000n);
    const totals = runTotals(again);
    expect(totals.notMovedUsd).toBeCloseTo(40);
    expect(totals.feesAndPriceUsd).toBeCloseTo(0);
    expect(shownSteps(again)[1]).toContain("Send 100.00 USDC ($100.00) to");
  });

  test("a transfer: what is sent is 100 and nothing else", async () => {
    vi.mocked(executeDeloraSwap).mockRejectedValue(rejection());
    const done = await execute(withSkip(await execute(state())));
    expect(done.status).toBe("partial");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(transferredAmount()).toBe(100_000_000n);
    expect(receivedAmount(done)).toBe(100_000_000n);
  });

  test("a claim of two bridges, before and after the executor gets to it", async () => {
    const burn = (id: string, chainId: number, dollars: number) =>
      step({
        id,
        type: "bridge",
        chainId,
        inputTokens: [usdc(dollars, {}, chainId)],
        outputToken: usdc(dollars, { provenance: id }),
      });
    const minted = [usdc(60, { provenance: "b1" }), usdc(40, { provenance: "b2" })] as [TokenAmount, ...TokenAmount[]];
    vi.mocked(executeCCTPBurn).mockResolvedValueOnce([HASH, ARB]).mockRejectedValueOnce(rejection());
    const first = await execute(
      run({
        sourceTokens: [usdc(60, {}, ARB), usdc(40, {}, OP)],
        plan: [
          burn("b1", ARB, 60),
          burn("b2", OP, 40),
          step({ id: "wait", type: "attestation", inputTokens: minted, outputToken: usdc(0) }),
          step({ id: "claim", type: "claim", inputTokens: minted, outputToken: usdc(100) }),
        ],
      }),
    );
    expect(first.plan.map(({ status }) => status)).toEqual(["success", "failed", "pending", "pending"]);
    expect(receivedAmount(first)).toBe(100_000_000n); // Retry can still bring the other 40

    vi.mocked(retrieveAttestations).mockRejectedValueOnce(new Error("ATTESTATION_TIMEOUT"));
    const waiting = await execute(withSkip(first));
    expect(waiting.plan.map(({ status }) => status)).toEqual(["success", "skipped", "failed", "pending"]);
    expect(receivedAmount(waiting)).toBe(60_000_000n);
    expect(shownSteps(waiting)[3]).toContain("Claim 60.00 USDC");

    vi.mocked(retrieveAttestations).mockResolvedValue([
      { decodedMessage: { decodedMessageBody: { amount: "60000000", feeExecuted: "0" } } },
    ] as never);
    vi.mocked(executeCCTPMint).mockRejectedValueOnce(rejection());
    const claiming = await execute(withRetry(waiting));
    expect(claiming.plan.map(({ status }) => status)).toEqual(["success", "skipped", "success", "failed"]);
    expect(receivedAmount(claiming)).toBe(60_000_000n);
    expect(runTotals(claiming).feesAndPriceUsd).toBeCloseTo(0);
    expect(shownSteps(claiming)[3]).toContain("Claim 60.00 USDC");
  });

  test("a swap of what is left: nobody knows what it will give until it is done", async () => {
    const weth = makeToken(WETH, 5n * 10n ** 16n, BASE, { symbol: "WETH", decimals: 18 });
    vi.mocked(executeDeloraSwap).mockRejectedValue(rejection());
    const paused = await execute(
      run({
        sourceTokens: [usdt(40), usdc(100)],
        destinationToken: { ...weth, amount: undefined } as never,
        plan: [
          swapped(),
          step({
            id: "last",
            type: "swap",
            inputTokens: [usdc(100), usdc(39.9, { provenance: "swap" })],
            outputToken: weth,
          }),
        ],
      }),
    );
    const again = await execute(withSkip(paused));
    expect(again.plan.map(({ status }) => status)).toEqual(["skipped", "failed"]);
    expect(receivedAmount(again)).toBeUndefined();
    expect(runTotals(again).feesAndPriceUsd).toBeUndefined();

    vi.mocked(executeDeloraSwap).mockImplementation(async () => ({ amount: 3n * 10n ** 16n, transactionHash: HASH }));
    expect(receivedAmount(await execute(withRetry(again)))).toBe(3n * 10n ** 16n);
  });
});

describe("a step that was skipped but may have been sent", () => {
  const state = () => run({ sourceTokens: [usdt(40), usdc(100)], plan: [swapped({ outputToken: usdc(39.9) })] });

  test("after a timeout: not called 'not moved', no fees, no exact amount, and the link stays", async () => {
    vi.mocked(waitForTransactionReceipt).mockRejectedValue(new Error("Timed out while waiting"));
    const paused = await execute(state());
    expect(paused.plan[0]).toMatchObject({ status: "failed", error: { code: "TIMEOUT" } });
    const done = await execute(withSkip(paused));
    expect(done.status).toBe("partial");

    expect(runTotals(done)).toMatchObject({ notMovedUsd: 0, feesAndPriceUsd: undefined });
    expect(receivedAmount(done)).toBeUndefined();
    expect(leftovers(done)).toEqual([
      expect.objectContaining({ kind: "unsure", token: expect.objectContaining({ symbol: "USDT" }) }),
    ]);
    expect(shownSteps(done)[0]).toContain("We'll check if this was sent");
    expect(screen.getByRole("link", { name: /View tx/ })).toHaveAttribute("href", `https://basescan.org/tx/${HASH}`);
  });

  test("after SEND_UNCERTAIN, without a hash", async () => {
    sendTransaction.mockReturnValue(new Promise(() => {}));
    // The tab closed while the wallet was asking.
    let closed: ConsolidationState | undefined;
    void (async () => {
      const options = {
        onInterimState: (s: ConsolidationState) => {
          closed = parse(stringify(s));
        },
      };
      for await (const _ of executeConsolidationPlan(state(), wallet as never, options));
    })();
    await vi.waitFor(() => expect(sendTransaction).toHaveBeenCalled());
    const paused = await execute(closed as ConsolidationState);
    expect(paused.plan[0]).toMatchObject({ status: "failed", error: { code: "SEND_UNCERTAIN" } });
    const done = await execute(withSkip(paused));
    expect(runTotals(done)).toMatchObject({ notMovedUsd: 0, feesAndPriceUsd: undefined });
    expect(receivedAmount(done)).toBeUndefined();
    expect(shownSteps(done)[0]).toContain("We'll check if this was sent");
  });

  test("a rejected step that was skipped did not move", async () => {
    sendTransaction.mockRejectedValue(rejection());
    const done = await execute(withSkip(await execute(state())));
    expect(runTotals(done).notMovedUsd).toBeCloseTo(40);
    expect(receivedAmount(done)).toBe(100_000_000n);
    expect(shownSteps(done)[0]).not.toContain("We'll check");
  });
});
