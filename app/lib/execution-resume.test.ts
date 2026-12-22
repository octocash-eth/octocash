import { parse, stringify } from "superjson";
import {
  type Account,
  type Address,
  type Chain,
  ContractFunctionZeroDataError,
  encodeAbiParameters,
  type Hex,
  type HttpTransport,
  padHex,
  toEventSelector,
  type WalletClient,
  zeroAddress,
} from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { answerOf } from "~/hooks/use-consolidation-execution";
import { makeToken, WALLET } from "../../test/test-helpers";
import { forgetUnsavedSends } from "./open-sends";
import type { ConsolidationState, SafeProposalRecord, SendAttempt, StepResult, TransactionStep } from "./types";

// Same mocks as execution.test.ts, except that `./send-calls` stays real: what
// counts here is whether the wallet is asked to send, and what was saved first.
vi.mock("./finality", async (importOriginal) => {
  const { getPublicClient } = await import("./public-client");
  return {
    ...(await importOriginal<typeof import("./finality")>()),
    // Here every block counts for good. finality.test.ts and the random test look at the ones that don't.
    finalBlock: vi.fn(async (chainId: number) => getPublicClient(chainId).getBlockNumber?.() ?? 0n),
    assertBlockFinal: vi.fn(),
    assertNonceFinal: vi.fn(),
  };
});
vi.mock("./delora", async () => {
  const actual = await vi.importActual<typeof import("./delora")>("./delora");
  return {
    ...actual,
    executeDeloraSwap: vi.fn(),
    getSwapQuote: vi.fn(),
    buildDeloraCalls: vi.fn(),
    simulateSwapDelivery: vi.fn(),
  };
});
vi.mock("./cctp");
vi.mock("./omnibridge");
vi.mock("./gas-refuel");
vi.mock("./api/safe-transaction-service", () => ({
  getPendingSafeTxs: vi.fn(async () => []),
  getSafeTx: vi.fn(),
  proposeSafeTx: vi.fn(),
}));
vi.mock("./safe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./safe")>()),
  readSafeInfo: vi.fn(),
  signSafeTx: vi.fn(),
}));
vi.mock("viem/actions", () => ({
  estimateGas: vi.fn(),
  getTransactionCount: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}));
vi.mock("./public-client", () => ({
  getPublicClient: vi.fn(),
  retryOnRateLimit: vi.fn(<T>(fn: () => Promise<T>) => fn()),
}));
vi.mock("./gas", () => ({ getNativeBalance: vi.fn() }));

import { estimateGas, getTransactionCount, waitForTransactionReceipt } from "viem/actions";
import { tokenMessenger } from "~/data/cctp-contracts";
import { getSafeTx, proposeSafeTx } from "./api/safe-transaction-service";
import { buildAttemptHooks } from "./attempt-hooks";
import { executeCCTPBurn, executeCCTPMint, retrieveAttestations } from "./cctp";
import { storeConsolidation } from "./consolidation-store";
import { buildDeloraCalls, executeDeloraSwap, getSwapQuote } from "./delora";
import { SendUncertainError } from "./errors";
import { type AttemptOutcome, executeConsolidationPlan, resolveAttempt } from "./execution";
import { assertBlockFinal, assertNonceFinal, finalBlock, NotFinalError } from "./finality";
import { getNativeBalance } from "./gas";
import { getGasRefuelQuote, waitForRefuelDelivery } from "./gas-refuel";
import { executeOmnibridgeBurn, executeOmnibridgeDeposit, waitForOmnibridgeDelivery } from "./omnibridge";
import { allSends, type GoOnAnyway, noteOwnNonces, type OpenSend, usesOwnNonces } from "./open-sends";
import { getPublicClient } from "./public-client";
import { approvedHashSignature, findSafeExecution, readSafeInfo, signSafeTx } from "./safe";
import { settleSend } from "./send-fate";
import { paidDeposits } from "./settle-attempt";
import { settleSubmitted } from "./settle-submitted";
import { isNonceOurs } from "./step-sends";

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F" as Address;
const SAFE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const SMART = "0x4444444444444444444444444444444444444444" as Address;
const TARGET = "0x5555555555555555555555555555555555555555" as Address;
const CO_SIGNER = "0x2222222222222222222222222222222222222222" as Address;
const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const GWEI = 1_000_000_000n;

class TransactionReceiptNotFoundError extends Error {
  override name = "TransactionReceiptNotFoundError";
}

/** The chain as the app reads it. `mine` makes a hash confirmed or reverted. */
let chain: {
  receipts: Map<string, { status: string; to: Address; logs: unknown[]; transactionHash: Hex }>;
  latestNonce: number;
  /** The last nonce was used by something of the person's own, and the node can show that. */
  isOwnUse?: boolean;
  receiptError?: Error;
  nonceError?: Error;
  tokenBalance: bigint;
  /** Safe nonce per block; the last entry is the current block. */
  safeNonces: number[];
  safeLogs: unknown[];
  logsError?: Error;
};
const mine = (hash: Hex, status = "success", to: Address = TARGET, logs: unknown[] = []) =>
  chain.receipts.set(hash, { status, to, logs, transactionHash: hash });

const publicClient = {
  readContract: vi.fn(async ({ functionName, blockNumber }: { functionName: string; blockNumber?: bigint }) =>
    functionName === "nonce" ? BigInt(chain.safeNonces[Number(blockNumber)]) : chain.tokenBalance,
  ),
  getTransactionReceipt: vi.fn(async ({ hash }: { hash: Hex }) => {
    if (chain.receiptError) throw chain.receiptError;
    const receipt = chain.receipts.get(hash);
    if (!receipt) throw new TransactionReceiptNotFoundError(hash);
    return receipt;
  }),
  getTransactionCount: vi.fn(async (_args: { address: Address; blockTag: string }) => {
    if (chain.nonceError) throw chain.nonceError;
    return chain.latestNonce;
  }),
  getBlock: vi.fn(async () => {
    if (!chain.isOwnUse) throw new Error("no such block");
    return { transactions: [{ hash: h(99), from: WALLET, to: CO_SIGNER, input: "0x", nonce: chain.latestNonce - 1 }] };
  }),
  getTransaction: vi.fn(async (): Promise<{ from?: Address; to?: Address; input?: Hex; value?: bigint }> => ({})),
  getBalance: vi.fn(async () => 2n ** 128n),
  getBlockNumber: vi.fn(async () => BigInt(chain.safeNonces.length - 1)),
  getLogs: vi.fn(async () => {
    if (chain.logsError) throw chain.logsError;
    return chain.safeLogs;
  }),
};

const sendTransaction = vi.fn();
const walletSendCalls = vi.fn();
const getCallsStatus = vi.fn();
const waitForCallsStatus = vi.fn();
const wallet = {
  account: { address: WALLET } as Account,
  chain: { id: 1 } as Chain,
  switchChain: vi.fn(),
  addChain: vi.fn(),
  sendTransaction,
  sendCalls: walletSendCalls,
  getCallsStatus,
  waitForCallsStatus,
} as unknown as WalletClient<HttpTransport, Chain, Account>;

const rejection = () => Object.assign(new Error("User rejected the request."), { code: 4001 });
const APPROVE = { to: USDC, data: "0x095ea7b3" as Hex };
const MAIN = { to: TARGET, data: "0x12345678" as Hex };

const swap = (overrides: Partial<TransactionStep> = {}): TransactionStep => ({
  id: "swap-1",
  type: "swap",
  status: "pending",
  chainId: 1,
  inputTokens: [makeToken(DAI, 1000n, 1)],
  outputToken: makeToken(USDC, 900n, 1),
  ...overrides,
});
const bridge = (overrides: Partial<TransactionStep> = {}): TransactionStep => ({
  id: "bridge-1",
  type: "bridge",
  status: "pending",
  chainId: 1,
  inputTokens: [makeToken(USDC, 900n, 1)],
  outputToken: makeToken(USDC, 890n, 8453),
  ...overrides,
});
const topUp = (destinations: number[], overrides: Partial<TransactionStep> = {}): TransactionStep => ({
  id: "topup-1",
  type: "gas-topup",
  status: "pending",
  chainId: 1,
  inputTokens: [makeToken(zeroAddress, 10n, 1)],
  outputToken: makeToken(zeroAddress, 10n, 1),
  gasTopUpDestinations: destinations.map((chainId) => ({ chainId, address: WALLET, amountWei: "5" })),
  ...overrides,
});
const paidRecord = (hash: Hex) => ({
  provider: "gaszip" as const,
  fromChainId: 1,
  toChainId: 10,
  toAddress: WALLET,
  txHash: hash,
  baselineWei: "0",
  minDeliveredWei: "5",
  depositWei: "5",
});
const topUpWait = (): TransactionStep => ({
  id: "wait-1",
  type: "gas-topup-wait",
  status: "pending",
  chainId: 1,
  inputTokens: [makeToken(zeroAddress, 10n, 1, { provenance: "topup-1" })],
  outputToken: makeToken(zeroAddress, 10n, 1),
});

const attempt = (nonce: number | undefined, ...sent: [Hex, boolean][]): SendAttempt => ({
  ...(nonce === undefined ? {} : { nonce }),
  startedAt: 1,
  sent: sent.map(([hash, isFinalCall]) => ({ hash, isFinalCall, maxFeePerGas: GWEI, maxPriorityFeePerGas: 1n })),
});

