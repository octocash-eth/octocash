import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { parse, stringify } from "superjson";
import { makeToken, WALLET } from "test/test-helpers";
import { type Account, type Address, type Chain, type Hex, type WalletClient, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { answerOf, withRetry, withSkip } from "~/hooks/use-consolidation-execution";
import { forgetUnsavedSends, type GoOnAnyway } from "~/lib/open-sends";
import { runOutcome } from "~/lib/run-outcome";
import { runTotals } from "~/lib/run-totals";
import type { ConsolidationState, TokenAmount, TransactionStep } from "~/lib/types";

// Whether the money of a step that stopped surely didn't move: from the send, through the real executor, to what the page
// says when paused, after Skip and after Retry. Only the chain, the wallet and the outside services are replaced.
vi.mock("~/lib/delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/delora")>()),
  executeDeloraSwap: vi.fn(),
  getSwapQuote: vi.fn(async (_in: unknown, out: TokenAmount) => out),
}));
vi.mock("~/lib/cctp");
vi.mock("~/lib/omnibridge");
vi.mock("~/lib/gas-refuel");
vi.mock("~/lib/api/safe-transaction-service", () => ({
  getPendingSafeTxs: vi.fn(async () => []),
  getSafeTx: vi.fn(),
  proposeSafeTx: vi.fn(),
}));
vi.mock("~/lib/safe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/safe")>()),
  readSafeInfo: vi.fn(),
  signSafeTx: vi.fn(),
}));
vi.mock("viem/actions", () => ({
  estimateGas: vi.fn(async () => 100_000n),
  getTransactionCount: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}));
vi.mock("~/lib/gas", () => ({ getNativeBalance: vi.fn() }));
const chain = vi.hoisted(() => ({ receipts: new Map<string, object>(), nonce: 5 }));
vi.mock("~/lib/public-client", () => ({
  retryOnRateLimit: <T,>(fn: () => Promise<T>) => fn(),
  getPublicClient: () => ({
    readContract: async ({ functionName }: { functionName: string }) => (functionName === "nonce" ? 7n : 2n ** 128n),
    getBalance: async () => 2n ** 128n,
    getTransactionCount: async () => chain.nonce,
    getTransactionReceipt: async ({ hash }: { hash: string }) => {
      const receipt = chain.receipts.get(hash);
      if (receipt) return receipt;
      throw Object.assign(new Error("not found"), { name: "TransactionReceiptNotFoundError" });
    },
  }),
}));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useAccount: () => ({ addresses: [], isConnected: true, status: "connected" }),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/context/run-provider", () => ({ useActiveRun: () => null }));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("~/context/currency-provider", () => ({ useFormatFiat: () => (usd: number) => `$${usd.toFixed(2)}` }));

import { getTransactionCount, waitForTransactionReceipt } from "viem/actions";
import { getPendingSafeTxs, getSafeTx, proposeSafeTx } from "~/lib/api/safe-transaction-service";
import { executeDeloraSwap } from "~/lib/delora";
import { executeConsolidationPlan } from "~/lib/execution";
import { getNativeBalance } from "~/lib/gas";
import { getGasRefuelQuote } from "~/lib/gas-refuel";
import { readSafeInfo, signSafeTx } from "~/lib/safe";
import { RunPaused } from "./run-progress";
import { RunResult } from "./run-result";

const BASE = 8453;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const USDT = "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2" as Address;
const DAI = "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb" as Address;
const SAFE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const CO_SIGNER = "0x2222222222222222222222222222222222222222" as Address;
const ROUTER = "0x5555555555555555555555555555555555555555" as Address;
const APPROVE = { to: USDT, data: "0x095ea7b3" as Hex };
const SWAP = { to: ROUTER, data: "0x12345678" as Hex };
const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

const usdc = (dollars: number, over: Partial<TokenAmount> = {}) =>
  makeToken(USDC, BigInt(Math.round(dollars * 1e6)), BASE, { symbol: "USDC", ...over });
