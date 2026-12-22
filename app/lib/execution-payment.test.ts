import { parse, stringify } from "superjson";
import {
  type Account,
  type Address,
  type Chain,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  type HttpTransport,
  pad,
  parseAbi,
  toEventSelector,
  type WalletClient,
  zeroAddress,
} from "viem";
import { entryPoint07Address } from "viem/account-abstraction";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { answerOf } from "~/hooks/use-consolidation-execution";
import { makeToken, WALLET } from "../../test/test-helpers";
import type { GoOnAnyway } from "./open-sends";
import { forgetUnsavedSends } from "./open-sends";
import { withSendAgain } from "./payment-topup";
import type { ConsolidationState, SendAttempt, TransactionStep } from "./types";

// The executor with `./send-calls` real, as in execution-resume.test.ts: what counts is what the wallet is asked to send.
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
vi.mock("./gas-estimation", async () => {
  const actual = await vi.importActual<typeof import("./gas-estimation")>("./gas-estimation");
  return { ...actual, fetchMaxFeePerGas: vi.fn(), fetchFastFees: vi.fn() };
});

import { estimateGas, getTransactionCount, waitForTransactionReceipt } from "viem/actions";
import { storeConsolidation } from "./consolidation-store";
import { executeDeloraSwap, getSwapQuote } from "./delora";
import { checkPayment, executeConsolidationPlan, shouldSkipStep, verifyPayment } from "./execution";
import { getNativeBalance } from "./gas";
import { buildStepGasEstimate, fetchFastFees, fetchMaxFeePerGas } from "./gas-estimation";
import { getPublicClient } from "./public-client";

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F" as Address;
const OTHER_TOKEN = "0xdAC17F958D2ee523a2206206994597C13D831ec7" as Address;
const RECIPIENT = "0x9e21aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab7d4" as Address;
const SOMEONE = "0x7777777777777777777777777777777777777777" as Address;
const SMART = "0x4444444444444444444444444444444444444444" as Address;
const SAFE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const ROUTER = "0x5555555555555555555555555555555555555555" as Address;
const HANDLE_OPS_V07 = parseAbi([
  "function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)",
]);
const ACCOUNT = parseAbi([
  "function execute(address dest, uint256 value, bytes func)",
  "function executeBatch((address target, uint256 value, bytes data)[] calls)",
]);
const EXEC_TRANSACTION = parseAbi([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
]);
const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const GWEI = 1_000_000_000n;
const ETH = 10n ** 18n;
const FEE = 21_000n * GWEI;
const STARTED = 1_700_000_000_000;

class TransactionReceiptNotFoundError extends Error {
  override name = "TransactionReceiptNotFoundError";
}
class TransactionNotFoundError extends Error {
  override name = "TransactionNotFoundError";
}

interface Receipt {
  status: string;
  to: Address;
  from: Address;
  logs: unknown[];
  transactionHash: Hex;
  blockNumber: bigint;
}

/** The chain as the app reads it. */
let chain: {
  receipts: Map<string, Receipt>;
  txs: Map<string, { from: Address; to: Address; value: bigint; input?: Hex }>;
  /** Known to the network, not mined yet. */
  pending: Set<string>;
  latestNonce: number;
  receiptError?: Error;
  tokenBalances: Record<string, bigint>;
  native: bigint;
  /** The recipient's native balance per block, for payments from a smart wallet or Safe. */
  recipientAt: Record<string, bigint>;
  blockTime: bigint;
};
const mine = (hash: Hex, status = "success", logs: unknown[] = []) => {
  chain.pending.delete(hash);
  chain.receipts.set(hash, { status, to: ROUTER, from: WALLET, logs, transactionHash: hash, blockNumber: 100n });
};

const publicClient = {
  readContract: vi.fn(
    async ({ address }: { address: Address }) => chain.tokenBalances[address.toLowerCase()] ?? 2n ** 128n,
  ),
  getTransactionReceipt: vi.fn(async ({ hash }: { hash: Hex }) => {
    if (chain.receiptError) throw chain.receiptError;
    const receipt = chain.receipts.get(hash);
    if (!receipt) throw new TransactionReceiptNotFoundError(hash);
    return receipt;
  }),
  getTransactionCount: vi.fn(async () => chain.latestNonce),
  getTransaction: vi.fn(async ({ hash }: { hash: Hex }) => {
    const mined = chain.receipts.get(hash);
    if (mined) return { hash, blockNumber: mined.blockNumber, value: 0n, ...chain.txs.get(hash) };
    if (chain.pending.has(hash)) return { hash, blockNumber: null, value: 0n };
    throw new TransactionNotFoundError(hash);
  }),
  getBalance: vi.fn(async ({ address, blockNumber }: { address: Address; blockNumber?: bigint }) => {
    if (blockNumber !== undefined && address.toLowerCase() === RECIPIENT.toLowerCase()) {
      const balance = chain.recipientAt[blockNumber.toString()];
      if (balance === undefined) throw new Error("missing trie node");
      return balance;
    }
    return chain.native;
  }),
  getBlock: vi.fn(async () => ({ timestamp: chain.blockTime })),
  estimateGas: vi.fn(),
  simulateCalls: vi.fn(),
};