const makeRun = (plan: TransactionStep[], overrides: Partial<ConsolidationState> = {}): ConsolidationState => ({
  id: "run-1",
  plan,
  currentStepIndex: 0,
  status: "executing",
  results: {},
  sourceTokens: [],
  destinationToken: makeToken(USDC, 0n, 1),
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

/** One in the list of what was sent, asked at nonce 5. */
const listSend = (send: Partial<OpenSend> = {}): OpenSend => {
  const one: OpenSend = {
    id: "listed",
    runId: "run-1",
    stepIds: ["swap-1"],
    chainId: 1,
    wallet: WALLET,
    holder: WALLET,
    tokens: [DAI],
    askedAt: 1,
    hashes: [h(1)],
    nonce: 5,
    ...send,
  };
  const list = JSON.parse(localStorage.getItem("octocash:sends") ?? "{}");
  localStorage.setItem("octocash:sends", JSON.stringify({ ...list, sends: [...(list.sends ?? []), one] }));
  return one;
};
const forgetNonces = () => localStorage.removeItem("octocash:sends");

/** What comes back from localStorage. */
const stored = (state: ConsolidationState): ConsolidationState => parse(stringify(state));

/** Runs the plan; `saved` has everything the page would have written, in order. */
async function run(state: ConsolidationState, goOnAnyway?: GoOnAnyway) {
  const saved: ConsolidationState[] = [];
  const interim: ConsolidationState[] = [];
  const onInterimState = (s: ConsolidationState) => {
    interim.push(s);
    saved.push(stored(s));
  };
  let final = state;
  for await (const s of executeConsolidationPlan(stored(state), wallet, { onInterimState, goOnAnyway })) {
    saved.push(stored(s));
    final = s;
  }
  return { final: stored(final), saved, interim };
}

/** Runs until `ready`, then closes the tab: returns what was saved by then. The run itself hangs. */
async function closeTabAfter(
  state: ConsolidationState,
  ready: () => boolean,
  goOnAnyway?: GoOnAnyway,
): Promise<ConsolidationState> {
  let last = state;
  const keep = (s: ConsolidationState) => {
    last = stored(s);
  };
  void (async () => {
    for await (const s of executeConsolidationPlan(stored(state), wallet, { onInterimState: keep, goOnAnyway }))
      keep(s);
  })();
  await vi.waitFor(() => expect(ready()).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return last;
}

/** The Retry button, as useConsolidationExecution.retryStep does it. */
function retry(state: ConsolidationState): ConsolidationState {
  const failed = state.plan.filter((s) => s.status === "failed").map((s) => s.id);
  return {
    ...state,
    plan: state.plan.map((s) => (failed.includes(s.id) ? { ...s, status: "pending" as const, error: undefined } : s)),
    results: Object.fromEntries(Object.entries(state.results).filter(([id]) => !failed.includes(id))),
    status: "ready",
    currentStepIndex: state.plan.findIndex((s) => failed.includes(s.id)),
  };
}

/** The button Send again anyway. */
const sendAgain = (state: ConsolidationState) => run(retry(state), answerOf(state));

const expectUncertain = (state: ConsolidationState, stepId: string) => {
  expect(state.status).toBe("paused");
  expect(state.results[stepId]).toMatchObject({ status: "failed", error: { code: "SEND_UNCERTAIN" } });
};
const never = () => new Promise<never>(() => {});
const sentNonces = () => sendTransaction.mock.calls.map(([tx]) => tx.nonce);
const sentTo = () => sendTransaction.mock.calls.map(([tx]) => tx.to);

/** A node shows what was sent at this nonce. Records of earlier versions don't say which wallet app it was. */
const showAt = (nonce: number) => publicClient.getTransaction.mockImplementation(async () => ({ nonce }) as never);

beforeEach(() => {
  localStorage.clear();
  forgetUnsavedSends();
  vi.clearAllMocks();
  for (const mock of [sendTransaction, walletSendCalls, getCallsStatus, waitForCallsStatus]) mock.mockReset();
  chain = { receipts: new Map(), latestNonce: 5, tokenBalance: 2n ** 128n, safeNonces: [0], safeLogs: [] };
  vi.mocked(getPublicClient).mockReturnValue(publicClient as never);
  publicClient.getTransaction.mockImplementation(async () => ({}));
  vi.mocked(getNativeBalance).mockReset().mockResolvedValue(777n);
  vi.mocked(estimateGas).mockResolvedValue(100_000n);
  vi.mocked(getTransactionCount).mockImplementation(async () => chain.latestNonce);
  vi.mocked(waitForTransactionReceipt)
    .mockReset()
    .mockImplementation(async (_client, { hash }) => {
      mine(hash);
      chain.latestNonce += 1;
      return chain.receipts.get(hash) as never;
    });
  vi.mocked(getSwapQuote).mockImplementation(async (_in, out) => ({ ...out, amount: 900n }));
  vi.mocked(buildDeloraCalls).mockResolvedValue({ calls: [MAIN], minOutputAmount: 1n });
  vi.mocked(executeDeloraSwap)
    .mockReset()
    .mockImplementation(async (tokens, out, sendCalls, hints) => {
      const [transactionHash] = await sendCalls(
        "swap",
        tokens[0].chainId,
        tokens[0].walletAddress,
        [MAIN],
        "atomic-steps",
        hints,
      );
      return { amount: out.amount, transactionHash };
    });
  vi.mocked(executeCCTPBurn)
    .mockReset()
    .mockImplementation(async (token, _out, sendCalls, _type, hints) => {
      const calls = [APPROVE, MAIN];
      const [hash] = await sendCalls("burn", token.chainId, token.walletAddress, calls, "atomic-steps", hints);
      return [hash, token.chainId];
    });
  vi.mocked(getGasRefuelQuote).mockImplementation(async (fromChainId, toChainId) => ({
    provider: "delora",
    fromChainId,
    toChainId,
    depositWei: 5n,
    expectedWei: 5n,
    minDeliveredWei: 4n,
    tx: { to: TARGET, data: "0xabcdef", value: 5n },
  }));
  vi.mocked(waitForRefuelDelivery).mockResolvedValue(undefined);
  vi.mocked(getSafeTx).mockReset().mockResolvedValue(null);
  vi.mocked(proposeSafeTx).mockReset().mockResolvedValue(undefined);
  vi.mocked(signSafeTx).mockResolvedValue("0x5170");
});

describe("what is saved while a step sends", () => {
  test("the interim state has nonce, then hash, before the step ends", async () => {
    sendTransaction.mockResolvedValue(h(1));

    const { interim, final } = await run(makeRun([swap()], { status: "ready" }));

    expect(interim).toHaveLength(3);
    expect(interim[0].plan[0]).toMatchObject({ status: "executing", attempt: { nonce: 5, sent: [] } });
    expect(interim[1].plan[0]).toMatchObject({
      status: "executing",
      attempt: { nonce: 5, sent: [{ hash: h(1), isFinalCall: true }] },
    });
    // Success clears it. That is stored before the step is taken off the list of what is open.
    expect(interim[2].plan[0].status).toBe("success");
    expect(final.status).toBe("completed");
    expect(final.plan[0].attempt).toBeUndefined();
  });

  test("a failed step keeps its attempt in every state saved afterwards", async () => {
    sendTransaction.mockResolvedValue(h(1));
    vi.mocked(waitForTransactionReceipt).mockRejectedValue(new Error("Timed out while waiting"));

    const { final } = await run(makeRun([swap()], { status: "ready" }));

    expect(final.status).toBe("paused");
    expect(final.plan[0].attempt).toMatchObject({ nonce: 5, sent: [{ hash: h(1), isFinalCall: true }] });
  });

  test("an unknown nonce starts a new attempt for each call", async () => {
    vi.mocked(getTransactionCount).mockRejectedValue(new Error("down"));
    sendTransaction.mockResolvedValueOnce(h(1)).mockReturnValueOnce(never());

    const closed = await closeTabAfter(makeRun([bridge()]), () => sendTransaction.mock.calls.length === 2);

    expect(closed.plan[0].attempt).toEqual({ startedAt: expect.any(Number), sent: [], isListed: true });
  });
});

describe("resolveAttempt", () => {
  const multiClaim: Partial<TransactionStep> = {
    type: "gnosis-claim",
    inputTokens: [makeToken(USDC, 1n, 1), makeToken(USDC, 2n, 1)],
  };
  interface Row {
    step: TransactionStep;
    mined?: [Hex, string][];
    latest?: number;
    receiptError?: boolean;
    nonceError?: boolean;
    outcome: AttemptOutcome;
  }
  const hints = { nonce: 7, maxFeePerGas: GWEI, maxPriorityFeePerGas: 1n };

  test.each<[string, Row]>([
    [
      "gas-topup with several destinations, one hash confirmed",
      {
        step: topUp([10, 137], { attempt: attempt(7, [h(1), true]) }),
        mined: [[h(1), "success"]],
        outcome: { kind: "uncertain" },
      },
    ],
    [
      "gnosis-claim with several inputs, one hash confirmed",
      {
        step: swap({ ...multiClaim, attempt: attempt(7, [h(1), true]) }),
        mined: [[h(1), "success"]],
        outcome: { kind: "uncertain" },
      },
    ],
    [
      "a final call confirmed",
      {
        step: swap({ attempt: attempt(7, [h(1), true], [h(2), true]) }),
        mined: [[h(1), "success"]],
        outcome: { kind: "done", hash: h(1) },
      },
    ],
    [
      "a final call failed on chain",
      { step: swap({ attempt: attempt(7, [h(1), true]) }), mined: [[h(1), "reverted"]], outcome: { kind: "rerun" } },
    ],
    ...(["swap", "bridge", "shield", "route"] as const).flatMap((type): [string, Row][] =>
      ["success", "reverted"].map((status) => [
        `only an approval sent for a ${type}, ${status}`,
        {
          step: swap({ type, attempt: attempt(7, [h(1), false]) }),
          mined: [[h(1), status]],
          outcome: { kind: "rerun" },
        },
      ]),
    ),
    [
      "a non-final call of gnosis-bridge confirmed",
      {
        step: swap({ type: "gnosis-bridge", attempt: attempt(7, [h(1), false]) }),
        mined: [[h(1), "success"]],
        outcome: { kind: "uncertain" },
      },
    ],
    [
      "hash not found, nonce used",
      { step: swap({ attempt: attempt(7, [h(1), true]) }), latest: 8, outcome: { kind: "uncertain" } },
    ],
    [
      "hash not found, nonce unused",
      { step: swap({ attempt: attempt(7, [h(1), true]) }), latest: 7, outcome: { kind: "replace", retryHints: hints } },
    ],
    ["nothing sent", { step: swap({ attempt: attempt(7) }), latest: 7, outcome: { kind: "uncertain" } }],
    [
      "RPC error on the receipt",
      {
        step: swap({ attempt: attempt(7, [h(1), true]) }),
        latest: 7,
        receiptError: true,
        outcome: { kind: "uncertain" },
      },
    ],
    [
      "RPC error on the nonce",
      { step: swap({ attempt: attempt(7, [h(1), true]) }), nonceError: true, outcome: { kind: "uncertain" } },
    ],
    [
      "hash not found, nonce missing",
      { step: swap({ attempt: attempt(undefined, [h(1), true]) }), outcome: { kind: "uncertain" } },
    ],
    // Not in the table: what the saved hashes alone can't show.
    [
      "the last of several paying calls failed after an earlier one confirmed",
      {
        step: topUp([10, 137], { attempt: { ...attempt(7, [h(2), true]), earlier: attempt(6, [h(1), false]).sent } }),
        mined: [[h(2), "reverted"]],
        outcome: { kind: "uncertain" },
      },
    ],
    [
      "the last of several paying calls is pending after an earlier one confirmed",
      {
        step: swap({
          type: "gnosis-bridge",
          attempt: { ...attempt(7, [h(2), true]), earlier: attempt(6, [h(1), false]).sent },
        }),
        latest: 7,
        outcome: { kind: "uncertain" },
      },
    ],
    [
      "the wallet was asked again at this nonce and never answered",
      {
        step: swap({ attempt: { ...attempt(7, [h(1), true]), open: true } }),
        latest: 7,
        outcome: { kind: "uncertain" },
      },
    ],
    [
      "a non-final call of a swap of two tokens confirmed",
      {
        step: swap({
          inputTokens: [makeToken(DAI, 1n, 1), makeToken(USDC, 1n, 1)],
          attempt: attempt(7, [h(1), false]),
        }),
        mined: [[h(1), "success"]],
        outcome: { kind: "uncertain" },
      },
    ],
  ])("resolveAttempt: %s", async (_name, row) => {
    for (const [hash, status] of row.mined ?? []) mine(hash, status);
    if (row.latest !== undefined) chain.latestNonce = row.latest;
    if (row.receiptError) chain.receiptError = new Error("connection refused");
    if (row.nonceError) chain.nonceError = new Error("connection refused");

    const outcome = await resolveAttempt(row.step, WALLET);

    expect(outcome).toMatchObject(row.outcome);
    for (const [args] of publicClient.getTransactionCount.mock.calls) {
      expect(args).toEqual({ address: WALLET, blockTag: "latest" });
    }
  });
});

describe("resume after the tab closed", () => {
  test("resume of an executing swap whose hash confirmed doesn't send", async () => {
    mine(h(1));
    const { final } = await run(makeRun([swap({ status: "executing", attempt: attempt(5, [h(1), true]) })]));

    expect(executeDeloraSwap).not.toHaveBeenCalled();
    expect(final.status).toBe("completed");
    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(final.plan[0]).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(final.plan[0].attempt).toBeUndefined();
  });

  test("a confirmed swap is settled before its input balance is checked or quoted again", async () => {
    mine(h(1));
    chain.tokenBalance = 0n;
    const { final } = await run(makeRun([swap({ status: "executing", attempt: attempt(5, [h(1), true]) })]));

    expect(final.status).toBe("completed");
    expect(getSwapQuote).not.toHaveBeenCalled();
  });

  test("a confirmed burn counts even when it went through another contract", async () => {
    mine(h(1), "success", "0x9999999999999999999999999999999999999999");
    expect(tokenMessenger[1]).not.toBe("0x9999999999999999999999999999999999999999");
    const { final } = await run(makeRun([bridge({ status: "executing", attempt: attempt(5, [h(1), true]) })]));

    expect(executeCCTPBurn).not.toHaveBeenCalled();
    expect(final.results["bridge-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
  });

  test("resume after only the approve confirmed runs the bridge", async () => {
    mine(h(1));
    chain.latestNonce = 6;
    sendTransaction.mockResolvedValueOnce(h(2)).mockResolvedValueOnce(h(3));
    const { final } = await run(makeRun([bridge({ status: "executing", attempt: attempt(5, [h(1), false]) })]));

    expect(executeCCTPBurn).toHaveBeenCalledTimes(1);
    expect(final.results["bridge-1"]).toMatchObject({ status: "success", transactionHash: h(3) });
  });

  test("a tab closed while the wallet is asked for the burn pauses", async () => {
    sendTransaction.mockResolvedValueOnce(h(1)).mockReturnValueOnce(never());
    const closed = await closeTabAfter(makeRun([bridge()]), () => sendTransaction.mock.calls.length === 2);
    expect(closed.plan[0]).toMatchObject({ status: "executing", attempt: { nonce: 6, sent: [] } });

    const { final } = await run(closed);

    expectUncertain(final, "bridge-1");
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  test("a gas top-up whose first of two deposits confirmed pauses instead of repeating it", async () => {
    mine(h(1));
    const { final } = await run(
      makeRun([topUp([10, 137], { status: "executing", attempt: attempt(5, [h(1), false]) }), topUpWait()]),
    );

    expectUncertain(final, "topup-1");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("a gas top-up closed while the second deposit is asked for pauses and keeps the first record", async () => {
    sendTransaction.mockResolvedValueOnce(h(1)).mockReturnValueOnce(never());
    const closed = await closeTabAfter(makeRun([topUp([10, 137])]), () => sendTransaction.mock.calls.length === 2);
    expect(closed.metadata?.gasRefuels).toMatchObject([{ txHash: h(1), toChainId: 10, baselineWei: "777" }]);
    expect(closed.plan[0].attempt).toMatchObject({ nonce: 6, sent: [], earlier: [{ hash: h(1) }] });

    const { final } = await run(closed);

    expectUncertain(final, "topup-1");
    expect(final.metadata?.gasRefuels).toHaveLength(1);
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  test("resume with no hash pauses with SEND_UNCERTAIN and sends nothing", async () => {
    const { final } = await run(makeRun([swap({ status: "executing", attempt: attempt(5) })]));

    expectUncertain(final, "swap-1");
    expect(executeDeloraSwap).not.toHaveBeenCalled();
    expect(sendTransaction).not.toHaveBeenCalled();
    // Still there for the next try.
    expect(final.plan[0].attempt).toMatchObject({ nonce: 5, sent: [] });
  });

  test("a claim that the first version saved without inputs pauses the same way", async () => {
    const token = makeToken(USDC, 5n, 1);
    const claim: TransactionStep = {
      id: "claim-1",
      type: "claim",
      status: "executing",
      chainId: 1,
      inputTokens: [] as never,
      outputToken: token,
      attempt: attempt(5),
    };
    const { final } = await run(makeRun([claim]));

    expectUncertain(final, "claim-1");
    expect(final.plan[0].attempt).toMatchObject({ nonce: 5, reported: true });
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("a pending transaction is replaced at the same nonce, once the person chose that", async () => {
    showAt(5);
    sendTransaction.mockResolvedValue(h(2));
    const first = await run(makeRun([swap({ status: "executing", attempt: attempt(5, [h(1), true]) })]));
    expectUncertain(first.final, "swap-1");
    expect(sendTransaction).not.toHaveBeenCalled();
    const { final } = await sendAgain(first.final);

    expect(final.status).toBe("completed");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(sendTransaction.mock.calls[0][0]).toMatchObject({ nonce: 5, maxFeePerGas: 2n * GWEI });
  });

  test("a smart-wallet step left executing without a bundle id pauses", async () => {
    const { final } = await run(makeSmartRun({ status: "executing" }));

    expectUncertain(final, "swap-1");
    expect(walletSendCalls).not.toHaveBeenCalled();
  });

  test.each(["attestation", "gnosis-wait", "gas-topup-wait"] as const)(
    "resuming during %s waits again and never asks",
    async (type) => {
      const before = bridge({ id: "before", status: "success" });
      const done: StepResult = { stepId: "before", status: "success", chainId: 1, transactionHash: h(1) };
      vi.mocked(retrieveAttestations).mockResolvedValue([]);
      vi.mocked(waitForOmnibridgeDelivery).mockResolvedValue(undefined);
      const delivery = { txHash: h(1), toAddress: WALLET, baselineUnits: "0", minDeliveredUnits: "1" };
      const refuel = {
        provider: "delora" as const,
        txHash: h(1),
        fromChainId: 1,
        toChainId: 10,
        toAddress: WALLET,
        baselineWei: "0",
        minDeliveredWei: "1",
      };
      const { final } = await run(
        makeRun(
          [
            before,
            {
              id: "wait",
              type,
              status: "executing",
              chainId: 100,
              inputTokens: [makeToken(USDC, 1n, 100, { provenance: "before" })],
              outputToken: makeToken(USDC, 1n, 100),
            },
          ],
          {
            currentStepIndex: 1,
            results: { before: done },
            metadata: { gasRefuels: [refuel], omnibridge: { deliveries: [delivery] } },
          },
        ),
      );

      expect(final.status).toBe("completed");
      const waits = {
        attestation: retrieveAttestations,
        "gnosis-wait": waitForOmnibridgeDelivery,
        "gas-topup-wait": waitForRefuelDelivery,
      };
      expect(waits[type]).toHaveBeenCalledTimes(1);
      expect(sendTransaction).not.toHaveBeenCalled();
    },
  );

  test("a confirmed gas top-up keeps its gasRefuels, so the wait step really waits", async () => {
    sendTransaction.mockResolvedValue(h(1));
    vi.mocked(waitForTransactionReceipt).mockReturnValue(never());
    const closed = await closeTabAfter(
      makeRun([topUp([10]), topUpWait()]),
      () => vi.mocked(waitForTransactionReceipt).mock.calls.length === 1,
    );
    mine(h(1));

    const { final } = await run(closed);

    expect(final.status).toBe("completed");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(waitForRefuelDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ txHash: h(1), toChainId: 10, baselineWei: "777", minDeliveredWei: "4" }),
      undefined,
      undefined,
      expect.any(Function),
    );
  });

  test("a record from today's version, executing and without attempt, pauses", async () => {
    const { final } = await run(makeRun([swap({ status: "executing" })]));

    expectUncertain(final, "swap-1");
    expect(sendTransaction).not.toHaveBeenCalled();

    // Retry is the user's answer, so it sends.
    sendTransaction.mockResolvedValue(h(1));
    const retried = await run(retry(final));
    expect(retried.final.status).toBe("completed");
  });

  test("a record from today's version that was retrying a confirmed transaction is settled", async () => {
    mine(h(1));
    const { final } = await run(makeRun([swap({ status: "executing", transactionHash: h(1) })]));

    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(sendTransaction).not.toHaveBeenCalled();
  });
});

test("a record from today's version isn't replaced when its wallet chooses its own nonces", async () => {
  const old = swap({ transactionHash: h(1), retryHints: { nonce: 5, maxFeePerGas: GWEI } });
  noteOwnNonces(WALLET);
  const { final } = await run(makeRun([old], { status: "ready" }));
  expectUncertain(final, "swap-1");
  expect(sendTransaction).not.toHaveBeenCalled();
});

test("a failed one from today's version can come back as a success until its block counts for good", async () => {
  mine(h(1), "reverted");
  Object.assign(chain.receipts.get(h(1)) as object, { blockNumber: 7n });
  vi.mocked(assertBlockFinal).mockImplementationOnce(async () => {
    mine(h(1));
    throw new NotFinalError(1);
  });
  vi.useFakeTimers();
  const running = run(makeRun([swap({ transactionHash: h(1) })], { status: "ready" }));
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  const { final } = await running;
  expect(assertBlockFinal).toHaveBeenCalledWith(1, 7n);
  expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
  expect(sendTransaction).not.toHaveBeenCalled();
});

test("a failed one says nothing about another at its nonce when the wallet chooses its own", () => {
  const failed = { ...attempt(5, [h(1), true]), reverted: [h(1)] };
  expect(isNonceOurs(failed, WALLET)).toBe(true);
  noteOwnNonces(WALLET);
  expect(isNonceOurs(failed, WALLET)).toBe(false);
});

test("what took its nonce and worked isn't noted as what it sent itself", async () => {
  chain.latestNonce = 6;
  chain.isOwnUse = true;
  mine(h(99));
  const send = listSend({ isNonceSeen: true, content: h(7) });
  expect(await settleSend(send)).toEqual({ kind: "over", hash: undefined });
});

test("an approval of an earlier version stays one, also when a node doesn't show it at first", async () => {
  const approval = { nonce: 5, to: APPROVE.to, value: 0n, input: APPROVE.data } as never;
  publicClient.getTransaction.mockRejectedValueOnce(new Error("not found")).mockImplementation(async () => approval);
  mine(h(1));
  await settleSend(listSend());
  expect(await settleSend(allSends()[0])).toEqual({ kind: "over" });
});

test("a cancellation keeps its own nonce when none was saved before", () => {
  const step = swap({ status: "executing", attempt: attempt(undefined, [h(1), true]) });
  const state = makeRun([step]);
  const hooks = buildAttemptHooks(step, state, () => true);
  hooks.onReplaced?.({ hash: h(1), mined: null, nonce: 8 });
  expect(state.plan[0].attempt?.sent).toMatchObject([{ hash: h(1), cancelled: true, nonce: 8 }]);
});

test("a deposit that lost its nonce to a confirmed one can come back until that one counts for good", async () => {
  const sent = { isFinalCall: false, item: 0 };
  const attempt = {
    nonce: 5,
    startedAt: 1,
    sent: [
      { ...sent, hash: h(1) },
      { ...sent, hash: h(2) },
    ],
  };
  mine(h(2));
  vi.mocked(assertNonceFinal).mockRejectedValueOnce(new NotFinalError(1));
  const step = topUp([10, 8453], { attempt });
  const state = makeRun([step]);
  await expect(paidDeposits(step, state, undefined)).rejects.toThrow(NotFinalError);
  expect(assertNonceFinal).toHaveBeenCalledWith(1, WALLET, 5);
  expect([...(await paidDeposits(step, state, undefined)).keys()]).toEqual([0]);
});

describe("a nonce that a Retry relies on has to count for good", () => {
  const sent = { isFinalCall: false, item: 0 };
  const deposits = (attempt: Partial<SendAttempt>) => {
    const step = topUp([10, 8453], { attempt: { nonce: 5, startedAt: 1, sent: [], ...attempt } });
    return () => paidDeposits(step, makeRun([step]), undefined);
  };
  const confirmed = { ...sent, hash: h(1), nonce: 4 };

  test("of a cancelled deposit, next to a confirmed one", async () => {
    mine(h(1));
    const read = deposits({ earlier: [confirmed], sent: [{ ...sent, item: 1, hash: h(2), cancelled: true }] });
    vi.mocked(assertNonceFinal).mockRejectedValueOnce(new NotFinalError(1));
    await expect(read()).rejects.toThrow(NotFinalError);
    expect(assertNonceFinal).toHaveBeenCalledWith(1, WALLET, 5);
    expect([...(await read()).keys()]).toEqual([0]);
  });

  test("of a cancelled deposit, when nobody knows its nonce", async () => {
    mine(h(1));
    const cancelled = { ...sent, item: 1, hash: h(2), cancelled: true };
    await expect(deposits({ nonce: undefined, earlier: [confirmed], sent: [cancelled] })()).rejects.toThrow(
      SendUncertainError,
    );
    noteOwnNonces(WALLET);
    await expect(deposits({ earlier: [confirmed], sent: [cancelled] })()).rejects.toThrow(SendUncertainError);
    // The network showed which one the cancellation had.
    expect([...(await deposits({ earlier: [confirmed], sent: [{ ...cancelled, nonce: 5 }] })()).keys()]).toEqual([0]);
  });

  test("of a transaction that failed, and took the nonce of a deposit", async () => {
    mine(h(2), "reverted");
    Object.assign(chain.receipts.get(h(2)) as object, { blockNumber: 7n });
    // Not a deposit itself, so only its nonce matters.
    const read = deposits({
      sent: [
        { ...sent, hash: h(1) },
        { ...sent, item: undefined, hash: h(2) },
      ],
    });
    vi.mocked(assertNonceFinal).mockRejectedValueOnce(new NotFinalError(1));
    await expect(read()).rejects.toThrow(NotFinalError);
    expect([...(await read()).keys()]).toEqual([]);
  });

  test("of a deposit that failed: its block", async () => {
    mine(h(1), "reverted");
    Object.assign(chain.receipts.get(h(1)) as object, { blockNumber: 7n });
    const read = deposits({ sent: [{ ...sent, hash: h(1) }] });
    vi.mocked(assertBlockFinal).mockRejectedValueOnce(new NotFinalError(1));
    await expect(read()).rejects.toThrow(NotFinalError);
    expect(assertBlockFinal).toHaveBeenCalledWith(1, 7n);
    expect((await read()).size).toBe(0);
  });

  test("of a swap that failed: its block", async () => {
    mine(h(1), "reverted");
    Object.assign(chain.receipts.get(h(1)) as object, { blockNumber: 7n });
    const step = swap({ status: "executing", attempt: attempt(5, [h(1), true]) });
    vi.mocked(assertBlockFinal).mockRejectedValueOnce(new NotFinalError(1));
    await expect(resolveAttempt(step, WALLET)).rejects.toThrow(NotFinalError);
    expect(assertBlockFinal).toHaveBeenCalledWith(1, 7n);
    expect((await resolveAttempt(step, WALLET)).kind).toBe("rerun");
  });

  test("of a cancelled swap: the nonce of the cancellation", async () => {
    const step = swap({ status: "executing", attempt: attempt(5, [h(1), true]) });
    Object.assign(step.attempt?.sent[0] as object, { cancelled: true });
    vi.mocked(assertNonceFinal).mockRejectedValueOnce(new NotFinalError(1));
    await expect(resolveAttempt(step, WALLET)).rejects.toThrow(NotFinalError);
    expect(assertNonceFinal).toHaveBeenCalledWith(1, WALLET, 5);
    expect((await resolveAttempt(step, WALLET)).kind).toBe("rerun");
  });

  test("of a bundle that failed: its block", async () => {
    mine(h(1), "reverted");
    Object.assign(chain.receipts.get(h(1)) as object, { blockNumber: 7n });
    const bundle = { id: "b", chainId: 1, stepIds: ["swap-1"], status: "failed", proven: true, transactionHash: h(1) };
    const step = swap({ status: "executing", inputTokens: [makeToken(DAI, 1000n, 1, { walletAddress: SMART })] });
    const state = makeRun([step], { metadata: { smart: { bundles: { "swap-1": bundle as never } } } });
    vi.mocked(assertBlockFinal).mockRejectedValueOnce(new NotFinalError(1));
    await expect(settleSubmitted(step, state, wallet)).rejects.toThrow(NotFinalError);
    expect(assertBlockFinal).toHaveBeenCalledWith(1, 7n);
    expect((await settleSubmitted(step, state, wallet)).kind).toBe("none");
  });

  test("and a cancelled swap whose nonce nobody knows isn't sent again by itself", async () => {
    const step = swap({ status: "executing", attempt: attempt(undefined, [h(1), true]) });
    Object.assign(step.attempt?.sent[0] as object, { cancelled: true });
    expect((await resolveAttempt(step, WALLET)).kind).toBe("uncertain");
  });
});

describe("Retry", () => {
  test("rejecting in the wallet, then Retry: asks again, no SEND_UNCERTAIN", async () => {
    sendTransaction.mockRejectedValueOnce(rejection()).mockResolvedValueOnce(h(1));
    const first = await run(makeRun([swap()], { status: "ready" }));
    expect(first.final.results["swap-1"].error?.code).toBe("USER_REJECTED");
    expect(first.final.plan[0].attempt).toBeUndefined();

    const second = await run(retry(first.final));

    expect(second.final.status).toBe("completed");
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  test("approve confirmed, burn rejected, Retry: runs the bridge", async () => {
    sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection());
    const first = await run(makeRun([bridge()], { status: "ready" }));
    expect(first.final.plan[0].attempt).toMatchObject({ nonce: 5, sent: [{ hash: h(1), isFinalCall: false }] });

    sendTransaction.mockResolvedValueOnce(h(2)).mockResolvedValueOnce(h(3));
    const second = await run(retry(first.final));

    expect(second.final.results["bridge-1"]).toMatchObject({ status: "success", transactionHash: h(3) });
  });

  test("first of two deposits confirmed, second rejected, Retry: pauses instead of repeating the first", async () => {
    sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection());
    const first = await run(makeRun([topUp([10, 137])], { status: "ready" }));
    expect(first.final.results["topup-1"].error?.code).toBe("USER_REJECTED");

    const second = await run(retry(first.final));

    expectUncertain(second.final, "topup-1");
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  test("first of two deposits confirmed, second reverted, Retry: pauses too", async () => {
    sendTransaction.mockResolvedValueOnce(h(1)).mockResolvedValueOnce(h(2));
    vi.mocked(waitForTransactionReceipt)
      .mockImplementationOnce(async (_client, { hash }) => {
        mine(hash);
        chain.latestNonce = 6;
        return { status: "success" } as never;
      })
      .mockImplementationOnce(async (_client, { hash }) => {
        mine(hash, "reverted");
        chain.latestNonce = 7;
        return { status: "reverted" } as never;
      });
    const first = await run(makeRun([topUp([10, 137])], { status: "ready" }));

    const second = await run(retry(first.final));

    expectUncertain(second.final, "topup-1");
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  test("an unknown wallet error, then Retry: pauses, because the request may have gone out", async () => {
    sendTransaction.mockRejectedValueOnce(new Error("The request took too long to respond."));
    const first = await run(makeRun([swap()], { status: "ready" }));

    const second = await run(retry(first.final));

    expectUncertain(second.final, "swap-1");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("retry after SEND_UNCERTAIN sends with the same nonce", async () => {
    const paused = await run(makeRun([swap({ status: "executing", attempt: attempt(5) })]));
    sendTransaction.mockResolvedValue(h(1));

    const { final } = await sendAgain(paused.final);

    expect(final.status).toBe("completed");
    expect(sentNonces()).toEqual([5]);
  });

  test("retry after SEND_UNCERTAIN uses a fresh nonce when the old one is gone", async () => {
    const paused = await run(makeRun([swap({ status: "executing", attempt: attempt(5) })]));
    chain.latestNonce = 8;
    sendTransaction.mockResolvedValue(h(1));

    await sendAgain(paused.final);

    expect(sentNonces()).toEqual([8]);
  });

  test("retry after SEND_UNCERTAIN looks again first: a hash that confirmed meanwhile isn't sent", async () => {
    chain.receiptError = new Error("down");
    const paused = await run(makeRun([swap({ status: "executing", attempt: attempt(5, [h(1), true]) })]));
    expectUncertain(paused.final, "swap-1");

    chain.receiptError = undefined;
    mine(h(1));
    chain.latestNonce = 6;
    const { final } = await run(retry(paused.final));

    expect(final.status).toBe("completed");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("retry after SEND_UNCERTAIN keeps pausing while the chain can't be read", async () => {
    chain.receiptError = new Error("down");
    chain.latestNonce = 6;
    const paused = await run(makeRun([swap({ status: "executing", attempt: attempt(5, [h(1), true]) })]));

    const { final } = await run(retry(paused.final));

    expectUncertain(final, "swap-1");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("a tab closed during that retry asks again instead of trusting the old answer", async () => {
    const paused = await run(makeRun([swap({ status: "executing", attempt: attempt(5) })]));
    sendTransaction.mockReturnValue(never());
    const closed = await closeTabAfter(
      retry(paused.final),
      () => sendTransaction.mock.calls.length === 1,
      answerOf(paused.final),
    );

    const { final } = await run(closed);

    expectUncertain(final, "swap-1");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("a same-nonce retry keeps the earlier hashes", async () => {
    showAt(5);
    sendTransaction.mockResolvedValue(h(2));
    vi.mocked(waitForTransactionReceipt).mockRejectedValue(new Error("Timed out"));

    const first = await run(makeRun([swap({ status: "executing", attempt: attempt(5, [h(1), true]) })]));
    expectUncertain(first.final, "swap-1");
    expect(sendTransaction).not.toHaveBeenCalled();
    const { final } = await sendAgain(first.final);

    expect(final.plan[0].attempt?.nonce).toBe(5);
    expect(final.plan[0].attempt?.sent.map((s) => s.hash)).toEqual([h(1), h(2)]);
    expect(final.plan[0].attempt?.open).toBeUndefined();
  });

  test("a tab closed while asking for a replacement pauses, although the first hash is known", async () => {
    showAt(5);
    sendTransaction.mockReturnValue(never());
    const asked = await run(makeRun([swap({ status: "executing", attempt: attempt(5, [h(1), true]) })]));
    const closed = await closeTabAfter(
      retry(asked.final),
      () => sendTransaction.mock.calls.length === 1,
      answerOf(asked.final),
    );

    const { final } = await run(closed);

    expectUncertain(final, "swap-1");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("a swap that timed out with the app open follows the same table on Retry", async () => {
    sendTransaction.mockResolvedValueOnce(h(1));
    vi.mocked(waitForTransactionReceipt).mockRejectedValueOnce(new Error("Timed out"));
    const first = await run(makeRun([swap()], { status: "ready" }));
    expect(first.final.results["swap-1"]).toMatchObject({ status: "failed", error: { code: "TIMEOUT" } });

    // Nonce used and our hash unknown: pause. An RPC error: pause.
    chain.latestNonce = 6;
    expectUncertain((await run(retry(first.final))).final, "swap-1");
    chain.latestNonce = 5;
    chain.receiptError = new Error("down");
    expectUncertain((await run(retry(first.final))).final, "swap-1");
    expect(sendTransaction).toHaveBeenCalledTimes(1);

    // Still pending: it asks, and then takes the same nonce.
    chain.receiptError = undefined;
    const pending = await run(retry(first.final));
    expectUncertain(pending.final, "swap-1");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    sendTransaction.mockResolvedValueOnce(h(2));
    expect((await sendAgain(pending.final)).final.status).toBe("completed");
    expect(sentNonces()).toEqual([5, 5]);

    // Confirmed meanwhile: settled.
    mine(h(1));
    sendTransaction.mockClear();
    expect((await run(retry(first.final))).final.results["swap-1"]).toMatchObject({ transactionHash: h(1) });
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("gnosis egress: the withdraw confirmed and the bridge call timed out, Retry pauses", async () => {
    vi.mocked(executeOmnibridgeBurn).mockImplementation(async (token, _out, sendCalls, hints) => {
      const [hash] = await sendCalls("burn", 100, token.walletAddress, [APPROVE, MAIN, MAIN], "atomic-steps", hints);
      return [hash, 100];
    });
    sendTransaction.mockResolvedValueOnce(h(1)).mockResolvedValueOnce(h(2)).mockResolvedValueOnce(h(3));
    const settle = vi.mocked(waitForTransactionReceipt).getMockImplementation();
    vi.mocked(waitForTransactionReceipt).mockImplementation(async (client, args) => {
      if (args.hash === h(3)) throw new Error("Timed out");
      // biome-ignore lint/style/noNonNullAssertion: set in beforeEach
      return settle!(client, args);
    });
    const step = bridge({
      type: "gnosis-bridge",
      chainId: 100,
      inputTokens: [makeToken(USDC, 900n, 100)],
      outputToken: makeToken(USDC, 900n, 1),
    });
    const first = await run(makeRun([step], { status: "ready" }));
    expect(first.final.plan[0].attempt).toMatchObject({ nonce: 7, sent: [{ hash: h(3) }], earlier: [{}, {}] });

    const second = await run(retry(first.final));

    expectUncertain(second.final, "bridge-1");
    expect(sendTransaction).toHaveBeenCalledTimes(3);
  });
});

describe("Retry after the pause never repeats a confirmed payment", () => {
  test("two gas deposits, the second rejected: three wallet requests, and the wait step covers both", async () => {
    vi.mocked(getGasRefuelQuote).mockImplementation(async (fromChainId, toChainId) => ({
      provider: "delora",
      fromChainId,
      toChainId,
      depositWei: 5n,
      expectedWei: 5n,
      minDeliveredWei: 4n,
      tx: { to: TARGET, data: `0x${toChainId.toString(16).padStart(4, "0")}`, value: 5n },
    }));
    sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection()).mockResolvedValueOnce(h(2));
    const first = await run(makeRun([topUp([10, 137]), topUpWait()], { status: "ready" }));

    const second = await run(retry(first.final));
    expectUncertain(second.final, "topup-1");
    const third = await sendAgain(second.final);

    expect(third.final.status).toBe("completed");
    expect(sendTransaction.mock.calls.map(([tx]) => tx.data)).toEqual(["0x000a", "0x0089", "0x0089"]);
    expect(third.final.metadata?.gasRefuels).toMatchObject([
      { toChainId: 10, txHash: h(1) },
      { toChainId: 137, txHash: h(2) },
    ]);
    expect(waitForRefuelDelivery).toHaveBeenCalledTimes(2);
  });

  test("two gas deposits, the second fails twice more: the first stays paid once", async () => {
    sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValue(rejection());
    let { final } = await run(makeRun([topUp([10, 137])], { status: "ready" }));
    for (let i = 0; i < 4; i++) ({ final } = await sendAgain(final));

    expect(sendTransaction.mock.calls.filter(([tx]) => tx.nonce === 5)).toHaveLength(1);
    sendTransaction.mockReset().mockResolvedValue(h(2));
    for (let i = 0; i < 2 && final.status !== "completed"; i++) ({ final } = await sendAgain(final));
    expect(final.status).toBe("completed");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("two gas deposits, the second timed out and confirmed later: nothing is asked", async () => {
    const settle = vi.mocked(waitForTransactionReceipt).getMockImplementation();
    vi.mocked(waitForTransactionReceipt).mockImplementation(async (client, args) => {
      if (args.hash === h(2)) throw new Error("Timed out");
      // biome-ignore lint/style/noNonNullAssertion: set in beforeEach
      return settle!(client, args);
    });
    sendTransaction.mockResolvedValueOnce(h(1)).mockResolvedValueOnce(h(2));
    const first = await run(makeRun([topUp([10, 137]), topUpWait()], { status: "ready" }));
    mine(h(2));

    const { final } = await run(retry(first.final));

    expect(final.status).toBe("completed");
    expect(final.metadata?.gasRefuels).toHaveLength(2);
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  test("the second deposit is pending: Retry after the pause replaces that one at its own nonce", async () => {
    const settle = vi.mocked(waitForTransactionReceipt).getMockImplementation();
    vi.mocked(waitForTransactionReceipt).mockImplementation(async (client, args) => {
      if (args.hash === h(2)) throw new Error("Timed out");
      // biome-ignore lint/style/noNonNullAssertion: set in beforeEach
      return settle!(client, args);
    });
    sendTransaction.mockResolvedValueOnce(h(1)).mockResolvedValueOnce(h(2)).mockResolvedValueOnce(h(3));
    const first = await run(makeRun([topUp([10, 137])], { status: "ready" }));
    const second = await run(retry(first.final));
    expectUncertain(second.final, "topup-1");

    const { final } = await sendAgain(second.final);

    expect(final.status).toBe("completed");
    expect(sentNonces()).toEqual([5, 6, 6]);
  });

  test("gnosis exit, the withdraw confirmed and the bridge rejected: only the bridge is sent", async () => {
    const WITHDRAW = { to: USDC, data: "0x2e1a7d4d" as Hex };
    vi.mocked(executeOmnibridgeBurn).mockImplementation(async (token, _out, sendCalls, hints) => {
      const [hash] = await sendCalls("burn", 100, token.walletAddress, [WITHDRAW, MAIN], "atomic-steps", hints);
      return [hash, 100];
    });
    publicClient.getTransaction.mockImplementation(async () => ({ to: WITHDRAW.to, input: WITHDRAW.data }));
    const step = bridge({ type: "gnosis-bridge", chainId: 100, inputTokens: [makeToken(USDC, 900n, 100)] });
    sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection()).mockResolvedValueOnce(h(2));
    const first = await run(makeRun([step], { status: "ready" }));
    const second = await run(retry(first.final));
    expectUncertain(second.final, "bridge-1");
    chain.tokenBalance = 0n; // the withdraw took it

    const { final } = await sendAgain(second.final);

    expect(final.status).toBe("completed");
    expect(sentTo()).toEqual([WITHDRAW.to, MAIN.to, MAIN.to]);
  });
});

test("nonce too low, then a rejection at the next nonce: Retry asks again", async () => {
  sendTransaction
    .mockImplementationOnce(async () => {
      chain.latestNonce = 6;
      chain.isOwnUse = true;
      throw new Error("nonce too low: next nonce 6, tx nonce 5");
    })
    .mockRejectedValueOnce(rejection())
    .mockResolvedValueOnce(h(1));
  const first = await run(makeRun([swap()], { status: "ready" }));
  expect(first.final.plan[0].attempt).toBeUndefined();

  const { final } = await run(retry(first.final));

  expect(final.status).toBe("completed");
  expect(sentNonces()).toEqual([5, 6, 6]);
});

// ---------------------------------------------------------------------------
// Safe and smart-wallet steps: settled from the proposal or the bundle.
// ---------------------------------------------------------------------------

function makeSmartRun(step: Partial<TransactionStep>, bundle?: object, extra: TransactionStep[] = []) {
  const execution = { via: "smart" as const, smartAddress: SMART, atomic: true, batchId: "b1" };
  return makeRun(
    [
      swap({ inputTokens: [makeToken(DAI, 1000n, 1, { walletAddress: SMART })], execution, ...step }),
      ...extra.map((s) => ({ ...s, execution })),
    ],
    {
      accounts: {
        [SMART]: {
          kind: "smart",
          address: SMART,
          deployments: { 1: { chainId: 1, atomic: "supported" } },
          fetchedAt: 0,
        },
      },
      ...(bundle
        ? {
            metadata: {
              smart: {
                bundles: {
                  b1: {
                    id: "id-1",
                    chainId: 1,
                    account: SMART,
                    stepIds: ["swap-1"],
                    atomic: true,
                    sentAt: 1,
                    ...bundle,
                  } as never,
                },
              },
            },
          }
        : {}),
    },
  );
}

describe("smart-wallet steps", () => {
  test.each([
    ["confirmed in the record", { status: "confirmed", transactionHash: h(1) }],
    ["confirmed in the wallet", { status: "sent" }],
  ])("a smart-wallet bundle that confirmed succeeds although its input balance is now 0: %s", async (_name, bundle) => {
    mine(h(1));
    chain.tokenBalance = 0n;
    getCallsStatus.mockResolvedValue({ status: "success", receipts: [{ status: "success", transactionHash: h(1) }] });

    const { final } = await run(makeSmartRun({ status: "executing" }, bundle));

    expect(final.status).toBe("completed");
    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(walletSendCalls).not.toHaveBeenCalled();
  });

  test("a pending bundle is waited for, not sent again, whatever the balance says", async () => {
    chain.tokenBalance = 0n;
    getCallsStatus.mockResolvedValue({ status: "pending" });
    waitForCallsStatus.mockResolvedValue({
      status: "success",
      receipts: [{ status: "success", transactionHash: h(1), logs: [] }],
    });

    const { final } = await run(makeSmartRun({ status: "executing" }, { status: "sent" }));

    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(walletSendCalls).not.toHaveBeenCalled();
  });

  test("a bundle id the wallet doesn't know pauses", async () => {
    getCallsStatus.mockRejectedValue(new Error("unknown bundle"));
    const { final } = await run(makeSmartRun({ status: "executing" }, { status: "sent" }));

    expectUncertain(final, "swap-1");
    expect(walletSendCalls).not.toHaveBeenCalled();
  });

  test("closed while the wallet is asked: pauses; Retry sends", async () => {
    walletSendCalls.mockReturnValueOnce(never());
    const closed = await closeTabAfter(makeSmartRun({}), () => walletSendCalls.mock.calls.length === 1);
    expect(closed.plan[0].attempt).toEqual({ startedAt: expect.any(Number), sent: [], isListed: true });

    const paused = await run(closed);
    expectUncertain(paused.final, "swap-1");
    expect(walletSendCalls).toHaveBeenCalledTimes(1);

    walletSendCalls.mockResolvedValue({ id: "id-2" });
    waitForCallsStatus.mockResolvedValue({
      status: "success",
      receipts: [{ status: "success", transactionHash: h(2), logs: [] }],
    });
    const { final, interim } = await sendAgain(paused.final);
    expect(final.status).toBe("completed");
    // The id takes over from the attempt in the same save.
    const withId = interim.find((s) => s.metadata?.smart?.bundles?.b1?.id === "id-2");
    expect(withId?.plan[0].attempt).toBeUndefined();
  });

  test("an unknown wallet error, then Retry: pauses; a rejection asks again", async () => {
    walletSendCalls.mockRejectedValueOnce(new Error("request timed out"));
    const unknown = await run(makeSmartRun({}, undefined));
    expectUncertain((await run(retry(unknown.final))).final, "swap-1");
    expect(walletSendCalls).toHaveBeenCalledTimes(1);

    localStorage.clear();
    walletSendCalls.mockRejectedValueOnce(rejection());
    const rejected = await run(makeSmartRun({}, undefined));
    walletSendCalls.mockRejectedValueOnce(rejection());
    expect((await run(retry(rejected.final))).final.results["swap-1"].error?.code).toBe("USER_REJECTED");
    expect(walletSendCalls).toHaveBeenCalledTimes(3);
  });

  test("call by call: closed while the burn is asked for, after the approve confirmed, pauses", async () => {
    const run1 = makeSmartRun({});
    run1.plan[0] = {
      ...bridge({ inputTokens: [makeToken(USDC, 900n, 1, { walletAddress: SMART })] }),
      execution: { via: "smart", smartAddress: SMART, atomic: false, batchId: "b1" },
    };
    walletSendCalls.mockResolvedValueOnce({ id: "approve" }).mockReturnValueOnce(never());
    waitForCallsStatus.mockResolvedValue({
      status: "success",
      receipts: [{ status: "success", transactionHash: h(1), logs: [] }],
    });
    const closed = await closeTabAfter(run1, () => walletSendCalls.mock.calls.length === 2);

    const { final } = await run(closed);

    expectUncertain(final, "bridge-1");
    expect(walletSendCalls).toHaveBeenCalledTimes(2);
  });

  test("call by call: after the approve confirmed, a shorter list of calls still sends the burn", async () => {
    const state = makeSmartRun(
      {},
      { status: "confirmed", transactionHash: h(1), atomic: false, callIndex: 0, callCount: 2 },
    );
    state.plan[0] = {
      ...bridge({ status: "executing", inputTokens: [makeToken(USDC, 900n, 1, { walletAddress: SMART })] }),
      execution: { via: "smart", smartAddress: SMART, atomic: false, batchId: "b1" },
    };
    mine(h(1));
    vi.mocked(executeCCTPBurn).mockImplementation(async (token, _out, sendCalls) => {
      const [hash] = await sendCalls("burn", 1, token.walletAddress, [MAIN], "atomic-steps"); // allowance is there now
      return [hash, 1];
    });
    walletSendCalls.mockResolvedValue({ id: "burn" });
    waitForCallsStatus.mockResolvedValue({
      status: "success",
      receipts: [{ status: "success", transactionHash: h(2), logs: [] }],
    });

    const { final } = await run(state);

    expect(walletSendCalls).toHaveBeenCalledTimes(1);
    expect(final.results["bridge-1"]).toMatchObject({ status: "success", transactionHash: h(2) });
  });

  test("call by call, saved by today's version: closed after the approve confirmed, pauses", async () => {
    // That version didn't save that the wallet was asked for the next call.
    const { final } = await run(
      makeSmartRun(
        { status: "executing" },
        { status: "confirmed", transactionHash: h(1), atomic: false, callIndex: 0 },
      ),
    );

    expectUncertain(final, "swap-1");
    expect(walletSendCalls).not.toHaveBeenCalled();
  });

  test("a wallet that refuses atomic bundles was not sent anything", async () => {
    const state = makeSmartRun({});
    walletSendCalls
      .mockRejectedValueOnce(Object.assign(new Error("no"), { name: "AtomicityNotSupportedError" }))
      .mockRejectedValueOnce(rejection());

    const { final } = await run(state);

    expect(final.results["swap-1"].error?.code).toBe("USER_REJECTED");
    expect(final.plan[0].attempt).toBeUndefined();
  });

  const sentOk = (hash: Hex) => ({
    status: "success",
    receipts: [{ status: "success", transactionHash: hash, logs: [] }],
  });
  const claimStep = (): TransactionStep => ({
    id: "swap-1",
    type: "claim",
    status: "pending",
    chainId: 1,
    inputTokens: [makeToken(USDC, 5n, 1, { walletAddress: SMART })],
    outputToken: makeToken(USDC, 5n, 1, { walletAddress: SMART }),
  });

  test.each<[string, Partial<TransactionStep>]>([
    ["swap", {}],
    ["transfer", { type: "transfer", inputTokens: [makeToken(USDC, 900n, 1, { walletAddress: SMART })] }],
    ["untagged claim", { ...claimStep(), execution: undefined }],
  ])("a failed bundle inside a successful outer transaction is sent again on Retry: %s", async (_name, step) => {
    vi.mocked(executeCCTPMint).mockImplementation(async (_attestations, token, sendCalls) =>
      sendCalls("mint", token.chainId, token.walletAddress, [MAIN], "atomic-multicall"),
    );
    const state = makeSmartRun(step);
    state.metadata = {
      attestations: [{ decodedMessage: { decodedMessageBody: { amount: "5", feeExecuted: "0" } } }] as never,
    };
    const failure = { status: "failure", receipts: [{ status: "success", transactionHash: h(1), logs: [] }] };
    getCallsStatus.mockResolvedValue(failure);
    walletSendCalls.mockResolvedValueOnce({ id: "id-1" }).mockResolvedValueOnce({ id: "id-2" });
    waitForCallsStatus.mockResolvedValueOnce(failure).mockResolvedValueOnce(sentOk(h(2)));
    mine(h(1));
    const first = await run(state);
    expect(first.final.plan[0]).toMatchObject({ status: "failed", transactionHash: h(1) });

    const { final } = await run(retry(first.final));

    expect(walletSendCalls).toHaveBeenCalledTimes(2);
    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(2) });
  });

  describe("call by call, with a new list on Retry", () => {
    const call = (to: Address, selector: string) => ({ to, data: selector as Hex });
    const APPROVE_A = call(DAI, "0x095ea7b3");
    const APPROVE_B = call(USDC, "0x095ea7b3");
    const SWAP = call(TARGET, "0x12345678");
    const WITHDRAW = call(USDC, "0x2e1a7d4d");
    const sequential = { via: "smart" as const, smartAddress: SMART, atomic: false, batchId: "b1" };
    const twoTokens = () =>
      makeSmartRun({
        execution: sequential,
        inputTokens: [
          makeToken(DAI, 10n, 1, { walletAddress: SMART }),
          makeToken(USDC, 10n, 1, { walletAddress: SMART }),
        ],
      });
    const exit = () => {
      const state = makeSmartRun({});
      state.plan[0] = {
        ...bridge({ type: "gnosis-bridge", chainId: 100 }),
        inputTokens: [makeToken(USDC, 900n, 100, { walletAddress: SMART })],
        execution: sequential,
      };
      return state;
    };
    /** One list per time the step is built. */
    const lists = (...built: { to: Address; data: Hex }[][]) => {
      let n = 0;
      const next = () => built[Math.min(n++, built.length - 1)];
      vi.mocked(executeDeloraSwap).mockImplementation(async (_in, out, sendCalls) => {
        const [transactionHash] = await sendCalls("swap", 1, SMART, next(), "atomic-steps");
        return { amount: out.amount, transactionHash };
      });
      vi.mocked(executeOmnibridgeBurn).mockImplementation(async (_in, _out, sendCalls) => {
        const [hash] = await sendCalls("burn", 100, SMART, next(), "atomic-steps");
        return [hash, 100];
      });
    };
    const asked = () => walletSendCalls.mock.calls.map(([params]) => params.calls[0]);
    /** The wallet answers: a number is a confirmed call, "reject" a rejection, "fail" a failed bundle. */
    const answers = (...list: ("ok" | "reject" | "fail")[]) => {
      let hash = 100;
      for (const answer of list) {
        if (answer === "reject") {
          walletSendCalls.mockRejectedValueOnce(rejection());
          continue;
        }
        walletSendCalls.mockResolvedValueOnce({ id: `id-${hash}` });
        mine(h(hash));
        waitForCallsStatus.mockResolvedValueOnce(
          answer === "ok" ? sentOk(h(hash)) : { status: "failure", receipts: [] },
        );
        if (answer === "fail") getCallsStatus.mockResolvedValue({ status: "failure", receipts: [] });
        hash += 1;
      }
    };

    test.each<[string, () => ConsolidationState, object[][], ("ok" | "reject" | "fail")[], object[]]>([
      [
        "two tokens: the approval is gone from the list, the first swap isn't skipped",
        twoTokens,
        [
          [APPROVE_A, SWAP, APPROVE_B, SWAP],
          [SWAP, APPROVE_B, SWAP],
        ],
        ["ok", "reject", "ok", "ok", "ok"],
        [APPROVE_A, SWAP, SWAP, APPROVE_B, SWAP],
      ],
      [
        "two tokens: the first swap used up its approval, so the list is as long as before",
        twoTokens,
        [[APPROVE_A, SWAP, APPROVE_B, SWAP]],
        ["ok", "ok", "reject", "ok", "ok"],
        [APPROVE_A, SWAP, APPROVE_B, APPROVE_B, SWAP],
      ],
      [
        "two tokens: the second approval exists by now, and the first swap isn't repeated",
        twoTokens,
        [
          [APPROVE_A, SWAP, APPROVE_B, SWAP],
          [APPROVE_A, SWAP, SWAP],
        ],
        ["ok", "ok", "reject", "ok"],
        [APPROVE_A, SWAP, APPROVE_B, SWAP],
      ],
      [
        "gnosis exit: the withdraw isn't skipped",
        exit,
        [
          [APPROVE_A, WITHDRAW, SWAP],
          [WITHDRAW, SWAP],
        ],
        ["ok", "reject", "ok", "ok"],
        [APPROVE_A, WITHDRAW, WITHDRAW, SWAP],
      ],
      [
        "gnosis exit: the bridge call failed, and the withdraw isn't repeated",
        exit,
        [[WITHDRAW, SWAP]],
        ["ok", "fail", "ok"],
        [WITHDRAW, SWAP, SWAP],
      ],
    ])("%s", async (_name, makeState, built, wallet, expected) => {
      lists(...(built as { to: Address; data: Hex }[][]));
      answers(...wallet);
      const first = await run(makeState());
      expect(first.final.status).toBe("paused");

      const { final } = await run(retry(first.final));

      expect(asked()).toEqual(expected.map((expectedCall) => expect.objectContaining(expectedCall)));
      expect(final.status).toBe("completed");
    });

    test("a payment is gone from the list for another reason: pauses on every Retry", async () => {
      lists([SWAP, SWAP], [SWAP]);
      answers("ok", "reject");
      let { final } = await run(twoTokens());

      for (let i = 0; i < 3; i++) {
        ({ final } = await run(retry(final)));
        expectUncertain(final, "swap-1");
      }
      expect(walletSendCalls).toHaveBeenCalledTimes(2);
    });

    test("saved by today's version, without the number of calls: pauses, then Retry sends the whole list", async () => {
      lists([SWAP]);
      const topic = (address: Address) => padHex(address, { size: 32 });
      const approval = [toEventSelector("Approval(address,address,uint256)"), topic(SMART), topic(TARGET)];
      mine(h(1), "success", TARGET, [{ address: DAI, topics: approval, data: "0x" }]);
      const paused = await run(
        makeSmartRun(
          { execution: sequential },
          { status: "confirmed", transactionHash: h(1), atomic: false, callIndex: 0 },
        ),
      );
      expectUncertain(paused.final, "swap-1");
      expect(walletSendCalls).not.toHaveBeenCalled();

      answers("ok");
      const { final } = await sendAgain(paused.final);
      expect(final.status).toBe("completed");
      expect(asked()).toHaveLength(1);
    });

    test("saved by today's version, a transfer is one call, so it is settled", async () => {
      mine(h(1));
      const { final } = await run(
        makeSmartRun(
          { type: "transfer", status: "executing", execution: sequential },
          { status: "confirmed", transactionHash: h(1), atomic: false, callIndex: 0 },
        ),
      );
      expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
      expect(walletSendCalls).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ["all calls at once", "supported"],
    ["call by call", "unsupported"],
  ])("two gas deposits, %s", (_name, atomic) => {
    const start = (status: "pending" | "executing" = "pending", bundles: object = {}) => {
      const state = makeRun(
        [
          topUp([10, 137], { status, inputTokens: [makeToken(zeroAddress, 10n, 1, { walletAddress: SMART })] }),
          topUpWait(),
        ],
        { metadata: { smart: { bundles: bundles as never } } },
      );
      state.accounts = {
        [SMART]: {
          kind: "smart",
          address: SMART,
          deployments: { 1: { chainId: 1, atomic: atomic as never } },
          fetchedAt: 0,
        },
      };
      return state;
    };
    const asked = () => walletSendCalls.mock.calls.map(([params]) => params.calls[0].data);
    const refuels = (state: ConsolidationState) =>
      state.metadata?.gasRefuels?.map(({ toChainId, txHash }) => [toChainId, txHash]);

    beforeEach(() => {
      vi.mocked(getGasRefuelQuote).mockImplementation(async (fromChainId, toChainId) => ({
        provider: "delora",
        fromChainId,
        toChainId,
        depositWei: 5n,
        expectedWei: 5n,
        minDeliveredWei: 4n,
        tx: { to: TARGET, data: `0x${toChainId.toString(16).padStart(4, "0")}`, value: 5n },
      }));
    });

    test("both are requested, with their own outcome", async () => {
      walletSendCalls.mockResolvedValueOnce({ id: "id-1" }).mockResolvedValueOnce({ id: "id-2" });
      waitForCallsStatus.mockResolvedValueOnce(sentOk(h(1))).mockResolvedValueOnce(sentOk(h(2)));

      const { final } = await run(start());

      expect(final.status).toBe("completed");
      expect(asked()).toEqual(["0x000a", "0x0089"]);
      expect(refuels(final)).toEqual([
        [10, h(1)],
        [137, h(2)],
      ]);
      expect(Object.values(final.metadata?.smart?.bundles ?? {})).toMatchObject([
        { id: "id-1", status: "confirmed", transactionHash: h(1) },
        { id: "id-2", status: "confirmed", transactionHash: h(2) },
      ]);
      expect(waitForRefuelDelivery).toHaveBeenCalledTimes(2);
    });

    test.each<["rejected" | "failed"]>([["rejected"], ["failed"]])(
      "the second is %s: Retry asks only for that one",
      async (how) => {
        walletSendCalls.mockResolvedValueOnce({ id: "id-1" });
        waitForCallsStatus.mockResolvedValueOnce(sentOk(h(1)));
        if (how === "rejected") walletSendCalls.mockRejectedValueOnce(rejection());
        else {
          walletSendCalls.mockResolvedValueOnce({ id: "id-x" });
          waitForCallsStatus.mockResolvedValueOnce({ status: "failure", receipts: [] });
          getCallsStatus.mockResolvedValue({ status: "failure", receipts: [] });
        }
        const first = await run(start());
        expect(first.final.status).toBe("paused");
        walletSendCalls.mockResolvedValueOnce({ id: "id-2" });
        waitForCallsStatus.mockResolvedValueOnce(sentOk(h(2)));

        const { final } = await run(retry(first.final));

        expect(final.status).toBe("completed");
        expect(asked()).toEqual(["0x000a", "0x0089", "0x0089"]);
        expect(refuels(final)).toEqual([
          [10, h(1)],
          [137, h(2)],
        ]);
      },
    );

    test("closed while the second is asked: pauses, then Retry asks only for that one", async () => {
      walletSendCalls.mockResolvedValueOnce({ id: "id-1" }).mockReturnValueOnce(never());
      waitForCallsStatus.mockResolvedValueOnce(sentOk(h(1)));
      const closed = await closeTabAfter(start(), () => walletSendCalls.mock.calls.length === 2);

      const paused = await run(closed);
      expectUncertain(paused.final, "topup-1");
      expect(walletSendCalls).toHaveBeenCalledTimes(2);

      walletSendCalls.mockResolvedValueOnce({ id: "id-2" });
      waitForCallsStatus.mockResolvedValueOnce(sentOk(h(2)));
      const { final } = await sendAgain(paused.final);
      expect(asked()).toEqual(["0x000a", "0x0089", "0x0089"]);
      expect(refuels(final)).toEqual([
        [10, h(1)],
        [137, h(2)],
      ]);
    });

    test("closed while the second is pending: waits for it, sends nothing", async () => {
      walletSendCalls.mockResolvedValueOnce({ id: "id-1" }).mockResolvedValueOnce({ id: "id-2" });
      waitForCallsStatus.mockResolvedValueOnce(sentOk(h(1))).mockReturnValueOnce(never());
      const closed = await closeTabAfter(start(), () => waitForCallsStatus.mock.calls.length === 2);
      getCallsStatus.mockResolvedValue({ status: "pending" });
      waitForCallsStatus.mockResolvedValueOnce(sentOk(h(2)));
      vi.mocked(getGasRefuelQuote).mockRejectedValue(new Error("no quote"));

      const { final } = await run(closed);

      expect(final.status).toBe("completed");
      expect(walletSendCalls).toHaveBeenCalledTimes(2);
      expect(refuels(final)).toEqual([
        [10, h(1)],
        [137, h(2)],
      ]);
    });

    test("closed after the first confirmed, saved by today's version: sends the second", async () => {
      const bundle = {
        id: "id-1",
        chainId: 1,
        account: SMART,
        stepIds: ["topup-1"],
        atomic: atomic === "supported",
        ...(atomic === "supported" ? {} : { callIndex: 0 }),
        sentAt: 1,
        status: "confirmed",
        transactionHash: h(1),
      };
      walletSendCalls.mockResolvedValueOnce({ id: "id-2" });
      waitForCallsStatus.mockResolvedValueOnce(sentOk(h(2)));

      const saved = start("executing", { "topup-1": bundle });
      saved.metadata = { ...saved.metadata, gasRefuels: [paidRecord(h(1))] };
      const { final } = await run(saved);

      expect(final.status).toBe("completed");
      expect(asked()).toEqual(["0x0089"]);
    });

    test("an id the wallet doesn't know pauses and stays paused", async () => {
      walletSendCalls.mockResolvedValueOnce({ id: "id-1" }).mockResolvedValueOnce({ id: "id-2" });
      waitForCallsStatus.mockResolvedValueOnce(sentOk(h(1))).mockReturnValueOnce(never());
      const closed = await closeTabAfter(start(), () => waitForCallsStatus.mock.calls.length === 2);
      getCallsStatus.mockRejectedValue(new Error("unknown bundle"));

      const paused = await run(closed);
      expectUncertain(paused.final, "topup-1");
      expectUncertain((await run(retry(paused.final))).final, "topup-1");
      expect(walletSendCalls).toHaveBeenCalledTimes(2);
    });
  });

  test("a pending Omnibridge deposit keeps the balance from before it for the wait step", async () => {
    getCallsStatus.mockResolvedValue({ status: "pending" });
    waitForCallsStatus.mockResolvedValue(sentOk(h(1)));
    chain.tokenBalance = 40n;
    const state = makeSmartRun({}, { status: "sent" });
    state.plan[0] = {
      ...state.plan[0],
      type: "gnosis-bridge",
      status: "executing",
      outputToken: makeToken(USDC, 900n, 100),
    };

    const { final } = await run(state);

    expect(final.metadata?.omnibridge?.deliveries).toMatchObject([{ txHash: h(1), baselineUnits: "40" }]);
  });

  test("a pending bundle is waited for without building the step again", async () => {
    getCallsStatus.mockResolvedValue({ status: "pending" });
    waitForCallsStatus.mockResolvedValue(sentOk(h(1)));

    const { final } = await run(makeSmartRun({ status: "executing" }, { status: "sent" }));

    expect(final.status).toBe("completed");
    expect(executeDeloraSwap).not.toHaveBeenCalled();
  });

  test("a batch is settled as a whole from its one bundle", async () => {
    mine(h(1));
    chain.tokenBalance = 0n;
    const second = swap({
      id: "swap-2",
      status: "executing",
      inputTokens: [makeToken(USDC, 5n, 1, { walletAddress: SMART })],
    });
    const { final } = await run(
      makeSmartRun({ status: "executing" }, { status: "confirmed", transactionHash: h(1) }, [second]),
    );

    expect(final.status).toBe("completed");
    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(final.results["swap-2"]).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(walletSendCalls).not.toHaveBeenCalled();
  });

  test("a batch that can't be settled pauses as a whole", async () => {
    const second = swap({
      id: "swap-2",
      status: "executing",
      inputTokens: [makeToken(USDC, 5n, 1, { walletAddress: SMART })],
    });
    const { final } = await run(makeSmartRun({ status: "executing" }, undefined, [second]));

    expectUncertain(final, "swap-1");
    expectUncertain(final, "swap-2");
  });
});

describe("Safe steps", () => {
  const EXECUTION_SUCCESS = toEventSelector("ExecutionSuccess(bytes32,uint256)");
  const EXECUTION_FAILURE = toEventSelector("ExecutionFailure(bytes32,uint256)");
  const SAFE_TX_HASH = `0x${"aa".repeat(32)}` as Hex;
  const log = (selector: Hex, safeTxHash: Hex, transactionHash: Hex, indexed = false) => ({
    address: SAFE,
    transactionHash,
    blockNumber: 2n,
    topics: indexed ? [selector, safeTxHash] : [selector],
    data: indexed
      ? encodeAbiParameters([{ type: "uint256" }], [0n])
      : encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [safeTxHash, 0n]),
  });

  const execution = (threshold: number) => ({
    via: "safe" as const,
    safeAddress: SAFE,
    ownerAddress: WALLET,
    threshold,
    safeVersion: "1.4.1",
    batchId: "b1",
  });
  const proposal = (overrides: Partial<SafeProposalRecord> = {}): SafeProposalRecord => ({
    chainId: 1,
    safeAddress: SAFE,
    stepIds: ["swap-1"],
    safeTxHash: SAFE_TX_HASH,
    safeNonce: 7,
    tx: { to: TARGET, value: "0", data: "0xabcdef", operation: 0 },
    threshold: 1,
    confirmations: [{ owner: WALLET, signature: "0x5170" }],
    executor: WALLET,
    proposedAt: 1,
    status: "executing",
    ...overrides,
  });
  const safeRun = (
    step: Partial<TransactionStep>,
    record?: SafeProposalRecord,
    threshold = 1,
    more: TransactionStep[] = [],
  ) =>
    makeRun(
      [
        swap({
          status: "executing",
          inputTokens: [makeToken(DAI, 1000n, 1, { walletAddress: SAFE })],
          execution: execution(threshold),
          ...step,
        }),
        ...more.map((s) => ({ ...s, execution: execution(threshold) })),
      ],
      record ? { metadata: { safe: { proposals: { b1: record } } } } : {},
    );
  const safeAt = (nonce: number, threshold = 1) =>
    vi.mocked(readSafeInfo).mockResolvedValue({
      address: SAFE,
      owners: [WALLET, CO_SIGNER],
      threshold,
      nonce,
      version: "1.4.1",
    });
  const serviceTx = (overrides: object) => ({
    safeTxHash: SAFE_TX_HASH,
    nonce: 7,
    to: TARGET,
    value: "0",
    data: "0xabcdef" as Hex,
    operation: 0 as const,
    isExecuted: false,
    isSuccessful: null,
    transactionHash: null,
    confirmations: [],
    confirmationsRequired: 1,
    ...overrides,
  });

  beforeEach(() => {
    safeAt(7);
    chain.tokenBalance = 0n;
  });

  test("a Safe step that was executed succeeds although its input balance is now 0", async () => {
    safeAt(8);
    mine(h(1), "success", SAFE);
    vi.mocked(getSafeTx).mockResolvedValue(serviceTx({ isExecuted: true, isSuccessful: true, transactionHash: h(1) }));

    const { final } = await run(safeRun({}, proposal()));

    expect(final.status).toBe("completed");
    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(final.metadata?.safe?.proposals?.b1).toMatchObject({ status: "executed", executedTxHash: h(1) });
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("a 1-of-1 Safe step whose execTransaction confirmed is settled when the service doesn't know it", async () => {
    sendTransaction.mockResolvedValue(h(1));
    vi.mocked(waitForTransactionReceipt).mockReturnValue(never());
    chain.tokenBalance = 2n ** 128n;
    const closed = await closeTabAfter(
      safeRun({ status: "pending" }),
      () => vi.mocked(waitForTransactionReceipt).mock.calls.length === 1,
    );
    expect(closed.plan[0].attempt).toMatchObject({ nonce: 5, sent: [{ hash: h(1), isFinalCall: true }] });
    mine(h(1), "success", SAFE);
    safeAt(8);
    chain.tokenBalance = 0n;

    const { final } = await run(closed);

    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["1.3.0, hash in the data", false],
    ["1.4.1, hash indexed", true],
  ])(
    "Safe nonce moved on, our hash unknown: the ExecutionSuccess event for our safeTxHash settles it (%s)",
    async (_name, indexed) => {
      safeAt(9);
      chain.safeNonces = [6, 7, 9, 9, 9];
      chain.safeLogs = [
        log(EXECUTION_SUCCESS, SAFE_TX_HASH, h(3), indexed),
        log(EXECUTION_SUCCESS, h(99), h(4), indexed),
      ];
      mine(h(3), "success", SAFE);

      const { final } = await run(safeRun({ attempt: attempt(5, [h(1), true]) }, proposal()));

      expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(3) });
      expect(publicClient.getLogs).toHaveBeenCalledWith(
        expect.objectContaining({ address: SAFE, fromBlock: 2n, toBlock: 2n }),
      );
      expect(sendTransaction).not.toHaveBeenCalled();
    },
  );

  describe("what our wallet sent for a request is over only when that counts for good", () => {
    // Our own mark instead of a signature: valid at every number of the Safe.
    const marked = () => proposal({ confirmations: [{ owner: WALLET, signature: approvedHashSignature(WALLET) }] });
    const settle = (sent: object = {}, record = marked()) => {
      const tried = attempt(5, [h(1), true]);
      Object.assign(tried.sent[0], sent);
      const state = safeRun({ attempt: tried }, record);
      return () => settleSubmitted(state.plan[0], state);
    };
    const notYet = (look: typeof assertBlockFinal | typeof assertNonceFinal) =>
      vi.mocked(look as typeof assertBlockFinal).mockRejectedValueOnce(new NotFinalError(1));

    test("a cancelled one: the nonce of the cancellation", async () => {
      const look = settle({ cancelled: true });
      notYet(assertNonceFinal);
      await expect(look()).rejects.toThrow(NotFinalError);
      expect(assertNonceFinal).toHaveBeenCalledWith(1, WALLET, 5);
      expect(await look()).toMatchObject({ kind: "open", isSendOver: true });
    });

    test("one that failed: its block", async () => {
      mine(h(1), "reverted", SAFE);
      Object.assign(chain.receipts.get(h(1)) as object, { blockNumber: 7n });
      const look = settle();
      notYet(assertBlockFinal);
      await expect(look()).rejects.toThrow(NotFinalError);
      expect(assertBlockFinal).toHaveBeenCalledWith(1, 7n);
      expect(await look()).toMatchObject({ kind: "open", isSendOver: true });
    });

    test("one that lost its nonce to something else: that nonce, and only when a node showed that ours had it", async () => {
      chain.latestNonce = 6;
      chain.isOwnUse = true;
      const look = settle();
      expect((await look()).kind).toBe("uncertain");
      publicClient.getTransaction.mockImplementation(async () => ({ nonce: 5 }) as never);
      notYet(assertNonceFinal);
      await expect(look()).rejects.toThrow(NotFinalError);
      expect(await look()).toMatchObject({ kind: "open", isSendOver: true });
    });

    test("never by its nonce, in a wallet that chooses its own", async () => {
      chain.latestNonce = 6;
      chain.isOwnUse = true;
      publicClient.getTransaction.mockImplementation(async () => ({ nonce: 5 }) as never);
      noteOwnNonces(WALLET);
      expect((await settle()()).kind).toBe("uncertain");
      expect((await resolveAttempt(swap({ attempt: attempt(7, [h(1), true]) }), WALLET)).kind).toBe("uncertain");
    });

    test("nor replaced at an unused nonce there", async () => {
      noteOwnNonces(WALLET);
      expect((await settle()()).kind).toBe("uncertain");
    });

    test("nor replaced there when a node shows its nonce: the new one can get another", async () => {
      showAt(5);
      noteOwnNonces(WALLET);
      expect((await settle()()).kind).toBe("uncertain");
    });

    test("nor by a nonce that a node showed for another owner of the Safe", async () => {
      forgetNonces();
      chain.latestNonce = 6;
      chain.isOwnUse = true;
      const look = settle();
      listSend({ stepIds: ["swap-1"], wallet: CO_SIGNER, isNonceSeen: true });
      expect((await look()).kind).toBe("uncertain");
    });

    test("nor when what is at its nonce just showed that the wallet chooses its own", async () => {
      const other = swap({ id: "other", attempt: attempt(4, [h(99), true]) });
      storeConsolidation(makeRun([other], { id: "other-run" }));
      chain.latestNonce = 6;
      chain.isOwnUse = true;
      publicClient.getTransaction.mockImplementation(async () => ({ nonce: 5 }) as never);
      expect(usesOwnNonces(WALLET)).toBe(false);
      expect((await settle()()).kind).toBe("uncertain");
      expect(usesOwnNonces(WALLET)).toBe(true);
    });

    test("a signed request: the block that used its number", async () => {
      safeAt(8);
      chain.safeNonces = [7, 8];
      chain.safeLogs = [{ ...log(EXECUTION_SUCCESS, h(99), h(4)), blockNumber: 1n }];
      const state = safeRun({}, proposal());
      const look = () => settleSubmitted(state.plan[0], state);
      vi.mocked(finalBlock).mockResolvedValueOnce(0n);
      await expect(look()).rejects.toThrow(NotFinalError);
      await expect(look()).rejects.toThrow("superseded"); // now it is sure
    });
  });

  describe("one transaction executed two requests", () => {
    const other = h(98);
    const second = (record: Partial<SafeProposalRecord> = {}) => {
      const state = safeRun(
        { status: "success", transactionHash: h(3) },
        proposal({ status: "executed", executedTxHash: h(3) }),
      );
      const step = swap({
        id: "swap-2",
        status: "executing",
        inputTokens: [makeToken(DAI, 1000n, 1, { walletAddress: SAFE })],
        execution: { ...execution(1), batchId: "b2" },
      });
      state.plan.push(step);
      const b2 = proposal({ stepIds: ["swap-2"], safeTxHash: other, safeNonce: 8, ...record });
      state.metadata = { safe: { proposals: { ...state.metadata?.safe?.proposals, b2 } } };
      storeConsolidation(state);
      return [step, state] as const;
    };
    beforeEach(() => {
      safeAt(9);
      chain.safeNonces = [6, 7, 9, 9, 9];
      chain.safeLogs = [log(EXECUTION_SUCCESS, SAFE_TX_HASH, h(3)), log(EXECUTION_SUCCESS, other, h(3))];
      mine(h(3), "success", TARGET, chain.safeLogs);
    });

    test("the second step of a run counts it too, with its own request", async () => {
      expect(await settleSubmitted(...second())).toEqual({ kind: "settled", hash: h(3) });
    });

    test("also when the service names the transaction", async () => {
      vi.mocked(getSafeTx).mockResolvedValue({ isExecuted: true, isSuccessful: true, transactionHash: h(3) } as never);
      expect(await settleSubmitted(...second())).toEqual({ kind: "settled", hash: h(3) });
    });

    test("also when the service only names it just before we would send, and another run counts the other", async () => {
      const claims = [{ hash: h(3), owner: "run-0:swap-0", chainId: 1, safeTxHash: SAFE_TX_HASH }];
      localStorage.setItem("octocash:sends", JSON.stringify({ claims }));
      safeAt(8);
      vi.mocked(getSafeTx)
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ isExecuted: true, isSuccessful: true, transactionHash: h(3) } as never);
      const { final } = await run(second()[1]);
      expect(final.results["swap-2"]).toMatchObject({ status: "success", transactionHash: h(3) });
      expect(final.metadata?.safe?.proposals?.b2).toMatchObject({ status: "executed", executedTxHash: h(3) });
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    test("but not when another run had the same request", async () => {
      const claims = [{ hash: h(3), owner: "run-0:swap-0", chainId: 1, safeTxHash: other }];
      localStorage.setItem("octocash:sends", JSON.stringify({ claims }));
      safeAt(8);
      vi.mocked(getSafeTx)
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ isExecuted: true, isSuccessful: true, transactionHash: h(3) } as never);
      const { final } = await run(second()[1]);
      expect(final.results["swap-2"].error?.code).toBe("SAFE_TX_SUPERSEDED");
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    test("also with a damaged record in History", async () => {
      storeConsolidation({ ...makeRun([]), id: "broken", plan: [null, { id: "swap" }] as never });
      expect(await settleSubmitted(...second())).toEqual({ kind: "settled", hash: h(3) });
    });

    test("an event that the node leaves out: can't tell, instead of 'not executed'", async () => {
      chain.safeLogs = [log(EXECUTION_SUCCESS, SAFE_TX_HASH, h(3))];
      expect(await settleSubmitted(...second())).toEqual({ kind: "uncertain" });
    });

    test("not with the same request: that moved the money once", async () => {
      const [step, state] = second({ safeTxHash: SAFE_TX_HASH, safeNonce: 7, status: "superseded" });
      expect((await settleSubmitted(step, state)).kind).toBe("none");
    });

    test("nor when the request was executed again in another transaction after its block was undone", async () => {
      chain.safeLogs = [log(EXECUTION_SUCCESS, SAFE_TX_HASH, h(4)), log(EXECUTION_SUCCESS, other, h(4))];
      mine(h(4), "success", TARGET, chain.safeLogs);
      chain.receipts.delete(h(3));
      const [step, state] = second({ safeTxHash: SAFE_TX_HASH, safeNonce: 7, status: "superseded" });
      expect((await settleSubmitted(step, state)).kind).toBe("none");
    });

    test.each([
      ["our own wallet sent that too: it can be ours", {}, "unknown"],
      ["the other owners got it from us: that is over", { isPosted: true as const }, "over"],
    ])("another run was done by the same request, and %s", async (_name, posted, kind) => {
      const claims = [{ hash: h(3), owner: "run-0:swap-0", chainId: 1, safeTxHash: other }];
      localStorage.setItem("octocash:sends", JSON.stringify({ claims }));
      chain.safeLogs = [log(EXECUTION_SUCCESS, other, h(4))];
      mine(h(4), "success", TARGET, chain.safeLogs);
      chain.receipts.delete(h(3)); // undone, and nobody looked
      const safe = { address: SAFE, number: 8, safeTxHash: other, isAnyNumber: false };
      const send = { id: "1", runId: "run-1", stepIds: ["swap-2"], chainId: 1, wallet: WALLET, holder: SAFE, safe };
      const fate = settleSend({ ...send, tokens: [DAI], askedAt: 1, hashes: [], nonce: 5, content: h(1), ...posted });
      expect((await fate).kind).toBe(kind);
    });

    test("the other request failing in it doesn't make ours fail", async () => {
      const logs = [log(EXECUTION_FAILURE, SAFE_TX_HASH, h(3)), log(EXECUTION_SUCCESS, other, h(3))];
      mine(h(3), "success", TARGET, logs);
      expect(await settleSubmitted(...second({ status: "executed", executedTxHash: h(3) }))).toMatchObject({
        kind: "settled",
      });
    });

    test("ours failing in it isn't hidden by the other one", async () => {
      chain.safeLogs = [log(EXECUTION_SUCCESS, SAFE_TX_HASH, h(3)), log(EXECUTION_FAILURE, other, h(3))];
      mine(h(3), "success", TARGET, chain.safeLogs);
      const outcome = await settleSubmitted(...second({ status: "executed", executedTxHash: h(3) }));
      expect(outcome.kind).toBe("none");
    });

    test.each([
      ["of an older version, which doesn't name the request", {}, "uncertain"],
      ["for the other request", { chainId: 1, safeTxHash: SAFE_TX_HASH }, "settled"],
      ["for this request", { chainId: 1, safeTxHash: other }, "none"],
      ["on another chain", { chainId: 10, safeTxHash: other }, "settled"],
    ])("a saved claim %s", async (_name, claim, kind) => {
      const claims = [{ hash: h(3), owner: "run-0:swap-0", ...claim }];
      localStorage.setItem("octocash:sends", JSON.stringify({ claims }));
      // A superseded one says "none" instead of stopping to ask the other owners again.
      expect((await settleSubmitted(...second({ status: "superseded" }))).kind).toBe(kind);
    });
  });

  test("finds the one block that used the Safe nonce in a long history, with few reads", async () => {
    const usedAt = 123_456;
    chain.safeNonces = Array.from({ length: 400_000 }, (_, block) => (block < usedAt ? 7 : block < 300_000 ? 8 : 20));
    chain.safeLogs = [log(EXECUTION_SUCCESS, SAFE_TX_HASH, h(3))];

    expect(await findSafeExecution(proposal())).toMatchObject({ kind: "success", hash: h(3) });

    const block = BigInt(usedAt);
    expect(publicClient.getLogs).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ fromBlock: block, toBlock: block }),
    );
    expect(publicClient.readContract.mock.calls.length).toBeLessThan(30);
  });

  test("a co-signer executing the version we replaced settles the step too", async () => {
    safeAt(8);
    chain.safeNonces = [7, 7, 8];
    chain.safeLogs = [log(EXECUTION_SUCCESS, h(50), h(3))];
    mine(h(3), "success", SAFE);

    const { final } = await run(safeRun({}, proposal({ replacedTxHashes: [h(50)] })));

    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(3) });
  });

  test("Safe nonce moved on and our safeTxHash failed: a new transaction is built", async () => {
    safeAt(8);
    chain.safeNonces = [7, 7, 8];
    chain.safeLogs = [log(EXECUTION_FAILURE, SAFE_TX_HASH, h(3))];
    chain.tokenBalance = 2n ** 128n;
    sendTransaction.mockResolvedValue(h(5));

    const { final } = await run(safeRun({}, proposal()));

    expect(final.status).toBe("completed");
    expect(final.metadata?.safe?.proposals?.b1).toMatchObject({ safeNonce: 8, status: "executed" });
  });

  test("Safe nonce moved on and no event for our safeTxHash: replaced", async () => {
    safeAt(8);
    chain.safeNonces = [7, 7, 8];
    chain.safeLogs = [log(EXECUTION_SUCCESS, h(99), h(3))];

    const { final } = await run(safeRun({}, proposal()));

    expect(final.status).toBe("paused");
    expect(final.results["swap-1"].error?.code).toBe("SAFE_TX_SUPERSEDED");
    expect(final.metadata?.safe?.proposals?.b1.status).toBe("superseded");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test.each([
    ["the logs fail", { logsError: new Error("block range too large") }],
    ["the logs come back empty", { safeLogs: [] }],
    ["the node is behind", { safeNonces: [7, 7] }],
  ])("Safe nonce moved on and the chain can't be read: uncertain, never replaced (%s)", async (_name, broken) => {
    safeAt(8);
    chain.safeNonces = [7, 7, 8];
    Object.assign(chain, broken);

    const first = await run(safeRun({}, proposal()));
    expectUncertain(first.final, "swap-1");
    expect(first.final.metadata?.safe?.proposals?.b1.status).toBe("executing");

    const second = await run(retry(first.final));
    expectUncertain(second.final, "swap-1");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("an unexecuted proposal is executed again, without a balance check", async () => {
    showAt(5);
    sendTransaction.mockResolvedValue(h(2));
    const asked = await run(safeRun({ attempt: attempt(5, [h(1), true]) }, proposal()));
    expectUncertain(asked.final, "swap-1");
    const { final } = await sendAgain(asked.final);

    expect(final.status).toBe("completed");
    expect(sentTo()).toEqual([SAFE]);
    expect(sentNonces()).toEqual([5]); // replaces the pending execTransaction
    expect(getSwapQuote).not.toHaveBeenCalled();
  });

  describe("a record marked superseded by today's version, although ours was executed", () => {
    const superseded = () => safeRun({ status: "pending" }, proposal({ status: "superseded" }));

    test("the first nonce read fails: pauses, sends nothing", async () => {
      vi.mocked(readSafeInfo).mockRejectedValueOnce(new Error("down"));
      safeAt(8);
      chain.safeNonces = [7, 7, 8];
      chain.safeLogs = [log(EXECUTION_SUCCESS, SAFE_TX_HASH, h(3))];
      chain.tokenBalance = 2n ** 128n;
      mine(h(3), "success", SAFE);

      const first = await run(superseded());
      expectUncertain(first.final, "swap-1");

      const { final } = await run(retry(first.final));
      expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(3) });
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    test("the first node is behind: the newer nonce leads to our execution", async () => {
      safeAt(8);
      vi.mocked(readSafeInfo).mockResolvedValueOnce({
        address: SAFE,
        owners: [WALLET],
        threshold: 1,
        nonce: 7,
        version: "1.4.1",
      });
      chain.safeNonces = [7, 7, 8];
      chain.safeLogs = [log(EXECUTION_SUCCESS, SAFE_TX_HASH, h(3))];
      chain.tokenBalance = 2n ** 128n;
      mine(h(3), "success", SAFE);

      const { final } = await run(superseded());

      expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(3) });
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    test("the first node is behind and the events can't be read: pauses", async () => {
      safeAt(8);
      vi.mocked(readSafeInfo).mockResolvedValueOnce({
        address: SAFE,
        owners: [WALLET],
        threshold: 1,
        nonce: 7,
        version: "1.4.1",
      });
      chain.safeNonces = [7, 7, 8];
      chain.logsError = new Error("down");
      chain.tokenBalance = 2n ** 128n;

      const { final } = await run(superseded());

      expectUncertain(final, "swap-1");
      expect(sendTransaction).not.toHaveBeenCalled();
    });
  });

  test("a Safe transaction whose inner call failed isn't reported as done on Retry", async () => {
    safeAt(8);
    chain.safeNonces = [7, 7, 8];
    chain.safeLogs = [log(EXECUTION_FAILURE, SAFE_TX_HASH, h(3))];
    chain.tokenBalance = 2n ** 128n;
    mine(h(3), "success", SAFE, chain.safeLogs);
    sendTransaction.mockResolvedValue(h(5));

    const { final } = await run(
      safeRun({ status: "pending", transactionHash: h(3) }, proposal({ status: "superseded", executedTxHash: h(3) })),
    );

    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(5) });
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("an RPC without old state doesn't count as 'no Safe yet'", async () => {
    // Nonce 7 was used in block 2; the RPC only has state from block 4, when the nonce was 9 already.
    chain.safeNonces = [7, 7, 8, 8, 9, 9];
    chain.safeLogs = [log(EXECUTION_SUCCESS, h(99), h(4))];
    const read = publicClient.readContract.getMockImplementation();
    publicClient.readContract.mockImplementation(async (args) => {
      if (Number(args.blockNumber) < 4) throw new ContractFunctionZeroDataError({ functionName: "nonce" });
      // biome-ignore lint/style/noNonNullAssertion: set above
      return read!(args);
    });
    try {
      await expect(findSafeExecution(proposal())).rejects.toThrow();
    } finally {
      // biome-ignore lint/style/noNonNullAssertion: set above
      publicClient.readContract.mockImplementation(read!);
    }
  });

  test.each([
    ["a swap", 1],
    ["a batch", 2],
  ])("a live proposal is executed without building or simulating %s again", async (_name, size) => {
    sendTransaction.mockResolvedValue(h(2));
    const more =
      size > 1
        ? [swap({ id: "swap-2", status: "executing", inputTokens: [makeToken(USDC, 5n, 1, { walletAddress: SAFE })] })]
        : [];
    const { final } = await run(safeRun({}, proposal({ stepIds: ["swap-1", "swap-2"].slice(0, size) }), 1, more));

    expect(final.status).toBe("completed");
    expect(sentTo()).toEqual([SAFE]);
    expect(executeDeloraSwap).not.toHaveBeenCalled();
    expect(buildDeloraCalls).not.toHaveBeenCalled();
  });

  test("our RPC knows the receipt later than the wallet does: the resumed step waits for it", async () => {
    sendTransaction.mockResolvedValue(h(2));
    vi.mocked(waitForTransactionReceipt).mockImplementation(async (client, { hash }) => {
      if ((client as unknown) === publicClient) mine(hash, "success", SAFE);
      return { status: "success", transactionHash: hash, logs: [] } as never;
    });

    const { final } = await run(safeRun({}, proposal()));

    expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(2) });
  });

  test("an N-of-M step left executing without a proposal pauses: it may have reached the service", async () => {
    const { final } = await run(safeRun({}, undefined, 2));

    expectUncertain(final, "swap-1");
    expect(signSafeTx).not.toHaveBeenCalled();
  });

  test("saved by this version, which saves a proposal before posting it, an N-of-M step without one wasn't posted", async () => {
    safeAt(7, 2);
    chain.tokenBalance = 2n ** 128n;
    vi.mocked(proposeSafeTx).mockRejectedValue(new Error("stop here"));
    const record = safeRun({}, undefined, 2);
    const { final } = await run({ ...record, kind: "consolidation", prices: {} });

    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(proposeSafeTx).toHaveBeenCalledTimes(1);
    expect(final.results["swap-1"]?.error?.code).not.toBe("SEND_UNCERTAIN");
  });

  test("a batch shares one attempt and is settled as a whole", async () => {
    const second = swap({ id: "swap-2", inputTokens: [makeToken(USDC, 5n, 1, { walletAddress: SAFE })] });
    sendTransaction.mockResolvedValue(h(1));
    vi.mocked(waitForTransactionReceipt).mockReturnValue(never());
    chain.tokenBalance = 2n ** 128n;
    const closed = await closeTabAfter(
      safeRun({ status: "pending" }, undefined, 1, [second]),
      () => vi.mocked(waitForTransactionReceipt).mock.calls.length === 1,
    );
    expect(closed.plan.map((s) => s.attempt?.sent[0].hash)).toEqual([h(1), h(1)]);
    mine(h(1), "success", SAFE);
    chain.tokenBalance = 0n;

    const { final } = await run(closed);

    expect(final.status).toBe("completed");
    for (const id of ["swap-1", "swap-2"]) {
      expect(final.results[id]).toMatchObject({ status: "success", transactionHash: h(1) });
      expect(final.plan.find((s) => s.id === id)?.attempt).toBeUndefined();
    }
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("an unknown payment is never taken for one that wasn't made", () => {
  const WITHDRAW = { to: USDC, data: "0x2e1a7d4d" as Hex };
  const SWAP = { to: TARGET, data: "0x12345678" as Hex };
  const DEPOSITS = ["0x000a", "0x0089"];
  const sentData = () => sendTransaction.mock.calls.map(([tx]) => tx.data);
  const ok = (hash: Hex) => ({ status: "success", receipts: [{ status: "success", transactionHash: hash, logs: [] }] });

  const SENT = { hash: h(1), isFinalCall: false, maxFeePerGas: GWEI, maxPriorityFeePerGas: 1n };

  /** The next transaction is replaced in the wallet, and the one called `mined` is what the chain has. */
  const replacedBy = (mined: Hex, reason: "repriced" | "cancelled" | "replaced", input: Hex = "0x") =>
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(async (_client, { onReplaced }) => {
      mine(mined);
      chain.latestNonce += 1;
      const transaction = { hash: mined, input, nonce: chain.latestNonce - 1 } as never;
      const transactionReceipt = chain.receipts.get(mined) as never;
      onReplaced?.({ reason, transaction, replacedTransaction: {} as never, transactionReceipt });
      return transactionReceipt;
    });
  /** Presses Retry a few times: it pauses every time and nothing more is sent. */
  const staysPaused = async (state: ConsolidationState, stepId: string) => {
    const before = sendTransaction.mock.calls.length + walletSendCalls.mock.calls.length;
    let final = state;
    for (let i = 0; i < 3; i++) {
      ({ final } = await run(retry(final)));
      expectUncertain(final, stepId);
    }
    expect(sendTransaction.mock.calls.length + walletSendCalls.mock.calls.length).toBe(before);
    return final;
  };
  const exitStep = (overrides: Partial<TransactionStep> = {}) =>
    bridge({ type: "gnosis-bridge", chainId: 100, inputTokens: [makeToken(USDC, 900n, 100)], ...overrides });
  const twoTokens = (overrides: Partial<TransactionStep> = {}) =>
    swap({ inputTokens: [makeToken(DAI, 10n, 1), makeToken(USDC, 10n, 1)], ...overrides });

  beforeEach(() => {
    vi.mocked(getGasRefuelQuote).mockImplementation(async (fromChainId, toChainId) => ({
      provider: "delora",
      fromChainId,
      toChainId,
      depositWei: 5n,
      expectedWei: 5n,
      minDeliveredWei: 4n,
      tx: { to: TARGET, data: `0x${toChainId.toString(16).padStart(4, "0")}`, value: 5n },
    }));
    vi.mocked(executeOmnibridgeBurn).mockImplementation(async (token, _out, sendCalls, hints) => {
      const [hash] = await sendCalls("burn", 100, token.walletAddress, [WITHDRAW, MAIN], "atomic-steps", hints);
      return [hash, 100];
    });
    publicClient.getTransaction.mockImplementation(async () => ({ to: WITHDRAW.to, input: WITHDRAW.data }));
  });

  describe("a normal wallet", () => {
    test("a deposit sped up in the wallet is saved under its mined hash and not paid again", async () => {
      replacedBy(h(9), "repriced");
      sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection()).mockResolvedValueOnce(h(2));
      const first = await run(makeRun([topUp([10, 137]), topUpWait()], { status: "ready" }));
      expect(first.final.plan[0].attempt?.sent[0].hash).toBe(h(9));

      const second = await run(retry(first.final));
      expectUncertain(second.final, "topup-1");
      const { final } = await sendAgain(second.final);

      expect(sentData()).toEqual([...DEPOSITS, DEPOSITS[1]]);
      expect(final.status).toBe("completed");
      expect(final.metadata?.gasRefuels?.map((refuel) => refuel.txHash)).toEqual([h(9), h(2)]);
    });

    test("a withdraw sped up in the wallet is not repeated", async () => {
      replacedBy(h(9), "repriced");
      sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection()).mockResolvedValueOnce(h(2));
      const first = await run(makeRun([exitStep()], { status: "ready" }));
      const second = await run(retry(first.final));
      const { final } = await sendAgain(second.final);

      expect(sentTo()).toEqual([WITHDRAW.to, MAIN.to, MAIN.to]);
      expect(final.status).toBe("completed");
    });

    test.each<[string, () => TransactionStep]>([
      ["the only deposit sent so far", () => topUp([10, 137], { attempt: attempt(5, [h(1), false]) })],
      [
        "the first deposit, with the second asked for",
        () => topUp([10, 137], { attempt: { ...attempt(6), item: 1, earlier: [{ ...SENT, item: 0, nonce: 5 }] } }),
      ],
      [
        "a deposit saved without its nonce",
        () => topUp([10, 137], { attempt: { ...attempt(7), item: 1, earlier: [{ ...SENT, item: 0 }] } }),
      ],
      ["a withdraw", () => exitStep({ attempt: { ...attempt(6), earlier: [{ ...SENT, nonce: 5 }] } })],
      ["the first of two swaps", () => twoTokens({ attempt: { ...attempt(6), earlier: [{ ...SENT, nonce: 5 }] } })],
      ["a swap", () => swap({ attempt: attempt(5, [h(1), true]) })],
      ["a swap sent without a known nonce", () => swap({ attempt: attempt(undefined, [h(1), true]) })],
      [
        "a transaction the wallet was asked to replace",
        () => swap({ attempt: { ...attempt(5, [h(1), true]), open: true } }),
      ],
    ])("sped up while nobody looked, so its hash has no receipt: pauses on every Retry (%s)", async (_name, step) => {
      chain.latestNonce = 6;
      const { final } = await run(makeRun([{ ...step(), status: "executing" }]));
      expectUncertain(final, step().id);

      await staysPaused(final, step().id);
    });

    describe("two reads of the same thing that disagree", () => {
      const paused = async (step: TransactionStep) => {
        chain.latestNonce = 6;
        const { final } = await run(makeRun([{ ...step, status: "executing" }]));
        expectUncertain(final, step.id);
        return retry(final);
      };

      test.each([[[6, 5]], [[6, 6, 5]], [[6, 6, 6, 5]]])("nonce reads %j: pauses, nothing is sent", async (reads) => {
        const state = await paused(swap({ attempt: attempt(5, [h(1), true]) }));
        for (const nonce of reads) publicClient.getTransactionCount.mockResolvedValueOnce(nonce);
        try {
          const { final } = await run(state);
          expectUncertain(final, "swap-1");
        } finally {
          publicClient.getTransactionCount.mockReset().mockImplementation(async () => {
            if (chain.nonceError) throw chain.nonceError;
            return chain.latestNonce;
          });
        }
        expect(sendTransaction).not.toHaveBeenCalled();
      });

      test("the receipt turns up between two reads: settled, not sent again", async () => {
        const state = await paused(swap({ attempt: attempt(5, [h(1), true]) }));
        publicClient.getTransactionReceipt.mockImplementationOnce(async ({ hash }) => {
          mine(hash);
          throw new TransactionReceiptNotFoundError(hash);
        });

        const { final } = await run(state);

        expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
        expect(sendTransaction).not.toHaveBeenCalled();
      });
    });

    test("an Omnibridge deposit whose approval was sped up unseen: Retry sends the deposit", async () => {
      vi.mocked(executeOmnibridgeDeposit).mockImplementation(async (token, out, sendCalls, hints) => {
        const [hash] = await sendCalls("deposit", 1, token.walletAddress, [MAIN], "atomic-steps", hints);
        const delivery = { toAddress: WALLET, tokenAddress: out.token, baselineUnits: "0", minDeliveredUnits: "1" };
        return [hash, { ...delivery, txHash: hash }];
      });
      chain.latestNonce = 6;
      sendTransaction.mockResolvedValueOnce(h(2));
      const deposit = bridge({ type: "gnosis-bridge", outputToken: makeToken(USDC, 900n, 100) });
      const { final } = await run(makeRun([{ ...deposit, status: "executing", attempt: attempt(5, [h(1), false]) }]));
      expectUncertain(final, "bridge-1");

      const second = await sendAgain(final);

      expect(second.final.status).toBe("completed");
      expect(sentTo()).toEqual([MAIN.to]);
    });

    test("a nonce that can't be read doesn't make a missing transaction unpaid", async () => {
      const step = twoTokens({ attempt: { ...attempt(6), earlier: [{ ...SENT, nonce: 5 }] } });
      const { final } = await run(makeRun([{ ...step, status: "executing" }]));
      chain.nonceError = new Error("down");

      await staysPaused(final, "swap-1");
    });

    test("a missing hash whose nonce went to a saved one is settled", async () => {
      chain.latestNonce = 6;
      mine(h(2));
      sendTransaction.mockResolvedValueOnce(h(3));
      const sent = [
        { ...SENT, item: 0 },
        { ...SENT, hash: h(2), item: 0 },
      ];
      const paused = await run(
        makeRun([topUp([10, 137], { status: "executing", attempt: { nonce: 5, startedAt: 1, item: 0, sent } })], {
          metadata: { gasRefuels: [paidRecord(h(2))] },
        }),
      );

      const { final } = await sendAgain(paused.final);

      expect(sentData()).toEqual([DEPOSITS[1]]);
      expect(final.status).toBe("completed");
    });

    test.each<[string, () => TransactionStep, string[]]>([
      ["a swap", () => swap(), [MAIN.data]],
      ["a deposit", () => topUp([10]), [DEPOSITS[0]]],
    ])("cancelled in the wallet: not done, and Retry sends it (%s)", async (_name, step, data) => {
      replacedBy(h(9), "cancelled");
      chain.isOwnUse = true;
      sendTransaction.mockResolvedValueOnce(h(1)).mockResolvedValueOnce(h(2));
      const first = await run(makeRun([step()], { status: "ready" }));
      expect(first.final.status).toBe("paused");
      expect(first.final.results[step().id].transactionHash).toBeUndefined();

      const { final } = await run(retry(first.final));

      expect(final.status).toBe("completed");
      expect(sentData()).toEqual([...data, ...data]);
      expect(sentNonces()).toEqual([5, 6]);
    });

    test.each<[string, "replaced" | "cancelled", Hex]>([
      ["another transaction", "replaced", "0x1234"],
      ["a call to the wallet itself that does something", "cancelled", "0x1234"],
    ])("replaced by %s: pauses on every Retry", async (_name, reason, input) => {
      replacedBy(h(9), reason, input);
      sendTransaction.mockResolvedValueOnce(h(1));
      const { final } = await run(makeRun([swap()], { status: "ready" }));
      expectUncertain(final, "swap-1");

      await staysPaused(final, "swap-1");
    });

    test("our first transaction was mined instead of its replacement: Retry settles it", async () => {
      showAt(5);
      replacedBy(h(1), "replaced", "0x12345678");
      sendTransaction.mockResolvedValueOnce(h(2));
      const asked = await run(makeRun([swap({ status: "executing", attempt: attempt(5, [h(1), true]) })]));
      const first = await sendAgain(asked.final);

      const { final } = await run(retry(first.final));

      expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
      expect(sendTransaction).toHaveBeenCalledTimes(1);
    });

    test.each<[string, TransactionStep["inputTokens"], object[]]>([
      ["one payment fewer", [makeToken(DAI, 10n, 1), makeToken(USDC, 10n, 1)], [SWAP, SWAP]],
      ["as many, for other tokens", [makeToken(USDC, 10n, 1), makeToken(zeroAddress, 10n, 1)], [SWAP, SWAP, SWAP]],
    ])("a new list that isn't the old one pauses: %s", async (_name, inputTokens, calls) => {
      publicClient.getTransaction.mockImplementation(async () => ({ to: SWAP.to, input: SWAP.data }));
      let list: object[] = [SWAP, SWAP, SWAP];
      vi.mocked(executeDeloraSwap).mockImplementation(async (_in, out, sendCalls, hints) => {
        const [transactionHash] = await sendCalls("swap", 1, WALLET, list as never, "atomic-steps", hints);
        return { amount: out.amount, transactionHash };
      });
      sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection()).mockResolvedValue(h(2));
      const first = await run(makeRun([twoTokens()], { status: "ready" }));
      const second = await run(retry(first.final));
      list = calls;
      second.final.plan[0].inputTokens = inputTokens;

      await staysPaused(second.final, "swap-1");
    });

    const failedBefore = (step: TransactionStep): ConsolidationState =>
      makeRun([{ ...step, status: "failed", error: { code: "USER_REJECTED" } as never }], { status: "paused" });

    test.each<[string, () => TransactionStep]>([
      ["two deposits", () => topUp([10, 137])],
      ["a gnosis exit", () => exitStep()],
      ["two tokens", () => twoTokens()],
      ["a hash that isn't found, and no nonce", () => swap({ transactionHash: h(1) })],
    ])(
      "failed in today's version, which didn't save what was paid: pauses on every Retry (%s)",
      async (_name, step) => {
        await staysPaused(failedBefore(step()), step().id);
      },
    );

    test("failed in today's version, and the burn went through another contract: settled", async () => {
      mine(h(1), "success", TARGET, [{ address: tokenMessenger[1], topics: [], data: "0x" }]);
      const { final } = await run(retry(failedBefore(bridge({ transactionHash: h(1) }))));

      expect(final.results["bridge-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    describe("a swap of today's version with only the hash of a confirmed transaction", () => {
      const topic = (address: Address) => padHex(address, { size: 32 });
      const log = (event: string, token: Address, from: Address = WALLET) => ({
        address: token,
        topics: [toEventSelector(`${event}(address,address,uint256)`), topic(from), topic(TARGET)],
        data: padHex("0x1", { size: 32 }),
      });
      const step = (token: Address = DAI) => swap({ transactionHash: h(1), inputTokens: [makeToken(token, 1000n, 1)] });

      /** Nothing was sent after it. */
      const approvalAt4 = () =>
        publicClient.getTransaction.mockImplementation(async () => ({ from: WALLET, nonce: 4, to: DAI }));

      test("it was the approval: Retry swaps", async () => {
        mine(h(1), "success", DAI, [log("Approval", DAI)]);
        approvalAt4();
        sendTransaction.mockResolvedValueOnce(h(2));

        const { final } = await run(retry(failedBefore({ ...step(), retryHints: { nonce: 5, maxFeePerGas: GWEI } })));

        expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(2) });
        expect(sendTransaction).toHaveBeenCalledTimes(1);
      });

      describe("the approval's nonce against the wallet's", () => {
        const approval = (nonce: number | undefined) => {
          mine(h(1), "success", DAI, [log("Approval", DAI)]);
          publicClient.getTransaction.mockImplementation(async () =>
            nonce === undefined ? {} : { from: WALLET, nonce, to: DAI, input: "0x095ea7b3" },
          );
        };
        const failedApproval = () => retry(failedBefore({ ...step(), retryHints: { nonce: 5, maxFeePerGas: GWEI } }));

        test("only the approval used a nonce since: Retry swaps, as before", async () => {
          approval(4);
          chain.latestNonce = 5;
          sendTransaction.mockResolvedValueOnce(h(2));

          const { final } = await run(failedApproval());

          expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(2) });
          expect(sendTransaction).toHaveBeenCalledTimes(1);
        });

        test("the wallet sent more after it, which may be the swap: pauses on every Retry", async () => {
          approval(4);
          chain.latestNonce = 6;

          await staysPaused(failedBefore({ ...step(), retryHints: { nonce: 5, maxFeePerGas: GWEI } }), "swap-1");
        });

        test.each<[string, () => void]>([
          ["the approval can't be read", () => approval(undefined)],
          [
            "the wallet's nonce can't be read",
            () => {
              approval(4);
              chain.nonceError = new Error("rpc down");
            },
          ],
        ])("%s: pauses", async (_name, arrange) => {
          arrange();
          const { final } = await run(failedApproval());
          expectUncertain(final, "swap-1");
          expect(sendTransaction).not.toHaveBeenCalled();
        });
      });

      test("it was the approval, closed during a Retry: pauses, then Retry swaps", async () => {
        mine(h(1), "success", DAI, [log("Approval", DAI)]);
        approvalAt4();
        sendTransaction.mockResolvedValueOnce(h(2));
        const first = await run(makeRun([{ ...step(), status: "executing" }]));
        // That Retry may have asked the wallet for the swap already.
        expectUncertain(first.final, "swap-1");
        expect(sendTransaction).not.toHaveBeenCalled();

        const { final } = await run(retry(first.final));

        expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(2) });
      });

      test.each<[string, Address, unknown[]]>([
        ["the input left the wallet", DAI, [log("Transfer", DAI), log("Approval", DAI)]],
        ["native input, so there was no approval", zeroAddress, [log("Transfer", USDC, TARGET)]],
      ])("%s: settled from both states", async (_name, token, logs) => {
        mine(h(1), "success", TARGET, logs);
        for (const state of [retry(failedBefore(step(token))), makeRun([{ ...step(token), status: "executing" }])]) {
          const { final } = await run(state);
          expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
        }
        expect(sendTransaction).not.toHaveBeenCalled();
      });

      test.each<[string, Address, unknown[]]>([
        ["logs of something else", TARGET, [log("Transfer", USDC, TARGET)]],
        ["an approval of another token", USDC, [log("Approval", USDC)]],
        ["a call to the token without logs", DAI, []],
      ])("neither shows: pauses on every Retry, from both states (%s)", async (_name, to, logs) => {
        mine(h(1), "success", to, logs);
        await staysPaused(failedBefore(step()), "swap-1");
        const { final } = await run(makeRun([{ ...step(), status: "executing" }]));
        expectUncertain(final, "swap-1");
        await staysPaused(final, "swap-1");
      });
    });

    test.each<[string, Partial<TransactionStep>]>([
      ["bridge", {}],
      ["shield", { type: "shield", railgunAddress: "0zk1" }],
    ])("failed in today's version, a receipt without logs that isn't an approval: pauses (%s)", async (_name, step) => {
      mine(h(1), "success", SAFE);
      await staysPaused(failedBefore(bridge({ transactionHash: h(1), ...step })), "bridge-1");
    });

    test("failed before anything was asked: Retry sends", async () => {
      vi.mocked(getGasRefuelQuote).mockRejectedValueOnce(new Error("no quote"));
      const first = await run(makeRun([topUp([10, 137])], { status: "ready" }));
      expect(first.final.status).toBe("paused");
      sendTransaction.mockResolvedValueOnce(h(1)).mockResolvedValueOnce(h(2));

      expect((await run(retry(first.final))).final.status).toBe("completed");
    });
  });

  describe("a smart wallet", () => {
    const sequential = { via: "smart" as const, smartAddress: SMART, atomic: false, batchId: "b1" };
    const inputs = (...tokens: Address[]) =>
      tokens.map((token) => makeToken(token, 10n, 1, { walletAddress: SMART })) as TransactionStep["inputTokens"];
    const oldRecord = (overrides: object) => ({ atomic: false, callIndex: 1, status: "sent", ...overrides });
    const NO_RECEIPTS = { status: "success", receipts: [] };

    test.each<[string, Partial<TransactionStep>]>([
      ["at once", {}],
      ["call by call", { execution: sequential }],
    ])("a bundle that succeeded without receipts isn't a failure (%s)", async (_name, step) => {
      walletSendCalls.mockResolvedValue({ id: "id-1" });
      waitForCallsStatus.mockResolvedValue(NO_RECEIPTS);
      getCallsStatus.mockResolvedValue(NO_RECEIPTS);
      const { final } = await run(makeSmartRun(step));
      expectUncertain(final, "swap-1");
      expect(final.metadata?.smart?.bundles?.b1.status).toBe("sent");

      const paused = await staysPaused(final, "swap-1");

      // The receipt turns up later.
      mine(h(1));
      getCallsStatus.mockResolvedValue(ok(h(1)));
      const settled = await run(retry(paused));
      expect(settled.final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
      expect(walletSendCalls).toHaveBeenCalledTimes(1);
    });

    test("a deposit that succeeded without receipts keeps its refuel record", async () => {
      walletSendCalls.mockResolvedValue({ id: "id-1" });
      waitForCallsStatus.mockResolvedValue(NO_RECEIPTS);
      const state = makeSmartRun({ ...topUp([10]), inputTokens: inputs(zeroAddress) });

      const { final } = await run(state);

      expectUncertain(final, "topup-1");
      expect(final.metadata?.gasRefuels).toMatchObject([{ toChainId: 10 }]);
    });

    test("saved as failed without a hash by today's version: the wallet is asked again first", async () => {
      getCallsStatus.mockResolvedValue(NO_RECEIPTS);
      const paused = await run(makeSmartRun({}, { status: "failed" }));
      expectUncertain(paused.final, "swap-1");
      await staysPaused(paused.final, "swap-1");

      getCallsStatus.mockResolvedValue({ status: "failure", receipts: [] });
      walletSendCalls.mockResolvedValue({ id: "id-2" });
      waitForCallsStatus.mockResolvedValue(ok(h(2)));
      expect((await run(retry(paused.final))).final.status).toBe("completed");
    });

    test.each<[string, Partial<TransactionStep>]>([
      ["a bridge", { type: "bridge", inputTokens: inputs(USDC) }],
      ["a swap of one token", {}],
      ["an Omnibridge deposit", { type: "gnosis-bridge", outputToken: makeToken(USDC, 900n, 100) }],
    ])("saved by today's version, the second call confirmed later: settled (%s)", async (_name, step) => {
      mine(h(1));
      getCallsStatus.mockResolvedValue(ok(h(1)));

      const { final } = await run(makeSmartRun({ execution: sequential, ...step, status: "executing" }, oldRecord({})));

      expect(final.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(1) });
      expect(walletSendCalls).not.toHaveBeenCalled();
    });

    const second = () => swap({ id: "swap-2", status: "executing", inputTokens: inputs(USDC) });
    const both = ["swap-1", "swap-2"];
    test.each<[string, Partial<TransactionStep>, object, TransactionStep[]]>([
      ["second call of two tokens, confirmed", { inputTokens: inputs(DAI, USDC) }, { status: "confirmed" }, []],
      ["second call of two tokens, failed", { inputTokens: inputs(DAI, USDC) }, { status: "failed" }, []],
      ["only call or an approval", {}, { status: "confirmed", callIndex: 0 }, []],
      ["second call of a batch, confirmed", {}, { status: "confirmed", stepIds: both }, [second()]],
      ["second call of a batch, failed", {}, { status: "failed", stepIds: both }, [second()]],
      [
        "first call of a batch of transfers",
        { type: "transfer", inputTokens: inputs(USDC) },
        { status: "confirmed", callIndex: 0, stepIds: both },
        [second()],
      ],
    ])(
      "saved by today's version, can't be told apart: pauses on every Retry (%s)",
      async (_name, step, bundle, more) => {
        mine(h(1));
        const record = oldRecord({ transactionHash: h(1), ...bundle });
        const { final } = await run(
          makeSmartRun({ execution: sequential, ...step, status: "executing" }, record, more),
        );
        expectUncertain(final, "swap-1");

        await staysPaused(final, "swap-1");
      },
    );

    test("call by call, as many payments but for other tokens: pauses", async () => {
      vi.mocked(executeDeloraSwap).mockImplementation(async (_in, out, sendCalls) => {
        const [transactionHash] = await sendCalls("swap", 1, SMART, [SWAP, SWAP], "atomic-steps");
        return { amount: out.amount, transactionHash };
      });
      walletSendCalls.mockResolvedValueOnce({ id: "id-1" }).mockRejectedValueOnce(rejection());
      waitForCallsStatus.mockResolvedValueOnce(ok(h(1)));
      mine(h(1));
      const { final } = await run(makeSmartRun({ execution: sequential, inputTokens: inputs(DAI, USDC) }));
      final.plan[0].inputTokens = inputs(USDC, zeroAddress);

      await staysPaused(final, "swap-1");
    });
  });
});

describe("a run that can't be saved doesn't send", () => {
  /** Runs the plan with storage that refuses the interim saves `refuse` says yes to. Yields are always kept. */
  async function runFull(
    state: ConsolidationState,
    refuse: (s: ConsolidationState) => boolean,
    goOnAnyway?: GoOnAnyway,
  ) {
    const interim: ConsolidationState[] = [];
    let final = state;
    const onInterimState = (s: ConsolidationState) => {
      interim.push(s);
      return !refuse(s);
    };
    for await (const s of executeConsolidationPlan(stored(state), wallet, { onInterimState, goOnAnyway })) final = s;
    return { final: stored(final), interim };
  }
  const full = () => true;
  const expectNotSaved = (state: ConsolidationState, stepId: string) => {
    expect(state.status).toBe("paused");
    expect(state.results[stepId].error).toMatchObject({ code: "RUN_NOT_SAVED", recoverable: true });
  };

  test("a normal wallet isn't asked, the attempt is taken back, and Retry sends", async () => {
    const first = await runFull(makeRun([swap()], { status: "ready" }), full);

    expectNotSaved(first.final, "swap-1");
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(first.interim.map((s) => s.plan[0].attempt)).toEqual([expect.objectContaining({ nonce: 5 }), undefined]);
    expect(first.final.plan[0].attempt).toBeUndefined();

    sendTransaction.mockResolvedValue(h(1));
    const second = await run(retry(first.final));
    expect(second.final.status).toBe("completed");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("a save that fails after the hash came back doesn't stop the step", async () => {
    sendTransaction.mockResolvedValue(h(1));

    const { final } = await runFull(makeRun([swap()], { status: "ready" }), (s) => !!s.plan[0].attempt?.sent.length);

    expect(final.status).toBe("completed");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("full after the approval: its hash is kept, the burn isn't asked for, and Retry sends it", async () => {
    sendTransaction.mockResolvedValueOnce(h(1));
    const first = await runFull(makeRun([bridge()], { status: "ready" }), (s) => s.plan[0].attempt?.nonce === 6);

    expectNotSaved(first.final, "bridge-1");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(first.final.plan[0].attempt).toMatchObject({ nonce: 5, sent: [{ hash: h(1), isFinalCall: false }] });

    sendTransaction.mockResolvedValueOnce(h(2)).mockResolvedValueOnce(h(3));
    const second = await run(retry(first.final));
    expect(second.final.results["bridge-1"]).toMatchObject({ status: "success", transactionHash: h(3) });
  });

  test("full after the first of two deposits: Retry only sends the second, without SEND_UNCERTAIN", async () => {
    sendTransaction.mockResolvedValueOnce(h(1));
    const first = await runFull(
      makeRun([topUp([10, 137]), topUpWait()], { status: "ready" }),
      (s) => s.plan[0].attempt?.item === 1,
    );
    expectNotSaved(first.final, "topup-1");
    expect(first.final.plan[0].attempt).toMatchObject({ sent: [{ hash: h(1), item: 0 }] });

    sendTransaction.mockResolvedValueOnce(h(2));
    const second = await run(retry(first.final));

    expect(second.final.status).toBe("completed");
    expect(sendTransaction).toHaveBeenCalledTimes(2);
    expect(second.final.metadata?.gasRefuels).toMatchObject([
      { toChainId: 10, txHash: h(1) },
      { toChainId: 137, txHash: h(2) },
    ]);
  });

  test("full during a same-nonce replacement: the pending hash stays, and Retry replaces it", async () => {
    showAt(5);
    const pending = makeRun([swap({ status: "executing", attempt: attempt(5, [h(1), true]) })]);
    const asked = await run(pending);
    const first = await runFull(retry(asked.final), full, answerOf(asked.final));
    expectNotSaved(first.final, "swap-1");
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(first.final.plan[0].attempt).toMatchObject({ nonce: 5, sent: [{ hash: h(1) }] });

    sendTransaction.mockResolvedValue(h(2));
    expectUncertain((await run(retry(first.final))).final, "swap-1");
    const second = await sendAgain((await run(retry(first.final))).final);
    expect(second.final.status).toBe("completed");
    expect(sentNonces()).toEqual([5]);
  });

  test("a pending hash whose nonce another transaction used still pauses after RUN_NOT_SAVED", async () => {
    const pending = makeRun([swap({ status: "executing", attempt: attempt(5, [h(1), true]) })]);
    const first = await runFull(pending, full);
    chain.latestNonce = 6; // sped up in the wallet, so h(1) never gets a receipt

    const second = await run(retry(first.final));

    expectUncertain(second.final, "swap-1");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("full when the nonce was too low and the wallet is asked again: nothing unknown stays behind", async () => {
    const tooLow = Object.assign(new Error("nonce too low: address 0x1, tx: 5 state: 6"), { name: "NonceTooLowError" });
    sendTransaction.mockImplementationOnce(async () => {
      chain.latestNonce = 6;
      chain.isOwnUse = true;
      throw tooLow;
    });
    const first = await runFull(makeRun([swap()], { status: "ready" }), (s) => s.plan[0].attempt?.nonce === 6);

    expectNotSaved(first.final, "swap-1");
    expect(first.final.plan[0].attempt).toBeUndefined();

    sendTransaction.mockResolvedValue(h(1));
    const second = await run(retry(first.final));
    expect(second.final.status).toBe("completed");
  });

  test("a smart wallet isn't asked, and Retry sends", async () => {
    const first = await runFull(makeSmartRun({ status: "pending" }), full);
    expectNotSaved(first.final, "swap-1");
    expect(walletSendCalls).not.toHaveBeenCalled();
    expect(first.final.plan[0].attempt).toBeUndefined();

    walletSendCalls.mockResolvedValue({ id: "id-1" });
    waitForCallsStatus.mockResolvedValue({
      status: "success",
      receipts: [{ status: "success", transactionHash: h(1), logs: [] }],
    });
    mine(h(1));
    const second = await run(retry(first.final));
    expect(second.final.status).toBe("completed");
    expect(walletSendCalls).toHaveBeenCalledTimes(1);
  });

  describe("Safe proposals", () => {
    const safeStep = (threshold: number) =>
      swap({
        inputTokens: [makeToken(DAI, 1000n, 1, { walletAddress: SAFE })],
        execution: {
          via: "safe",
          safeAddress: SAFE,
          ownerAddress: WALLET,
          threshold,
          safeVersion: "1.4.1",
          batchId: "b1",
        },
      });
    const proposalOf = (s: ConsolidationState) => s.metadata?.safe?.proposals?.b1;
    const safeInfo = (threshold: number) =>
      vi
        .mocked(readSafeInfo)
        .mockResolvedValue({ address: SAFE, owners: [WALLET, CO_SIGNER], threshold, nonce: 7, version: "1.4.1" });

    test("1-of-1: not executed, the proposal is taken back, and Retry executes", async () => {
      safeInfo(1);
      const first = await runFull(makeRun([safeStep(1)], { status: "ready" }), full);
      expectNotSaved(first.final, "swap-1");
      expect(sendTransaction).not.toHaveBeenCalled();
      expect(proposalOf(first.final)).toBeUndefined();

      sendTransaction.mockResolvedValue(h(1));
      const second = await run(retry(first.final));
      expect(second.final.status).toBe("completed");
      expect(sendTransaction).toHaveBeenCalledTimes(1);
    });

    test("1-of-1: full when the execution itself is saved", async () => {
      safeInfo(1);
      const first = await runFull(makeRun([safeStep(1)], { status: "ready" }), (s) => !!s.plan[0].attempt);
      expectNotSaved(first.final, "swap-1");
      expect(sendTransaction).not.toHaveBeenCalled();

      sendTransaction.mockResolvedValue(h(1));
      const second = await run(retry(first.final));
      expect(second.final.status).toBe("completed");
      expect(sendTransaction).toHaveBeenCalledTimes(1);
    });

    test("2-of-2: not posted, and Retry posts it", async () => {
      safeInfo(2);
      const first = await runFull(makeRun([safeStep(2)], { status: "ready", prices: {} }), full);
      expectNotSaved(first.final, "swap-1");
      expect(proposeSafeTx).not.toHaveBeenCalled();
      expect(proposalOf(first.final)).toBeUndefined();

      vi.mocked(proposeSafeTx).mockRejectedValue(new Error("stop here"));
      await run(retry(first.final));
      expect(proposeSafeTx).toHaveBeenCalledTimes(1);
    });

    test("an earlier proposal is put back when its execution can't be saved", async () => {
      safeInfo(2);
      vi.mocked(getSafeTx).mockResolvedValue(null);
      vi.mocked(proposeSafeTx).mockRejectedValueOnce(new Error("down"));
      const posted = await run(makeRun([safeStep(2)], { status: "ready" }));
      const earlier = proposalOf(posted.final);
      expect(earlier?.status).toBe("proposed");

      const { final } = await runFull(retry(posted.final), full);

      expectNotSaved(final, "swap-1");
      expect(proposeSafeTx).toHaveBeenCalledTimes(1);
      expect(proposalOf(final)).toEqual(earlier);
    });
  });
});

test.each([undefined, "-1", "0", "1.5", 1, "11"])(
  "legacy paid leg with invalid deposit %s cannot increase approval",
  async (amount) => {
    sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection()).mockResolvedValueOnce(h(2));
    const first = await run(makeRun([topUp([10, 137]), topUpWait()], { status: "ready" }));
    const second = await run(retry(first.final));
    const legacy = second.final;
    for (const r of legacy.metadata?.gasRefuels ?? []) r.depositWei = amount as string;
    vi.mocked(getNativeBalance).mockResolvedValue(0n);
    const third = await sendAgain(legacy);
    expect(third.final.plan[0].error?.code).toBe("GAS_FUNDING_REQUIRED");
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  },
);
test("local confirmed send on reload remains paid while the balance is short", async () => {
  const saved = topUp([1], {
    status: "executing",
    attempt: attempt(5, [h(1), true]),
    gasFunding: {
      maxDepositWei: "10",
      expectedWei: "10",
      requiredBalanceWei: "10",
      destinationGasUnits: "5",
      destinationNativeWei: "0",
      sourceGasUnits: "0",
      sourceNativeWei: "0",
      estimatedProviderCostUsd: 0,
      minimumApplied: false,
    },
  });
  mine(h(1));
  chain.latestNonce = 6;
  vi.mocked(getPublicClient).mockReturnValue({ ...publicClient, getGasPrice: async () => 2n } as never);
  vi.mocked(getNativeBalance).mockResolvedValue(10n);
  const first = await run(makeRun([saved]));
  expect(first.final.plan[0].error?.code).toBe("GAS_FUNDING_REQUIRED");
  vi.mocked(getNativeBalance).mockResolvedValue(20n);
  expect((await run(retry(first.final))).final.status).toBe("completed");
  expect(sendTransaction).not.toHaveBeenCalled();
});

test("manual legacy funding checks the full requirement even when the balance exceeds the gap", async () => {
  sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection());
  const first = await run(makeRun([topUp([10, 137]), topUpWait()], { status: "ready" }));
  const second = await run(retry(first.final));
  const legacy = second.final;
  for (const r of legacy.metadata?.gasRefuels ?? []) delete r.depositWei;
  legacy.plan.push(
    swap({
      chainId: 137,
      inputTokens: [makeToken(zeroAddress, 80n, 137)],
      estimatedGas: { gasUnits: 10n, maxFeePerGas: 1n, gasCostWei: 10n, nativeSymbol: "POL" },
    }),
  );
  vi.mocked(getPublicClient).mockReturnValue({ ...publicClient, getGasPrice: async () => 1n } as never);
  vi.mocked(getNativeBalance).mockResolvedValue(90n);
  const third = await sendAgain(legacy);
  expect(third.final.plan[0].error?.code).toBe("GAS_FUNDING_REQUIRED");
  expect(sendTransaction).toHaveBeenCalledTimes(2);
});
test("a paid deposit whose hash the wallet never gave: its cost is read from the chain, and the rest is still sent", async () => {
  sendTransaction.mockResolvedValueOnce(h(1)).mockRejectedValueOnce(rejection()).mockResolvedValueOnce(h(2));
  const first = await run(makeRun([topUp([10, 137]), topUpWait()], { status: "ready" }));
  const { final: unpriced } = await run(retry(first.final));
  const depositWei = BigInt(unpriced.metadata?.gasRefuels?.[0]?.depositWei as string);
  for (const refuel of unpriced.metadata?.gasRefuels ?? []) delete refuel.depositWei;
  publicClient.getTransaction.mockImplementation(async () => ({
    from: first.final.plan[0].inputTokens[0].walletAddress,
    to: TARGET,
    input: "0x",
    value: depositWei,
  }));

  const { final } = await sendAgain(unpriced);

  expect(final.status).toBe("completed");
  expect(sendTransaction).toHaveBeenCalledTimes(3);
});
test("a reduced local deposit keeps its actual amount after a reload", async () => {
  const ready = topUp([1], {
    gasFunding: {
      maxDepositWei: "10",
      expectedWei: "10",
      requiredBalanceWei: "10",
      destinationGasUnits: "5",
      destinationNativeWei: "0",
      sourceGasUnits: "0",
      sourceNativeWei: "0",
      estimatedProviderCostUsd: 0,
      minimumApplied: false,
    },
    gasTopUpDestinations: [{ chainId: 1, address: TARGET, amountWei: "10" }],
  });
  vi.mocked(getPublicClient).mockReturnValue({ ...publicClient, getGasPrice: async () => 1n } as never);
  vi.mocked(getNativeBalance).mockImplementation(async (_chain, a) => (a === TARGET ? 3n : 10n ** 18n));
  sendTransaction.mockResolvedValueOnce(h(1));
  vi.mocked(waitForTransactionReceipt).mockRejectedValueOnce(new Error("Timed out while waiting"));
  const first = await run(makeRun([ready], { status: "ready" }));
  expect(sendTransaction).toHaveBeenCalledWith(expect.objectContaining({ value: 7n }));
  mine(h(1));
  chain.latestNonce = 6;
  vi.mocked(getNativeBalance).mockResolvedValue(10n);
  const { final } = await run(retry(first.final));
  expect(final.results[ready.id].actualOutput?.amount).toBe(7n);
  expect(final.plan[0].gasFunding?.maxDepositWei).toBe("10");
  expect(sendTransaction).toHaveBeenCalledOnce();
});