const usdt = (over: Partial<TokenAmount> = {}) => makeToken(USDT, 40_000_000n, BASE, { symbol: "USDT", ...over });

const sendTransaction = vi.fn();
const sendCalls = vi.fn();
const waitForCallsStatus = vi.fn();
const getCallsStatus = vi.fn();
const wallet = {
  account: { address: WALLET } as Account,
  chain: { id: BASE } as Chain,
  switchChain: vi.fn(),
  addChain: vi.fn(),
  sendTransaction,
  sendCalls,
  waitForCallsStatus,
  getCallsStatus,
} as unknown as WalletClient;

/** 40 USDT to swap, next to 100 USDC that is already there. */
const run = (step: Partial<TransactionStep> = {}, over: Partial<ConsolidationState> = {}): ConsolidationState => {
  const inputTokens = step.inputTokens ?? [usdt()];
  return {
    id: "run-1",
    currentStepIndex: 0,
    status: "ready",
    results: {},
    plan: [
      {
        id: "swap",
        type: "swap",
        status: "pending",
        chainId: BASE,
        quotedAt: Date.now(),
        inputTokens,
        outputToken: usdc(39.9),
        ...step,
      } as TransactionStep,
    ],
    sourceTokens: [...inputTokens, usdc(100)],
    destinationToken: usdc(0),
    destinationIsOwn: true,
    prices: Object.fromEntries([USDC, USDT, DAI].map((token) => [`${BASE}:${token.toLowerCase()}`, 1])),
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
};

/** The same from a Safe. */
const safeRun = (threshold: number) => {
  vi.mocked(readSafeInfo).mockResolvedValue({
    address: SAFE,
    owners: [WALLET, CO_SIGNER],
    threshold,
    nonce: 7,
    version: "1.4.1",
  });
  return run({
    inputTokens: [usdt({ walletAddress: SAFE })],
    execution: {
      via: "safe",
      safeAddress: SAFE,
      ownerAddress: WALLET,
      threshold,
      safeVersion: "1.4.1",
      batchId: "batch",
    },
  });
};

const copy = (state: ConsolidationState): ConsolidationState => parse(stringify(state));
async function execute(
  state: ConsolidationState | null,
  save: () => boolean = () => true,
  goOnAnyway: GoOnAnyway | undefined = undefined,
) {
  let last = state as ConsolidationState;
  for await (const next of executeConsolidationPlan(copy(last), wallet as never, { onInterimState: save, goOnAnyway }))
    last = copy(next);
  return last;
}
/** The button Send again anyway. */
const sendAgain = (state: ConsolidationState) => execute(withRetry(state), undefined, answerOf(state));
/** The run as it is stored when the tab closes while the wallet is asked. */
async function closeWhileAsking(state: ConsolidationState | null, requests: number) {
  let last = state as ConsolidationState;
  const onInterimState = (next: ConsolidationState) => {
    last = copy(next);
  };
  void (async () => {
    for await (const next of executeConsolidationPlan(copy(last), wallet as never, { onInterimState }))
      last = copy(next);
  })();
  await vi.waitFor(() => expect(sendTransaction).toHaveBeenCalledTimes(requests));
  return last;
}
const rejection = () => Object.assign(new Error("User rejected the request."), { code: 4001 });
const mined =
  (status: "success" | "reverted") =>
  async (_client: unknown, { hash }: { hash: Hex }) => {
    const receipt = { status, logs: [], to: ROUTER, transactionHash: hash };
    chain.receipts.set(hash, receipt);
    chain.nonce += 1;
    return receipt as never;
  };
const timeout = () => Promise.reject(new Error("Timed out while waiting"));
const asked = () => sendTransaction.mock.calls.map(([tx]) => ({ to: tx.to, nonce: tx.nonce }));
/** What the swap asks the wallet for. */
const swapWith = (...calls: { to: Address; data: Hex }[]) =>
  vi.mocked(executeDeloraSwap).mockImplementation(async (tokens, out, send, hints) => {
    const [{ chainId, walletAddress }] = tokens;
    const [transactionHash] = await send("swap", chainId, walletAddress, calls, "atomic-steps", hints);
    return { amount: out.amount, transactionHash };
  });

function showPaused(state: ConsolidationState): string {
  cleanup();
  const nothing = () => {};
  render(
    <MemoryRouter>
      <RunPaused
        state={state}
        missingSigners={[]}
        canSkip
        startError={null}
        isStarting={false}
        isConnecting={false}
        otherRun={null}
        onResume={nothing}
        onRetry={nothing}
        onSkip={nothing}
      />
    </MemoryRouter>,
  );
  const text = screen.getByRole("alert").textContent ?? "";
  // With what is behind the (i).
  const more = screen.queryByRole("button", { name: "About this step" });
  if (!more) return text;
  fireEvent.click(more);
  const said = screen.getByRole("dialog", { name: "About this step" }).textContent;
  fireEvent.click(more);
  return `${text} ${said}`;
}
function showResult(state: ConsolidationState): string {
  cleanup();
  const { container } = render(
    <MemoryRouter>
      <RunResult state={state} />
    </MemoryRouter>,
  );
  return container.textContent ?? "";
}
const step = () => within(screen.getByRole("list", { name: "Steps" })).getByRole("listitem");

function expectInWallet(paused: ConsolidationState, owner = "wallet") {
  const text = showPaused(paused);
  expect(text).toContain(`The money is in your ${owner}: 40 USDT on Base in`);
  expect(text).not.toContain("can't tell");
  expect(step().textContent).toContain("Stopped here");
}
async function expectNotMoved(paused: ConsolidationState) {
  const done = await execute(withSkip(paused));
  expect(done.status).toBe("partial");
  const totals = runTotals(done);
  expect(totals.usedUsd).toBeCloseTo(140);
  expect(totals.notMovedUsd).toBeCloseTo(40);
  expect(totals.receivedUsd).toBeCloseTo(100);
  expect(totals.feesAndPriceUsd).toBeCloseTo(0);
  const text = showResult(done);
  expect(text).toContain("Some steps were skipped");
  expect(text).toContain("Not moved");
  expect(text).not.toContain("can't tell");
  return done;
}
async function expectCantTell(paused: ConsolidationState) {
  expect(paused.plan[0].status).toBe("failed");
  expect(showPaused(paused)).not.toContain("The money is in");
  expect(step().textContent).toContain("May have been sent");
  const done = await execute(withSkip(paused));
  expect(runOutcome(done).leftovers.map(({ kind }) => kind)).toContain("unsure");
  expect(runTotals(done).feesAndPriceUsd).toBeUndefined();
  expect(showResult(done)).toContain("Checking if everything arrived");
}

beforeEach(() => {
  localStorage.clear();
  forgetUnsavedSends();
  vi.clearAllMocks();
  for (const mock of [sendTransaction, sendCalls, waitForCallsStatus, getCallsStatus]) mock.mockReset();
  chain.receipts.clear();
  chain.nonce = 5;
  vi.mocked(getTransactionCount).mockImplementation(async () => chain.nonce);
  vi.mocked(waitForTransactionReceipt).mockReset().mockImplementation(mined("success"));
  vi.mocked(getSafeTx).mockReset().mockResolvedValue(null);
  vi.mocked(proposeSafeTx).mockReset().mockResolvedValue(undefined);
  vi.mocked(signSafeTx).mockResolvedValue("0x5170");
  swapWith(SWAP);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("A: the approval is confirmed and the swap is rejected", () => {
  const pause = () => {
    swapWith(APPROVE, SWAP);
    sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection());
    return execute(run());
  };

  test("paused: the money is in the wallet", async () => {
    const paused = await pause();
    expect(paused.plan[0]).toMatchObject({ error: { code: "USER_REJECTED" }, attempt: { nonce: 5 } });
    expectInWallet(paused);
    // That would be the approval.
    expect(within(step()).queryByRole("link", { name: /View tx/ })).not.toBeInTheDocument();
  });

  test("skipped: not moved, and the totals are exact", async () => {
    await expectNotMoved(await pause());
  });

  test("Retry asks for the same as before; rejected again it is still in the wallet", async () => {
    const paused = await pause();
    sendTransaction.mockReset().mockRejectedValueOnce(rejection());
    const again = await execute(withRetry(paused));
    expect(asked()).toEqual([{ to: USDT, nonce: 6 }]);
    expectInWallet(again);

    sendTransaction.mockReset().mockResolvedValueOnce(h(2)).mockResolvedValueOnce(h(3));
    expect((await execute(withRetry(again))).status).toBe("completed");
    expect(asked()).toEqual([
      { to: USDT, nonce: 6 },
      { to: ROUTER, nonce: 7 },
    ]);
  });
});

describe("B: the swap reverted on chain", () => {
  const pause = (save?: () => boolean) => {
    sendTransaction.mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(mined("reverted"));
    return execute(run(), save);
  };
  const link = () => within(step()).getByRole("link", { name: /View tx/ });

  test("paused: the money is in the wallet, with a link to the transaction", async () => {
    const paused = await pause();
    expect(paused.plan[0]).toMatchObject({ transactionHash: h(1), attempt: { sent: [{ isFinalCall: true }] } });
    expectInWallet(paused);
    expect(link()).toHaveAttribute("href", `https://basescan.org/tx/${h(1)}`);
  });

  test("skipped: not moved, the totals are exact, and the link stays", async () => {
    await expectNotMoved(await pause());
    expect(link()).toHaveAttribute("href", `https://basescan.org/tx/${h(1)}`);
  });

  test("Retry sends at the next nonce; a rejection, also after a new approval, doesn't make it unknown", async () => {
    const paused = await pause();
    sendTransaction.mockReset().mockRejectedValueOnce(rejection());
    const rejected = await execute(withRetry(paused));
    expect(asked()).toEqual([{ to: ROUTER, nonce: 6 }]);
    expectInWallet(rejected);
    await expectNotMoved(rejected);

    swapWith(APPROVE, SWAP);
    sendTransaction.mockReset().mockResolvedValueOnce(h(2)).mockRejectedValueOnce(rejection());
    const approved = await execute(withRetry(rejected));
    expectInWallet(approved);

    swapWith(SWAP);
    sendTransaction.mockReset().mockResolvedValueOnce(h(3));
    expect((await execute(withRetry(approved))).status).toBe("completed");
    expect(asked()).toEqual([{ to: ROUTER, nonce: 7 }]);
  });

  test("it reverted after we stopped waiting: known once Retry has read the receipt", async () => {
    sendTransaction.mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(timeout);
    const paused = await execute(run());
    await expectCantTell(paused);
    await mined("reverted")(null, { hash: h(1) });
    sendTransaction.mockReset().mockRejectedValueOnce(rejection());
    const rejected = await execute(withRetry(paused));
    expect(asked()).toEqual([{ to: ROUTER, nonce: 6 }]);
    expectInWallet(rejected);
  });

  test("a failed save of the revert changes nothing", async () => {
    // Asking and the hash are saved; from the revert on, storage is full or throws.
    for (const fail of [() => false, () => expect.unreachable("storage")]) {
      localStorage.clear();
      chain.receipts.clear();
      chain.nonce = 5;
      let saves = 0;
      const paused = await pause(() => (++saves <= 2 ? true : (fail() as boolean)));
      expect(saves).toBe(3);
      expect(paused.plan[0]).toMatchObject({ error: { code: "UNEXPECTED_ERROR" }, transactionHash: h(1) });
      expectInWallet(paused);
    }
  });
});

describe("C: the owner of a Safe rejects the execution", () => {
  const pause = () => {
    sendTransaction.mockRejectedValueOnce(rejection());
    return execute(safeRun(1));
  };

  test("paused: the money is in the Safe", async () => {
    const paused = await pause();
    expect(paused.plan[0].error?.code).toBe("USER_REJECTED");
    expect(paused.plan[0].attempt).toBeUndefined();
    expect(paused.metadata?.safe?.proposals?.batch).toMatchObject({ threshold: 1, status: "executing" });
    expectInWallet(paused, "Safe");
  });

  test("skipped: not moved, and the totals are exact", async () => {
    await expectNotMoved(await pause());
  });

  test("Retry asks for the same execution", async () => {
    const paused = await pause();
    const [[first]] = sendTransaction.mock.calls;
    sendTransaction.mockReset().mockRejectedValueOnce(rejection());
    const again = await execute(withRetry(paused));
    expect(sendTransaction.mock.calls.map(([tx]) => [tx.to, tx.nonce, tx.data])).toEqual([
      [first.to, first.nonce, first.data],
    ]);
    expectInWallet(again, "Safe");
  });

  test("threshold 2: the co-signers can still execute it, so we can't tell", async () => {
    const confirmation = (owner: Address) => ({ owner, signature: "0x5170" });
    vi.mocked(getSafeTx).mockImplementation(
      async (_chainId, safeTxHash) =>
        ({
          safeTxHash,
          nonce: 7,
          isExecuted: false,
          isSuccessful: null,
          transactionHash: null,
          confirmations: [confirmation(WALLET), confirmation(CO_SIGNER)],
          confirmationsRequired: 2,
        }) as never,
    );
    sendTransaction.mockRejectedValueOnce(rejection());
    const paused = await execute(safeRun(2));
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(paused.plan[0].error?.code).toBe("USER_REJECTED");
    await expectCantTell(paused);
  });

  describe("planned with one signature, posted because two were needed, and then one is enough", () => {
    const posted = async (post: () => Promise<void> = async () => {}) => {
      const state = safeRun(1);
      safeRun(2); // what the Safe needs now
      vi.mocked(signSafeTx).mockResolvedValue("0x5170");
      vi.mocked(proposeSafeTx).mockImplementationOnce(async () => {
        safeRun(1); // and what it needs from then on
        await post();
      });
      vi.mocked(getSafeTx).mockResolvedValue({
        isExecuted: false,
        confirmations: [{ owner: WALLET, signature: "0x5170" }],
        confirmationsRequired: 2, // the service is behind
      } as never);
      return execute(state);
    };

    test("an earlier transaction goes first: the others can still execute ours", async () => {
      vi.mocked(getPendingSafeTxs).mockResolvedValueOnce([{ nonce: 7, safeTxHash: h(70) } as never]);
      const paused = await posted();
      expect(proposeSafeTx).toHaveBeenCalledTimes(1);
      expect(paused.plan[0].error?.code).toBe("SAFE_QUEUE_BLOCKED");
      expect(paused.metadata?.safe?.proposals?.batch).toMatchObject({ safeNonce: 8, threshold: 1, posted: true });
      await expectCantTell(paused);
    });

    test("the owner rejects the execution: the others can still execute it", async () => {
      sendTransaction.mockRejectedValueOnce(rejection());
      const paused = await posted();
      expect(proposeSafeTx).toHaveBeenCalledTimes(1);
      expect(paused.plan[0].error?.code).toBe("USER_REJECTED");
      expect(paused.metadata?.safe?.proposals?.batch).toMatchObject({ status: "executing", threshold: 1 });
      await expectCantTell(paused);
    });

    test("the post got no answer, so it may have arrived", async () => {
      const failed = await posted(() => Promise.reject(new Error("down")));
      expect(failed.metadata?.safe?.proposals?.batch).toMatchObject({ posted: true });
      sendTransaction.mockRejectedValueOnce(rejection());
      const paused = await execute(withRetry(failed));
      expect(paused.plan[0].error?.code).toBe("USER_REJECTED");
      await expectCantTell(paused);
    });
  });
});

describe("still can't tell", () => {
  test("an approval, and a request that is open", async () => {
    swapWith(APPROVE, SWAP);
    sendTransaction.mockResolvedValueOnce(h(1)).mockReturnValueOnce(new Promise(() => {}));
    await expectCantTell(await execute(await closeWhileAsking(run(), 2)));
  });

  test("after the person went past an unanswered request, whatever the next ones do", async () => {
    sendTransaction.mockReturnValueOnce(new Promise(() => {}));
    const paused = await execute(await closeWhileAsking(run(), 1));
    expect(paused.plan[0].error?.code).toBe("SEND_UNCERTAIN");
    chain.nonce = 6; // something used its nonce, and it may have been that request
    swapWith(APPROVE, SWAP);
    sendTransaction.mockReset().mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection());
    const rejected = await sendAgain(paused);
    expect(asked().map(({ nonce }) => nonce)).toEqual([6, 7]);
    await expectCantTell(rejected);
  });

  test("an approval at the nonce of a payment that never got an answer", async () => {
    sendTransaction.mockReturnValueOnce(new Promise(() => {}));
    const paused = await execute(await closeWhileAsking(run(), 1));
    expect(paused.plan[0].error?.code).toBe("SEND_UNCERTAIN");
    swapWith(APPROVE, SWAP); // the allowance is gone, so the next try starts with an approval
    sendTransaction.mockReset().mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(timeout);
    const timedOut = await sendAgain(paused);
    expect(asked()).toEqual([{ to: USDT, nonce: 5 }]);
    await expectCantTell(timedOut);
  });

  test("that payment took the nonce after all, and the next try only got as far as an approval", async () => {
    sendTransaction.mockReturnValueOnce(new Promise(() => {}));
    const paused = await execute(await closeWhileAsking(run(), 1));
    swapWith(APPROVE, SWAP);
    sendTransaction.mockReset().mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(timeout);
    const timedOut = await sendAgain(paused);
    chain.nonce = 6; // by the payment, not by the approval
    const unsure = await execute(withRetry(timedOut));
    expect(unsure.plan[0].error?.code).toBe("SEND_UNCERTAIN");
    sendTransaction.mockReset().mockResolvedValueOnce(h(2));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(timeout);
    const last = await sendAgain(unsure);
    expect(asked()).toEqual([{ to: USDT, nonce: 6 }]);
    await expectCantTell(last);
  });

  test("a hash from before that the rejected request would have replaced", async () => {
    sendTransaction.mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(timeout);
    const paused = await execute(run());
    const unsure = await execute(withRetry(paused)); // Check again
    expect(unsure.plan[0].error?.code).toBe("SEND_UNCERTAIN");
    sendTransaction.mockReset().mockRejectedValueOnce(rejection());
    const rejected = await sendAgain(unsure);
    expect(asked()).toEqual([{ to: ROUTER, nonce: 5 }]);
    expect(rejected.plan[0].error?.code).toBe("USER_REJECTED");
    await expectCantTell(rejected);
    expect(showPaused(rejected)).toContain("We can't tell if an earlier try was sent");
  });

  test("a step that pays before its last call", async () => {
    const dai = makeToken(DAI, 10n ** 18n, BASE, { symbol: "DAI", decimals: 18 });
    for (const last of ["rejected", "reverted"]) {
      chain.receipts.clear();
      chain.nonce = 5;
      swapWith(SWAP, SWAP);
      sendTransaction.mockReset().mockResolvedValueOnce(h(1));
      if (last === "rejected") sendTransaction.mockRejectedValueOnce(rejection());
      else {
        sendTransaction.mockResolvedValueOnce(h(2));
        vi.mocked(waitForTransactionReceipt)
          .mockImplementationOnce(mined("success"))
          .mockImplementationOnce(mined("reverted"));
      }
      const paused = await execute(run({ inputTokens: [usdt(), dai] }));
      await expectCantTell(paused);
      expect(showPaused(paused)).not.toContain("an earlier try");
    }
  });

  test("a smart wallet's calls without a result", async () => {
    sendCalls.mockResolvedValue({ id: "0xb0" });
    waitForCallsStatus.mockRejectedValue(new Error("Timed out while waiting"));
    const accounts = {
      [WALLET]: { kind: "smart", address: WALLET, deployments: { [BASE]: { chainId: BASE, atomic: "supported" } } },
    } as never;
    const execution = { via: "smart", smartAddress: WALLET, atomic: true, batchId: "batch" } as const;
    const paused = await execute(run({ execution }, { accounts }));
    expect(sendCalls).toHaveBeenCalledTimes(1);
    await expectCantTell(paused);
  });

  test("a reverted transaction next to a second one that is still pending", async () => {
    sendTransaction.mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(mined("reverted"));
    const reverted = await execute(run());
    sendTransaction.mockReset().mockResolvedValueOnce(h(2));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(timeout);
    const paused = await execute(withRetry(reverted));
    await expectCantTell(paused);

    // And when both were saved for one request.
    const [step] = paused.plan;
    const attempt = { ...step.attempt, sent: [{ hash: h(1), isFinalCall: true }, ...(step.attempt?.sent ?? [])] };
    await expectCantTell({ ...paused, plan: [{ ...step, attempt } as TransactionStep] });
  });

  test("the only try is the one we can't tell about: it isn't called an earlier one", async () => {
    sendTransaction.mockRejectedValueOnce(new Error("the wallet went away"));
    const paused = await execute(run());
    const text = showPaused(paused);
    expect(text).toContain("We can't tell if this was sent, so check your wallet's activity first.");
    expect(text).not.toContain("earlier try");
    await expectCantTell(paused);
  });
});

// These also pass on the version before we could say where the money is.
describe("what Retry and a resume send", () => {
  const sent = async (state: ConsolidationState | null) => {
    sendTransaction.mockReset();
    for (const n of [11, 12, 13]) sendTransaction.mockResolvedValueOnce(h(n));
    const { status } = await execute(state);
    return [status, ...asked().map(({ to, nonce }) => `${to === USDT ? "approve" : "swap"} ${nonce}`)];
  };

  test("A", async () => {
    swapWith(APPROVE, SWAP);
    sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection());
    const paused = await execute(run());
    expect(await sent(withRetry(paused))).toEqual(["completed", "approve 6", "swap 7"]);
  });

  test("A, with the tab closed after the approval", async () => {
    swapWith(APPROVE, SWAP);
    sendTransaction.mockResolvedValueOnce(h(1)).mockReturnValueOnce(new Promise(() => {}));
    const closed = await closeWhileAsking(run(), 2);
    expect(await sent(closed)).toEqual(["paused"]);
  });

  test("B, also after a rejection", async () => {
    sendTransaction.mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(mined("reverted"));
    const paused = await execute(run());
    sendTransaction.mockReset().mockRejectedValueOnce(rejection());
    const rejected = await execute(withRetry(paused));
    expect(await sent(withRetry(rejected))).toEqual(["completed", "swap 6"]);
  });

  test("B, with the tab closed before the receipt", async () => {
    sendTransaction.mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(() => new Promise(() => {}));
    const closed = await closeWhileAsking(run(), 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closed.plan[0]).toMatchObject({ status: "executing", attempt: { sent: [{ hash: h(1) }] } });
    const memory = { ...localStorage };
    expect(await sent(closed)).toEqual(["paused"]);

    // Once more from where the tab closed, so also with the memory from then.
    localStorage.clear();
    for (const [key, value] of Object.entries(memory)) localStorage.setItem(key, value);
    chain.nonce = 5;
    await mined("reverted")(null, { hash: h(1) });
    expect(await sent(closed)).toEqual(["completed", "swap 6"]);
  });

  test("a revert that was saved isn't proof for a resume: the chain is", async () => {
    sendTransaction.mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(mined("reverted"));
    const paused = await execute(run());
    chain.receipts.clear();
    expect(await sent(withRetry(paused))).toEqual(["paused"]);
  });

  test("C", async () => {
    sendTransaction.mockRejectedValueOnce(rejection());
    const paused = await execute(safeRun(1));
    expect((await sent(withRetry(paused))).slice(1)).toEqual(["swap 5"]);
  });
});