const sendTransaction = vi.fn();
const walletSendCalls = vi.fn();
const wallet = {
  account: { address: WALLET } as Account,
  chain: { id: 1 } as Chain,
  switchChain: vi.fn(),
  addChain: vi.fn(),
  sendTransaction,
  sendCalls: walletSendCalls,
  getCallsStatus: vi.fn(),
  waitForCallsStatus: vi.fn(),
} as unknown as WalletClient<HttpTransport, Chain, Account>;

const MAIN = { to: ROUTER, data: "0x12345678" as Hex };
const ESTIMATE = { gasUnits: 21_000n, maxFeePerGas: GWEI, gasCostWei: FEE, nativeSymbol: "ETH" };

const swap = (overrides: Partial<TransactionStep> = {}): TransactionStep => ({
  id: "swap-1",
  type: "swap",
  status: "pending",
  chainId: 1,
  inputTokens: [makeToken(DAI, 1000n * ETH, 1, { symbol: "DAI", decimals: 18 })],
  outputToken: makeToken(USDC, 1000_000000n, 1),
  ...overrides,
});
/** Pays 2,000 USDC: 1,500 that were in the wallet, and what the swap brings (planned 1,000). */
const pay = (overrides: Partial<TransactionStep> = {}): TransactionStep => ({
  id: "pay",
  type: "transfer",
  status: "pending",
  chainId: 1,
  inputTokens: [makeToken(USDC, 1500_000000n, 1), makeToken(USDC, 1000_000000n, 1, { provenance: "swap-1" })],
  outputToken: makeToken(USDC, 2000_000000n, 1, { walletAddress: RECIPIENT, provenance: "pay" }),
  exactAmount: 2000_000000n,
  ...overrides,
});
const eth = (amount: bigint, options: { provenance?: string; walletAddress?: Address } = {}) =>
  makeToken(zeroAddress, amount, 1, { symbol: "ETH", decimals: 18, ...options });
/** Pays 1 ETH from the ETH it is given. */
const payEth = (inputs: TransactionStep["inputTokens"], overrides: Partial<TransactionStep> = {}): TransactionStep =>
  pay({
    inputTokens: inputs,
    outputToken: eth(ETH, { walletAddress: RECIPIENT, provenance: "pay" }),
    exactAmount: ETH,
    estimatedGas: ESTIMATE,
    ...overrides,
  });

const attempt = (nonce: number | undefined, ...sent: Hex[]): SendAttempt => ({
  ...(nonce === undefined ? {} : { nonce }),
  startedAt: 1,
  sent: sent.map((hash) => ({ hash, isFinalCall: true, maxFeePerGas: GWEI, maxPriorityFeePerGas: 1n })),
});

const makeRun = (plan: TransactionStep[], overrides: Partial<ConsolidationState> = {}): ConsolidationState => {
  const payment = plan.find((step) => step.exactAmount !== undefined);
  return {
    id: "run-1",
    plan,
    currentStepIndex: 0,
    status: "ready",
    results: {},
    sourceTokens: [],
    destinationToken: makeToken(payment?.outputToken.token ?? USDC, 0n, 1),
    kind: "payment",
    ...(payment ? { payment: { recipient: RECIPIENT, amount: payment.exactAmount as bigint } } : {}),
    createdAt: STARTED,
    updatedAt: STARTED,
    ...overrides,
  };
};

const stored = (state: ConsolidationState): ConsolidationState => parse(stringify(state));