describe("native coin that is kept back", () => {
  const eth = (amount: bigint) => makeToken(zeroAddress, amount, BASE, { symbol: "ETH", decimals: 18 });
  const native = () => {
    const state = run({
      inputTokens: [eth(9n * 10n ** 17n)],
      estimatedGas: { gasUnits: 1n, maxFeePerGas: 1n, gasCostWei: 10n ** 13n, nativeSymbol: "ETH" },
    });
    state.sourceTokens = [eth(10n ** 18n), usdc(100)];
    state.prices = { ...state.prices, [`${BASE}:${zeroAddress}`]: 2000 };
    return state;
  };

  test("its only step was rejected and skipped: no gas was spent, so all of it is not moved", async () => {
    sendTransaction.mockRejectedValueOnce(rejection());
    const done = await execute(withSkip(await execute(native())));
    const totals = runTotals(done);
    expect(totals.usedUsd).toBeCloseTo(2100);
    expect(totals.notMovedUsd).toBeCloseTo(2000);
    expect(totals.feesAndPriceUsd).toBeCloseTo(0);
    const text = showResult(done);
    expect(text).not.toMatch(/network fees/i);
    expect(screen.queryByRole("button", { name: /About network fees/ })).not.toBeInTheDocument();
  });

  test("its only step reverted and was skipped: that did spend gas", async () => {
    sendTransaction.mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(mined("reverted"));
    const done = await execute(withSkip(await execute(native())));
    expect(runTotals(done).notMovedUsd).toBeCloseTo(1800);
    expect(runTotals(done).networkFeesUsd).toBeCloseTo(0.02);
    showResult(done);
    fireEvent.click(screen.getByRole("button", { name: "About network fees in ETH" }));
    expect(screen.getByText("0.1 ETH kept for network fees")).toBeInTheDocument();
  });
});