async function run(state: ConsolidationState, goOnAnyway?: GoOnAnyway) {
  let final = state;
  for await (const s of executeConsolidationPlan(stored(state), wallet, { onInterimState: () => true, goOnAnyway }))
    final = s;
  return stored(final);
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

/** What the wallet was asked to send to the recipient: the decoded ERC-20 transfers, or the value of native sends. */
function paid(): { to: Address; amount: bigint }[] {
  return sendTransaction.mock.calls.flatMap(([tx]) => {
    if (tx.to.toLowerCase() === RECIPIENT.toLowerCase()) return [{ to: RECIPIENT, amount: tx.value as bigint }];
    if (tx.to.toLowerCase() !== USDC.toLowerCase()) return [];
    const { args } = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    return [{ to: (args[0] as Address).toLowerCase() as Address, amount: args[1] as bigint }];
  });
}

const expectPaused = (state: ConsolidationState, code: string) => {
  expect(state.status).toBe("paused");
  expect(state.results.pay).toMatchObject({ status: "failed", error: { code } });
  expect(state.plan.find((step) => step.id === "pay")?.status).toBe("failed");
};

let swapOutput: bigint;
let quoted: bigint;
let hashes: number;

beforeEach(() => {
  localStorage.clear();
  forgetUnsavedSends();
  vi.clearAllMocks();
  localStorage.clear();
  for (const mock of [sendTransaction, walletSendCalls]) mock.mockReset();
  chain = {
    receipts: new Map(),
    txs: new Map(),
    pending: new Set(),
    latestNonce: 5,
    tokenBalances: {},
    native: 10n * ETH,
    recipientAt: {},
    blockTime: BigInt(STARTED / 1000 + 60),
  };
  swapOutput = 1000_000000n;
  quoted = 1000_000000n;
  hashes = 0;
  vi.mocked(getPublicClient).mockReturnValue(publicClient as never);
  vi.mocked(getNativeBalance).mockImplementation(async () => chain.native);
  vi.mocked(fetchMaxFeePerGas).mockResolvedValue(GWEI);
  vi.mocked(fetchFastFees).mockResolvedValue({
    maxFeePerGas: GWEI,
    maxPriorityFeePerGas: 1n,
    minViableFeePerGas: GWEI / 2n,
  } as never);
  vi.mocked(estimateGas).mockResolvedValue(21_000n);
  vi.mocked(getTransactionCount).mockImplementation(async () => chain.latestNonce);
  vi.mocked(waitForTransactionReceipt)
    .mockReset()
    .mockImplementation(async (_client, { hash }) => {
      mine(hash);
      chain.latestNonce += 1;
      return chain.receipts.get(hash) as never;
    });
  sendTransaction.mockImplementation(async () => h(++hashes));
  // A fresh quote gives what was planned, so there is no drift.
  vi.mocked(getSwapQuote).mockImplementation(async (_in, out) => ({ ...out, amount: quoted }));
  vi.mocked(executeDeloraSwap)
    .mockReset()
    .mockImplementation(async (tokens, _out, sendCalls, hints) => {
      const [transactionHash] = await sendCalls("swap", 1, tokens[0].walletAddress, [MAIN], "atomic-steps", hints);
      return { amount: swapOutput, transactionHash };
    });
});

describe("the payment sends its fixed amount", () => {
  test("sends exactly the amount when more arrived", async () => {
    swapOutput = 1100_000000n; // 2,600 USDC gathered

    const final = await run(makeRun([swap(), pay()]));

    expect(final.status).toBe("completed");
    expect(paid()).toEqual([{ to: RECIPIENT, amount: 2000_000000n }]);
    expect(final.results.pay.actualOutput?.amount).toBe(2000_000000n);
  });

  test("sends exactly the amount after an earlier step brought more or less than planned", async () => {
    for (const brought of [600_000000n, 1400_000000n]) {
      localStorage.clear(); // the same run from the start
      sendTransaction.mockClear();
      swapOutput = brought;

      const final = await run(makeRun([swap(), pay()]));

      expect(final.status).toBe("completed");
      expect(paid()).toEqual([{ to: RECIPIENT, amount: 2000_000000n }]);
      // The plan follows what arrived, but the payment keeps its amount.
      expect(final.plan[1].outputToken.amount).toBe(2000_000000n);
    }
  });

  test("too little arrived: PAYMENT_SHORTFALL, paused, nothing sent", async () => {
    swapOutput = 400_000000n; // 1,900 USDC gathered
    chain.tokenBalances[USDC.toLowerCase()] = 1900_000000n;

    const final = await run(makeRun([swap(), pay()]));

    expectPaused(final, "PAYMENT_SHORTFALL");
    expect(final.results.pay.error?.missing).toBe(100_000000n);
    expect(final.results.pay.error?.recoverable).toBe(true);
    expect(paid()).toEqual([]);
    expect(final.payment?.outcome).toBeUndefined();
  });

  test("every earlier step skipped: paused as short, never auto-skipped", async () => {
    const payment = pay({ inputTokens: [makeToken(USDC, 2000_000000n, 1, { provenance: "swap-1" })] });
    const results = { "swap-1": { stepId: "swap-1", status: "skipped" as const, chainId: 1 } };
    expect(shouldSkipStep(payment, results)).toBe(false);

    const final = await run(
      makeRun([swap({ status: "skipped" }), payment], { results, currentStepIndex: 1, status: "paused" }),
    );

    expectPaused(final, "PAYMENT_SHORTFALL");
    expect(final.results.pay.error?.missing).toBe(2000_000000n);
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("other money in the wallet isn't used to fill a shortfall", async () => {
    swapOutput = 499_000000n; // 1,999 USDC gathered, while the wallet holds plenty more
    chain.tokenBalances[USDC.toLowerCase()] = 50_000_000000n;

    const final = await run(makeRun([swap(), pay()]));

    expectPaused(final, "PAYMENT_SHORTFALL");
    expect(final.results.pay.error?.missing).toBe(1_000000n);
    expect(paid()).toEqual([]);
  });

  test("ETH payment: never reduced to fit the fee", async () => {
    // 1.1 ETH gathered, and the balance can pay 1 ETH and its fee: exactly 1 ETH goes out.
    chain.native = 1_100_000_000_000_000_000n;
    const covered = await run(makeRun([payEth([eth(1_100_000_000_000_000_000n)])]));
    expect(covered.status).toBe("completed");
    expect(paid()).toEqual([{ to: RECIPIENT, amount: ETH }]);

    // The balance can't pay 1 ETH and the fee: nothing goes out, and the amount isn't cut down to fit.
    sendTransaction.mockClear();
    chain.native = ETH + 10_000n * GWEI;
    const short = await run(makeRun([payEth([eth(1_100_000_000_000_000_000n)])]));
    expectPaused(short, "PAYMENT_SHORTFALL");
    expect(short.results.pay.error?.missing).toBe(FEE - 10_000n * GWEI);
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("ETH payment: gas spent earlier by that wallet doesn't block a covered payment", async () => {
    // 1.1 ETH was planned in; earlier steps of this wallet spent 0.05 ETH on gas. 1 ETH + fee is still there.
    chain.native = 1_050_000_000_000_000_000n;

    const final = await run(makeRun([payEth([eth(1_100_000_000_000_000_000n)])]));

    expect(final.status).toBe("completed");
    expect(paid()).toEqual([{ to: RECIPIENT, amount: ETH }]);
  });

  test("ETH payment: a swap that may have brought too little pauses, also when the wallet has other ETH", async () => {
    // The swap reports its quote, 1.004 ETH; what surely arrived is 0.5% less: 0.99898 ETH.
    const intoEth = swap({
      inputTokens: [makeToken(USDC, 3000_000000n, 1)],
      outputToken: eth(1_004_000_000_000_000_000n),
    });
    swapOutput = 1_004_000_000_000_000_000n;
    quoted = swapOutput;
    chain.native = 5n * ETH;

    const final = await run(makeRun([intoEth, payEth([eth(1_004_000_000_000_000_000n, { provenance: "swap-1" })])]));

    expectPaused(final, "PAYMENT_SHORTFALL");
    expect(final.results["swap-1"].status).toBe("success");
    expect(final.results.pay.error?.missing).toBe(ETH + FEE - 998_980_000_000_000_000n);
    expect(paid()).toEqual([]);
  });

  test("gas estimate uses the exact amount", async () => {
    publicClient.simulateCalls.mockRejectedValue(new Error("method eth_simulateV1 not supported"));
    publicClient.estimateGas.mockResolvedValue(30_000n);

    await buildStepGasEstimate(pay({ inputTokens: [makeToken(USDC, 2500_000000n, 1)] }), GWEI, "ETH");
    const simulated = publicClient.simulateCalls.mock.calls[0][0].calls[0];
    expect(decodeFunctionData({ abi: erc20Abi, data: simulated.data }).args[1]).toBe(2000_000000n);
    const estimated = publicClient.estimateGas.mock.calls[0][0];
    expect(decodeFunctionData({ abi: erc20Abi, data: estimated.data }).args[1]).toBe(2000_000000n);

    publicClient.simulateCalls.mockClear();
    publicClient.estimateGas.mockClear();
    await buildStepGasEstimate(payEth([eth(1_100_000_000_000_000_000n)]), GWEI, "ETH");
    expect(publicClient.simulateCalls.mock.calls[0][0].calls[0].value).toBe(ETH);
    expect(publicClient.estimateGas.mock.calls[0][0].value).toBe(ETH);
  });

  test("success sets payment.outcome to 'paid'", async () => {
    const final = await run(makeRun([swap(), pay()]));

    expect(final.status).toBe("completed");
    expect(final.payment).toEqual({ recipient: RECIPIENT, amount: 2000_000000n, outcome: "paid" });
  });
});

describe("the payment is never sent twice", () => {
  const executingPay = (a: SendAttempt | undefined) =>
    makeRun([pay({ status: "executing", attempt: a, inputTokens: [makeToken(USDC, 2000_000000n, 1)] })], {
      status: "executing",
    });

  test("resume with a confirmed hash: done, not sent again", async () => {
    mine(h(1));

    const final = await run(executingPay(attempt(5, h(1))));

    expect(final.status).toBe("completed");
    expect(final.results.pay).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(final.payment?.outcome).toBe("paid");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("resume with an unknown or missing hash: PAYMENT_UNCERTAIN, not sent", async () => {
    // A hash the network doesn't know, at a nonce that is still free: another step would be sent again there.
    const unknown = await run(executingPay(attempt(5, h(1))));
    expectPaused(unknown, "PAYMENT_UNCERTAIN");
    // The wallet was asked and gave no hash.
    const missing = await run(executingPay(attempt(5)));
    expectPaused(missing, "PAYMENT_UNCERTAIN");

    // Retry is no answer to the question either.
    expectPaused(await run(retry(unknown)), "PAYMENT_UNCERTAIN");
    expectPaused(await run(retry(missing)), "PAYMENT_UNCERTAIN");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("a payment that timed out with the app open: Retry gives PAYMENT_UNCERTAIN, not a resend", async () => {
    vi.mocked(waitForTransactionReceipt).mockRejectedValueOnce(new Error("Timed out while waiting"));
    const first = await run(makeRun([pay({ inputTokens: [makeToken(USDC, 2000_000000n, 1)] })]));
    expect(first.results.pay).toMatchObject({ status: "failed", error: { code: "TIMEOUT" } });

    const second = await run(retry(first));

    expectPaused(second, "PAYMENT_UNCERTAIN");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expectPaused(await run(retry(second)), "PAYMENT_UNCERTAIN");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("a payment saved as executing without an attempt or hash was never asked for: resume sends it, once", async () => {
    // Its attempt is saved before the wallet is asked, so this is a tab that closed before that.
    const final = await run(executingPay(undefined));

    expect(final.status).toBe("completed");
    expect(paid()).toEqual([{ to: RECIPIENT, amount: 2000_000000n }]);
    // A Retry after a failure there sends once more only because nothing went out: the wallet refused.
    localStorage.clear(); // the same run from the start
    sendTransaction.mockClear();
    sendTransaction.mockRejectedValueOnce(Object.assign(new Error("User rejected the request."), { code: 4001 }));
    const rejected = await run(executingPay(undefined));
    expectPaused(rejected, "USER_REJECTED");
    expect(rejected.plan[0].attempt).toBeUndefined();
    const retried = await run(retry(rejected));
    expect(retried.status).toBe("completed");
    expect(paid()).toEqual([
      { to: RECIPIENT, amount: 2000_000000n },
      { to: RECIPIENT, amount: 2000_000000n },
    ]);
    expect(sendTransaction).toHaveBeenCalledTimes(2); // the refused request and the one that went out
  });

  test("sent again at the first try's nonce: the wallet is asked at that nonce, and a short balance then is uncertain", async () => {
    const again = (balance: bigint) => {
      chain.tokenBalances[USDC.toLowerCase()] = balance;
      return makeRun(
        [
          pay({
            inputTokens: [makeToken(USDC, 2000_000000n, 1)],
            retryHints: { nonce: 4, maxFeePerGas: GWEI, maxPriorityFeePerGas: 1n },
          }),
        ],
        {
          payment: {
            recipient: RECIPIENT,
            amount: 2000_000000n,
            earlierTries: [{ at: 1, hashes: [h(7)], sameNonce: true }],
          },
        },
      );
    };

    // Nonce 4 is used by now, maybe by the first try.
    expectPaused(await run(again(2000_000000n)), "PAYMENT_UNCERTAIN");
    expect(sendTransaction).not.toHaveBeenCalled();

    chain.latestNonce = 4;
    localStorage.clear();
    const shown = publicClient.getTransaction.getMockImplementation() as typeof publicClient.getTransaction;
    publicClient.getTransaction.mockImplementation(async () => ({ nonce: 4, blockNumber: null }) as never); // a node shows it
    const asked = await run(again(2000_000000n));
    expectPaused(asked, "PAYMENT_UNCERTAIN");
    const sent = await run(withSendAgain(asked) as ConsolidationState, answerOf(asked));
    expect(sent.status).toBe("completed");
    expect(sendTransaction).toHaveBeenCalledWith(expect.objectContaining({ nonce: 4 }));
    publicClient.getTransaction.mockImplementation(shown);

    // The money is gone: the first try may have taken it. That is no shortfall to fill with more.
    sendTransaction.mockClear();
    const short = await run(again(0n));
    expectPaused(short, "PAYMENT_UNCERTAIN");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("a smart wallet's payment saved as executing without an attempt or bundle was never asked for: resume asks once", async () => {
    walletSendCalls.mockRejectedValue(Object.assign(new Error("User rejected the request."), { code: 4001 }));
    const state = makeRun(
      [
        pay({
          status: "executing",
          inputTokens: [makeToken(USDC, 2000_000000n, 1, { walletAddress: SMART })],
          execution: { via: "smart", smartAddress: SMART, atomic: true, batchId: "pay" },
        }),
      ],
      {
        status: "executing",
        accounts: {
          [SMART]: {
            kind: "smart",
            address: SMART,
            deployments: { 1: { chainId: 1, atomic: "supported" } },
            fetchedAt: 0,
          },
        },
      },
    );

    const final = await run(state);

    expect(final.results.pay.error?.code).not.toBe("PAYMENT_UNCERTAIN");
    expect(walletSendCalls).toHaveBeenCalledTimes(1);
  });

  test("a payment asked for from a normal wallet that is a smart wallet by now: pauses, and sends nothing", async () => {
    const accounts = {
      [WALLET]: {
        kind: "smart" as const,
        address: WALLET,
        deployments: { 1: { chainId: 1, atomic: "supported" as const } },
        fetchedAt: 0,
      },
    };
    for (const sent of [attempt(5, h(1)), { startedAt: 1, nonce: 5, sent: [] }]) {
      const paused = await run({ ...executingPay(sent), accounts } as ConsolidationState);
      expectPaused(paused, "PAYMENT_UNCERTAIN");
      expectPaused(await run(retry(paused)), "PAYMENT_UNCERTAIN");
    }
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(walletSendCalls).not.toHaveBeenCalled();
  });

  test("a pending payment the network knows is waited for, not sent", async () => {
    chain.pending.add(h(1));

    const final = await run(executingPay(attempt(5, h(1))));

    expect(waitForTransactionReceipt).toHaveBeenCalledWith(publicClient, expect.objectContaining({ hash: h(1) }));
    expect(final.status).toBe("completed");
    expect(final.results.pay).toMatchObject({ status: "success", transactionHash: h(1) });
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("a smart wallet's payment that the wallet was asked for without an answer: PAYMENT_UNCERTAIN, also on Retry", async () => {
    const smartPay = pay({
      status: "executing",
      attempt: { startedAt: 1, sent: [] },
      inputTokens: [makeToken(USDC, 2000_000000n, 1, { walletAddress: SMART })],
      execution: { via: "smart", smartAddress: SMART, atomic: true, batchId: "pay" },
    });
    const state = makeRun([smartPay], {
      status: "executing",
      accounts: {
        [SMART]: {
          kind: "smart",
          address: SMART,
          deployments: { 1: { chainId: 1, atomic: "supported" } },
          fetchedAt: 0,
        },
      },
    });

    const paused = await run(state);
    expectPaused(paused, "PAYMENT_UNCERTAIN");
    expectPaused(await run(retry(paused)), "PAYMENT_UNCERTAIN");
    expect(walletSendCalls).not.toHaveBeenCalled();
  });
});

describe("verifyPayment", () => {
  const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
  const transferLog = (token: Address, from: Address, to: Address, amount: bigint) => ({
    address: token,
    topics: [TRANSFER, pad(from), pad(to)],
    data: encodeAbiParameters([{ type: "uint256" }], [amount]),
  });
  const usdcPayment = () => makeRun([pay({ inputTokens: [makeToken(USDC, 2000_000000n, 1)] })]);
  const withTransfer = (log: ReturnType<typeof transferLog>, status = "success") => {
    mine(h(9), status, [log]);
    chain.txs.set(h(9), { from: WALLET, to: USDC, value: 0n });
  };

  test("verifyPayment: true only for this token, recipient and amount in a successful transaction", async () => {
    withTransfer(transferLog(USDC, WALLET, RECIPIENT, 2000_000000n));
    expect(await verifyPayment(usdcPayment(), h(9))).toBe(true);

    for (const log of [
      transferLog(OTHER_TOKEN, WALLET, RECIPIENT, 2000_000000n),
      transferLog(USDC, WALLET, SOMEONE, 2000_000000n),
      transferLog(USDC, WALLET, RECIPIENT, 1999_000000n),
      transferLog(USDC, SOMEONE, RECIPIENT, 2000_000000n),
    ]) {
      withTransfer(log);
      expect(await verifyPayment(usdcPayment(), h(9))).toBe(false);
    }
    withTransfer(transferLog(USDC, WALLET, RECIPIENT, 2000_000000n), "reverted");
    expect(await verifyPayment(usdcPayment(), h(9))).toBe(false);

    // Native: the transaction itself pays.
    const ethPayment = makeRun([payEth([eth(ETH)])]);
    mine(h(8));
    chain.txs.set(h(8), { from: WALLET, to: RECIPIENT, value: ETH });
    expect(await verifyPayment(ethPayment, h(8))).toBe(true);
    chain.txs.set(h(8), { from: WALLET, to: RECIPIENT, value: ETH - 1n });
    expect(await verifyPayment(ethPayment, h(8))).toBe(false);

    // When the RPC can't tell.
    chain.receiptError = new Error("rate limited");
    expect(await verifyPayment(usdcPayment(), h(9))).toBe(false);
    expect(await checkPayment(usdcPayment(), h(9))).toEqual({
      ok: false,
      reason: "We couldn't check this transaction.",
    });
    chain.receiptError = undefined;
    expect(await checkPayment(usdcPayment(), h(7))).toEqual({
      ok: false,
      reason: "We couldn't check this transaction.",
    });
  });

  test("verifyPayment: an ETH payment from a smart wallet or Safe is read from its calldata", async () => {
    const userOp = (sender: Address, success: boolean) => ({
      address: entryPoint07Address,
      topics: [
        toEventSelector("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)"),
        h(1),
        pad(sender),
        pad(zeroAddress),
      ],
      data: encodeAbiParameters(
        [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
        [0n, success, 1n, 1n],
      ),
    });
    const handleOps = (sender: Address, callData: Hex) =>
      encodeFunctionData({
        abi: HANDLE_OPS_V07,
        args: [
          [
            {
              sender,
              nonce: 0n,
              initCode: "0x",
              callData,
              accountGasLimits: h(0),
              preVerificationGas: 0n,
              gasFees: h(0),
              paymasterAndData: "0x",
              signature: "0x",
            },
          ],
          SOMEONE,
        ],
      });
    const execute = (to: Address, value: bigint, data: Hex = "0x") =>
      encodeFunctionData({ abi: ACCOUNT, functionName: "execute", args: [to, value, data] });
    const smart = makeRun([payEth([eth(ETH, { walletAddress: SMART })])], {
      accounts: {
        [SMART]: {
          kind: "smart",
          address: SMART,
          deployments: { 1: { chainId: 1, atomic: "supported" } },
          fetchedAt: 0,
        },
      },
    });
    const viaEntryPoint = (input: Hex, logs: unknown[]) => {
      mine(h(9), "success", logs);
      chain.txs.set(h(9), { from: SOMEONE, to: entryPoint07Address, value: 0n, input });
    };

    viaEntryPoint(handleOps(SMART, execute(RECIPIENT, ETH)), [userOp(SMART, true)]);
    expect(await verifyPayment(smart, h(9))).toBe(true);
    // The recipient's balance across the block plays no part: it can grow from someone else's payment.
    chain.recipientAt = { "99": 3n * ETH, "100": 9n * ETH };
    for (const [input, logs] of [
      [handleOps(SMART, execute(RECIPIENT, ETH)), [userOp(SMART, false)]],
      [handleOps(SMART, execute(SOMEONE, ETH)), [userOp(SMART, true)]],
      [handleOps(SMART, execute(RECIPIENT, ETH / 2n)), [userOp(SMART, true)]],
      [handleOps(SMART, execute(RECIPIENT, ETH, "0x12345678")), [userOp(SMART, true)]],
      [handleOps(SOMEONE, execute(RECIPIENT, ETH)), [userOp(SOMEONE, true)]],
    ] as const) {
      viaEntryPoint(input, [...logs]);
      expect(await verifyPayment(smart, h(9))).toBe(false);
    }
    // A batch of the wallet's own format that has the payment.
    const batch = encodeFunctionData({
      abi: ACCOUNT,
      functionName: "executeBatch",
      args: [[{ target: RECIPIENT, value: ETH, data: "0x" }]],
    });
    viaEntryPoint(handleOps(SMART, batch), [userOp(SMART, true)]);
    expect(await verifyPayment(smart, h(9))).toBe(true);
    // An account whose calldata we can't read: unchecked, not "no".
    viaEntryPoint(handleOps(SMART, "0xdeadbeef"), [userOp(SMART, true)]);
    expect(await checkPayment(smart, h(9))).toEqual({ ok: false, reason: "We couldn't check this transaction." });

    // A Safe: its own execTransaction to the recipient, with ExecutionSuccess from the Safe.
    const safe = makeRun([payEth([eth(ETH, { walletAddress: SAFE })])], {
      accounts: {
        [SAFE]: { kind: "safe", address: SAFE, ownerAddress: WALLET, deployments: {}, fetchedAt: 0 },
      },
    });
    const executionSuccess = {
      address: SAFE,
      topics: [toEventSelector("ExecutionSuccess(bytes32,uint256)")],
      data: encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [h(3), 0n]),
    };
    const execTransaction = (to: Address, value: bigint) =>
      encodeFunctionData({
        abi: EXEC_TRANSACTION,
        args: [to, value, "0x", 0, 0n, 0n, 0n, zeroAddress, zeroAddress, "0x"],
      });
    mine(h(10), "success", [executionSuccess]);
    chain.txs.set(h(10), { from: WALLET, to: SAFE, value: 0n, input: execTransaction(RECIPIENT, ETH) });
    expect(await verifyPayment(safe, h(10))).toBe(true);
    chain.txs.set(h(10), { from: WALLET, to: SAFE, value: 0n, input: execTransaction(SOMEONE, ETH) });
    expect(await verifyPayment(safe, h(10))).toBe(false);
    chain.txs.set(h(10), { from: WALLET, to: SAFE, value: 0n, input: execTransaction(RECIPIENT, ETH) });
    mine(h(10), "success", []);
    expect(await verifyPayment(safe, h(10))).toBe(false);
  });

  test("verifyPayment: a hash that one of this run's own steps saved is refused", async () => {
    // The holder's swap of this run, in a block where the recipient was paid: not the payment.
    withTransfer(transferLog(USDC, WALLET, RECIPIENT, 2000_000000n));
    const state = makeRun([swap({ status: "success", transactionHash: h(9) }), pay()], {
      results: { "swap-1": { stepId: "swap-1", status: "success", chainId: 1, transactionHash: h(9) } },
    });
    expect(await checkPayment(state, h(9))).toEqual({
      ok: false,
      reason: "This transaction is one of this run's own steps.",
    });
    // Also when only an attempt of that step has it.
    const attempted = makeRun([swap({ status: "failed", attempt: attempt(3, h(9)) }), pay()]);
    expect(await verifyPayment(attempted, h(9))).toBe(false);
    // The payment step's own earlier hash isn't another step's.
    const own = makeRun([
      pay({ status: "failed", attempt: attempt(3, h(9)), inputTokens: [makeToken(USDC, 2000_000000n, 1)] }),
    ]);
    expect(await verifyPayment(own, h(9))).toBe(true);
  });

  test("checkPayment: one transaction that executed requests of a Safe for two runs", async () => {
    const executed = (safeTxHash: Hex) => ({
      address: SAFE,
      topics: [toEventSelector("ExecutionSuccess(bytes32,uint256)")],
      data: encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [safeTxHash, 0n]),
    });
    const transfer = transferLog(USDC, SAFE, RECIPIENT, 2000_000000n);
    const fromSafe = (id: string, safeTxHash?: Hex, transactionHash?: Hex) => ({
      ...makeRun([
        pay({
          ...(transactionHash ? { status: "success", transactionHash } : {}),
          inputTokens: [makeToken(USDC, 2000_000000n, 1, { walletAddress: SAFE })],
          execution: { via: "safe", safeAddress: SAFE, ownerAddress: WALLET, threshold: 2, batchId: "pay" } as never,
        }),
      ]),
      id,
      ...(safeTxHash
        ? { metadata: { safe: { proposals: { pay: { chainId: 1, safeAddress: SAFE, safeTxHash } as never } } } }
        : {}),
    });
    const counted = { ok: false, reason: "Another run already counts this transaction." };
    chain.txs.set(h(9), { from: SOMEONE, to: SOMEONE, value: 0n });
    storeConsolidation(fromSafe("run-other", h(31), h(9)));

    mine(h(9), "success", [transfer, executed(h(31)), { ...transfer }, executed(h(32))]);
    expect(await checkPayment(fromSafe("run-mine"), h(9))).toEqual({ ok: true });
    // The one transfer is the other run's, whatever else was executed.
    mine(h(9), "success", [transfer, executed(h(31)), executed(h(32))]);
    expect((await checkPayment(fromSafe("run-mine"), h(9))).ok).toBe(false);
    mine(h(9), "success", [transfer, executed(h(31))]);
    expect(await checkPayment(fromSafe("run-mine"), h(9))).toEqual(counted);
    // It isn't known which request the other run had.
    storeConsolidation(fromSafe("run-other", undefined, h(9)));
    mine(h(9), "success", [transfer, executed(h(31)), { ...transfer }, executed(h(32))]);
    expect(await checkPayment(fromSafe("run-mine"), h(9))).toEqual(counted);
  });

  test("verifyPayment: when the saved runs can't be read, a hash is unchecked", async () => {
    withTransfer(transferLog(USDC, WALLET, RECIPIENT, 2000_000000n));
    localStorage.setItem("octocash:consolidations", "not superjson");
    expect(await checkPayment(usdcPayment(), h(9))).toEqual({
      ok: false,
      reason: "We couldn't check this transaction.",
    });
  });

  test("verifyPayment: a transaction from before this run, or already used by another run, is refused", async () => {
    withTransfer(transferLog(USDC, WALLET, RECIPIENT, 2000_000000n));
    expect(await verifyPayment(usdcPayment(), h(9))).toBe(true);

    // Mined well before this run was made.
    chain.blockTime = BigInt(STARTED / 1000 - 600);
    expect(await verifyPayment(usdcPayment(), h(9))).toBe(false);
    // A browser clock a few minutes ahead of the chain doesn't refuse a real payment.
    chain.blockTime = BigInt(STARTED / 1000 - 120);
    expect(await verifyPayment(usdcPayment(), h(9))).toBe(true);
    chain.blockTime = BigInt(STARTED / 1000 + 60);

    // Another run saved the same transaction as one of its own.
    const other = makeRun([pay({ id: "pay", status: "success", transactionHash: h(9) })], {
      id: "run-0",
      status: "completed",
      results: { pay: { stepId: "pay", status: "success", chainId: 1, transactionHash: h(9) } },
    });
    expect(storeConsolidation(other)).toBe(true);
    expect(await verifyPayment(usdcPayment(), h(9))).toBe(false);
    // Another run that sent its payment again keeps its first try's hash: that one is its payment, maybe.
    const resent = makeRun([pay({ status: "failed", inputTokens: [makeToken(USDC, 2000_000000n, 1)] })], {
      id: "run-9",
      status: "paused",
      payment: {
        recipient: RECIPIENT,
        amount: 2000_000000n,
        earlierTries: [{ at: 1, hashes: [h(11)], sameNonce: false }],
      },
    });
    expect(storeConsolidation(resent)).toBe(true);
    withTransfer(transferLog(USDC, WALLET, RECIPIENT, 2000_000000n));
    mine(h(11), "success", [transferLog(USDC, WALLET, RECIPIENT, 2000_000000n)]);
    chain.txs.set(h(11), { from: WALLET, to: USDC, value: 0n });
    expect(await checkPayment(usdcPayment(), h(11))).toEqual({
      ok: false,
      reason: "Another run already counts this transaction.",
    });
    // So does a step that was sent again.
    const step = pay({ status: "failed", inputTokens: [makeToken(USDC, 2000_000000n, 1)] });
    const earlierTries = [{ at: 1, hashes: [h(12)], sameNonce: false }];
    expect(
      storeConsolidation(
        makeRun([{ ...step, exactAmount: undefined, earlierTries }], { id: "run-8", status: "paused" }),
      ),
    ).toBe(true);
    mine(h(12), "success", [transferLog(USDC, WALLET, RECIPIENT, 2000_000000n)]);
    chain.txs.set(h(12), { from: WALLET, to: USDC, value: 0n });
    expect(await checkPayment(usdcPayment(), h(12))).toMatchObject({ ok: false });
    // This run's own record doesn't count against it.
    expect(await verifyPayment({ ...other, id: "run-0" }, h(9))).toBe(true);
  });
});