describe("an unsure gas top-up", () => {
  const ARB = 42161;
  const topUp = (): ConsolidationState => {
    const gas = usdc(5);
    const state = run();
    state.plan = [
      {
        id: "gas",
        type: "gas-topup",
        status: "pending",
        chainId: BASE,
        inputTokens: [gas],
        outputToken: gas,
        gasTopUpDestinations: [{ chainId: ARB, address: WALLET, amountWei: "1000" }],
      },
      {
        id: "gas-wait",
        type: "gas-topup-wait",
        status: "pending",
        chainId: BASE,
        inputTokens: [{ ...gas, provenance: "gas" }],
        outputToken: gas,
        gasTopUpDestinations: [{ chainId: ARB, address: WALLET, amountWei: "1000" }],
      },
    ];
    state.sourceTokens = [usdc(100)];
    return state;
  };

  test("timed out and skipped: what arrives and the fees aren't known, and the card doesn't say it was used", async () => {
    vi.mocked(getNativeBalance).mockResolvedValue(0n);
    vi.mocked(getGasRefuelQuote).mockResolvedValue({
      provider: "delora",
      fromChainId: BASE,
      toChainId: ARB,
      depositWei: 1000n,
      expectedWei: 1000n,
      minDeliveredWei: 900n,
      tx: { to: ROUTER, data: "0xabcdef", value: 1000n },
    } as never);
    sendTransaction.mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(timeout);
    const paused = await execute(topUp());
    expect(paused.plan[0]).toMatchObject({
      status: "failed",
      error: { code: "TIMEOUT" },
      attempt: { sent: [{ hash: h(1) }] },
    });
    const done = await execute(withSkip(paused));
    expect(done.status).toBe("partial");

    expect(runOutcome(done).received).toEqual({ amount: 95_000_000n, certainty: "at-least" });
    const totals = runTotals(done);
    expect(totals.receivedUsd).toBeUndefined();
    expect(totals.feesAndPriceUsd).toBeUndefined();
    const text = showResult(done);
    expect(text).toContain("At least 95.00 USDC");
    expect(text).not.toContain("Fees and price changes");
    expect(screen.queryByRole("button", { name: /About network fees/ })).not.toBeInTheDocument();
    expect(text).toContain("5 to be checked");
    expect(screen.getByRole("button", { name: "About USDC: 5 to be checked" })).toBeInTheDocument();
  });
});
