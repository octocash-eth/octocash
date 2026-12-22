import { parse, stringify } from "superjson";
import {
  type Account,
  type Address,
  type Chain,
  decodeFunctionData,
  ExecutionRevertedError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  type HttpTransport,
  parseAbi,
  RpcRequestError,
  toEventSelector,
  type WalletClient,
} from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { makeToken, WALLET } from "../../test/test-helpers";
import { forgetUnsavedSends } from "./open-sends";
import type { ConsolidationState, TransactionStep } from "./types";

// A Safe with several owners, through the real executor: asking, pausing, and continuing days later. Only the chain, the
// wallet and the outside services are replaced, by one small world whose balances really change.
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
vi.mock("./delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./delora")>()),
  executeDeloraSwap: vi.fn(),
  getSwapQuote: vi.fn(),
  buildDeloraCalls: vi.fn(),
  simulateSwapDelivery: vi.fn(),
}));
vi.mock("./routing", () => ({ getOwnQuote: vi.fn(), buildRouteCalls: vi.fn(), simulateRouteDelivery: vi.fn() }));
vi.mock("./routing/settler-guard", () => ({ getLiveSettler: vi.fn(), invalidateLiveSettler: vi.fn() }));
vi.mock("./cctp");
vi.mock("./omnibridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./omnibridge")>()),
  waitForOmnibridgeDelivery: vi.fn(),
}));
vi.mock("./gas-estimation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gas-estimation")>()),
  fetchMaxFeePerGas: vi.fn(async () => 1n),
}));
vi.mock("./gas-refuel");
vi.mock("./api/safe-transaction-service", () => ({
  getPendingSafeTxs: vi.fn(),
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
vi.mock("./gas", () => ({ getNativeBalance: vi.fn(async () => 2n ** 128n) }));

import { estimateGas, getTransactionCount, waitForTransactionReceipt } from "viem/actions";
import { answerOf, withRetry } from "~/hooks/use-consolidation-execution";
import { getPendingSafeTxs, getSafeTx, proposeSafeTx, type SafeServiceTx } from "./api/safe-transaction-service";
import { abortableSleep } from "./cctp";
import { buildDeloraCalls, executeDeloraSwap, getSwapQuote, simulateSwapDelivery } from "./delora";
import { executeConsolidationPlan, provenUnpaid } from "./execution";
import { type GoOnAnyway, openSends, updateSends } from "./open-sends";
import { withKeptMoney, withSendAgain } from "./payment-topup";
import { getPublicClient } from "./public-client";
import { buildRouteCalls, getOwnQuote } from "./routing";
import { getLiveSettler } from "./routing/settler-guard";
import { moneyPlace, runOutcome } from "./run-outcome";
import { approvedHashSignature, readSafeInfo, signSafeTx } from "./safe";

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F" as Address;
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
const ON_GNOSIS = "0x44fA8E6f47987339850636F88629646662444217" as Address;
const SAFE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const ROUTER = "0x5555555555555555555555555555555555555555" as Address;
const RECEIVER = "0x6666666666666666666666666666666666666666" as Address;
const CO_SIGNER = "0x2222222222222222222222222222222222222222" as Address;
const THIRD = "0x3333333333333333333333333333333333333333" as Address;
// Not found in any address: the WALLET starts with 12345678.
const SWAP_CALL = { to: ROUTER, data: "0xfeedc0de" as Hex };
const FRESH_CALL = { to: ROUTER, data: "0x87654321" as Hex };
const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const rejection = () => Object.assign(new Error("User rejected the request."), { code: 4001 });
const signatureOf = (owner: Address) => `0x${owner.slice(2).repeat(3)}${"0".repeat(10)}` as Hex;
const EXEC_ABI = parseAbi([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
]);

let world: {
  owners: Address[];
  threshold: number;
  /** Safe nonce per block; the last entry is now. */
  nonces: number[];
  balances: Record<string, bigint>;
  service: Map<Hex, SafeServiceTx>;
  receipts: Map<Hex, object>;
  logs: unknown[];
  /** Why execTransaction of the request made first would fail now. "" is a revert without a reason. */
  reverts?: string;
  /** The node gives the reason only in the data. */
  reasonInData?: boolean;
  walletNonce: number;
  /** What the wallet sent besides what the app asked, by block: from then on its nonce is one higher. */
  walletTxs: { block: number; nonce: number; tx: object }[];
  /** Nonces of our own transactions, as far as the node shows them. */
  shown: Map<Hex, number>;
};
const nonce = () => world.nonces.at(-1) as number;

const executionLog = (safeTxHash: Hex, transactionHash: Hex) => ({
  address: SAFE,
  transactionHash,
  topics: [toEventSelector("ExecutionSuccess(bytes32,uint256)")],
  data: encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [safeTxHash, 0n]),
});

/** The Safe uses its nonce. With `swaps` the DAI is gone and 900 USDC came back, or `amount`. */
function useNonce(safeTxHash: Hex, hash: Hex, swaps: boolean, amount = 900n) {
  const log = executionLog(safeTxHash, hash);
  const transfer = {
    address: USDC,
    transactionHash: hash,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: ROUTER, to: SAFE } }),
    data: encodeAbiParameters([{ type: "uint256" }], [amount]),
  };
  world.nonces.push(nonce() + 1);
  world.logs = [log];
  world.receipts.set(hash, {
    status: "success",
    to: SAFE,
    transactionHash: hash,
    logs: swaps ? [transfer, log] : [log],
  });
  if (swaps) {
    world.balances[DAI] = 0n;
    world.balances[USDC] += amount;
  }
}

const lastPosted = () => [...world.service.values()].at(-1) as SafeServiceTx;
const sign = (owner: Address, tx = lastPosted()) =>
  tx.confirmations.push({ owner, signature: signatureOf(owner), signatureType: "EOA" });

const simulateCalls = vi.fn();
const sendTransaction = vi.fn();
const wallet = {
  account: { address: WALLET } as Account,
  chain: { id: 1 } as Chain,
  switchChain: vi.fn(),
  addChain: vi.fn(),
  sendTransaction,
} as unknown as WalletClient<HttpTransport, Chain, Account>;

const execution = (batchId: string) => ({
  via: "safe" as const,
  safeAddress: SAFE,
  ownerAddress: WALLET,
  threshold: 2,
  safeVersion: "1.4.1",
  batchId,
});
const inSafe = { walletAddress: SAFE };
const swap = (): TransactionStep => ({
  id: "swap-1",
  type: "swap",
  status: "pending",
  chainId: 1,
  quotedAt: Date.now(),
  inputTokens: [makeToken(DAI, 1000n, 1, inSafe)],
  outputToken: makeToken(USDC, 900n, 1, inSafe),
  execution: execution("b1"),
});
const route = (): TransactionStep => ({
  ...swap(),
  type: "route",
  route: {
    mode: "atomic",
    settler: ROUTER,
    legs: [
      {
        input: makeToken(DAI, 1000n, 1, inSafe),
        route: { chainId: 1, tokenIn: DAI, tokenOut: USDC, amountIn: 1000n, amountOut: 900n, hops: [], gasUnits: 1n },
      },
    ],
    outputToken: USDC,
    ending: { kind: "payout", recipient: SAFE },
  },
});
const transfer = (): TransactionStep => ({
  id: "transfer-1",
  type: "transfer",
  status: "pending",
  chainId: 1,
  inputTokens: [makeToken(USDC, 900n, 1, { ...inSafe, provenance: "swap-1" })],
  outputToken: makeToken(USDC, 900n, 1, { walletAddress: RECEIVER }),
  execution: execution("b2"),
});
const makeRun = (...plan: TransactionStep[]): ConsolidationState => ({
  id: "run-1",
  plan,
  currentStepIndex: 0,
  status: "ready",
  results: {},
  sourceTokens: [],
  prices: {},
  destinationToken: makeToken(USDC, 0n, 1),
  createdAt: 1,
  updatedAt: 1,
});

const stored = (state: ConsolidationState): ConsolidationState => parse(stringify(state));
async function run(state: ConsolidationState, askAgain?: Hex, goOnAnyway?: GoOnAnyway): Promise<ConsolidationState> {
  let final = state;
  const options = { onInterimState: () => true, askAgain, goOnAnyway };
  for await (const s of executeConsolidationPlan(stored(state), wallet, options)) final = s;
  return stored(final);
}
/** Continue, three days later: every quote is old by then. */
const continueRun = (state: ConsolidationState, askAgain?: Hex, goOnAnyway?: GoOnAnyway) => {
  const next = withRetry(state);
  if (!next) throw new Error("nothing to continue");
  return run(
    { ...next, plan: next.plan.map((step) => ({ ...step, quotedAt: Date.now() - 3 * 86_400_000 })) },
    askAgain,
    goOnAnyway,
  );
};
/** "Send again anyway" or "Continue anyway". */
const goOn = (state: ConsolidationState) => continueRun(state, undefined, answerOf(state));
/** Check again, which only looks, and then Send again anyway. */
const lookAndGoOn = async (state: ConsolidationState) => {
  const requests = sendTransaction.mock.calls.length;
  const unsure = await continueRun(state);
  expect([codeOf(unsure), sendTransaction.mock.calls.length]).toEqual(["SEND_UNCERTAIN", requests]);
  return goOn(unsure);
};
/** The same on the page of a payment. */
const sendPaymentAgain = (state: ConsolidationState) => {
  const again = withSendAgain(state);
  if (!again) throw new Error("can't send again");
  return run(again, undefined, answerOf(state));
};
/** "Ask again", for the request that the run stopped at. */
const askAgain = (state: ConsolidationState, batch = "b1") => continueRun(state, savedIn(state, batch)?.safeTxHash);
const codeOf = (state: ConsolidationState, id = "swap-1") => state.results[id]?.error?.code;
const savedIn = (state: ConsolidationState, batch = "b1") => state.metadata?.safe?.proposals?.[batch];
const expectNoQuotes = () => {
  expect(getSwapQuote).not.toHaveBeenCalled();
  expect(getOwnQuote).not.toHaveBeenCalled();
};

beforeEach(() => {
  localStorage.clear();
  forgetUnsavedSends();
  vi.clearAllMocks();
  world = {
    owners: [WALLET, CO_SIGNER, THIRD],
    threshold: 2,
    nonces: [7, 7],
    balances: { [DAI]: 1000n, [WETH]: 10n, [USDC]: 0n },
    service: new Map(),
    receipts: new Map(),
    logs: [],
    walletNonce: 5,
    walletTxs: [],
    shown: new Map(),
  };
  vi.mocked(getPublicClient).mockReturnValue({
    readContract: async ({ functionName, address, blockNumber }: Record<string, string>) =>
      functionName === "nonce" ? BigInt(world.nonces[Number(blockNumber)]) : world.balances[address],
    getBlockNumber: async () => BigInt(world.nonces.length - 1),
    getLogs: async () => world.logs,
    simulateCalls,
    getTransactionCount: async ({ blockNumber }: { blockNumber?: bigint }) =>
      blockNumber === undefined
        ? world.walletNonce
        : world.walletNonce - world.walletTxs.filter(({ block }) => block > Number(blockNumber)).length,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      transactions: world.walletTxs
        .filter(({ block }) => block === Number(blockNumber))
        .map(({ nonce, tx }) => ({ from: WALLET, nonce, ...tx })),
    }),
    getTransaction: async ({ hash }: { hash: Hex }) => ({ nonce: world.shown.get(hash) }),
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const receipt = world.receipts.get(hash);
      if (receipt) return receipt;
      throw Object.assign(new Error("not found"), { name: "TransactionReceiptNotFoundError" });
    },
  } as never);
  vi.mocked(readSafeInfo)
    .mockReset()
    .mockImplementation(async () => ({
      address: SAFE,
      owners: world.owners,
      threshold: world.threshold,
      nonce: nonce(),
      version: "1.4.1",
    }));
  vi.mocked(signSafeTx).mockImplementation(async (_client, _chainId, _safe, _tx, owner) => signatureOf(owner));
  vi.mocked(getPendingSafeTxs).mockImplementation(async (_chainId, _safe, from) =>
    [...world.service.values()].filter((tx) => !tx.isExecuted && tx.nonce >= from),
  );
  vi.mocked(getSafeTx)
    .mockReset()
    .mockImplementation(async (_chainId, hash) => structuredClone(world.service.get(hash) ?? null));
  vi.mocked(proposeSafeTx).mockImplementation(async (_chainId, _safe, payload) => {
    world.service.set(payload.contractTransactionHash, {
      safeTxHash: payload.contractTransactionHash,
      nonce: payload.nonce,
      to: payload.to,
      value: payload.value,
      data: payload.data,
      operation: payload.operation,
      isExecuted: false,
      isSuccessful: null,
      transactionHash: null,
      confirmations: [{ owner: payload.sender, signature: payload.signature, signatureType: "EOA" }],
      confirmationsRequired: 2,
    });
  });
  vi.mocked(getTransactionCount).mockImplementation(async () => world.walletNonce);
  vi.mocked(estimateGas).mockImplementation(async (_client, { data = "0x" }) => {
    const { reverts } = world;
    if (reverts !== undefined && data.includes(SWAP_CALL.data.slice(2))) {
      const errorData = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), args: [reverts] });
      const inData = { code: 3, message: "execution reverted", data: errorData };
      throw new ExecutionRevertedError(
        world.reasonInData
          ? { message: inData.message, cause: new RpcRequestError({ body: {}, url: "", error: inData }) }
          : { message: reverts ? `execution reverted: ${reverts}` : "execution reverted" },
      );
    }
    return 100_000n;
  });
  sendTransaction.mockReset().mockImplementation(async () => {
    useNonce(lastPosted()?.safeTxHash ?? h(1), h(100 + world.walletNonce), world.balances[DAI] > 0n);
    return h(100 + world.walletNonce);
  });
  vi.mocked(waitForTransactionReceipt).mockImplementation(
    async (_client, { hash }) => world.receipts.get(hash) as never,
  );
  vi.mocked(getSwapQuote).mockImplementation(async (_in, out) => ({ ...out, amount: 900n }));
  vi.mocked(buildDeloraCalls).mockResolvedValue({ calls: [FRESH_CALL], minOutputAmount: 1n });
  vi.mocked(executeDeloraSwap).mockImplementation(async (tokens, out, sendCalls, hints) => {
    const [transactionHash] = await sendCalls("swap", 1, tokens[0].walletAddress, [SWAP_CALL], "atomic-steps", hints);
    return { amount: out.amount, transactionHash };
  });
  vi.mocked(abortableSleep).mockImplementation(async () => {
    throw new Error("waited inside the run");
  });
  vi.mocked(getLiveSettler).mockResolvedValue(ROUTER);
  vi.mocked(getOwnQuote).mockResolvedValue(null);
  vi.mocked(buildRouteCalls).mockResolvedValue({ calls: [SWAP_CALL], minOutput: 1n });
});

const sentSignatures = () => {
  const [{ data }] = sendTransaction.mock.calls[sendTransaction.mock.calls.length - 1];
  return decodeFunctionData({ abi: EXEC_ABI, data }).args[9];
};

describe("after asking the others", () => {
  test("after proposing: one check, then a pause with SAFE_CONFIRMATION_TIMEOUT", async () => {
    const paused = await run(makeRun(swap(), transfer()));

    expect(paused.status).toBe("paused");
    expect(codeOf(paused)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(getSafeTx).toHaveBeenCalledTimes(1);
    expect(abortableSleep).not.toHaveBeenCalled();
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(savedIn(paused)).toMatchObject({ status: "proposed", posted: true, safeNonce: 7 });
  });

  test("continuing with enough signatures sends without asking for a new one", async () => {
    const paused = await run(makeRun(swap()));
    sign(CO_SIGNER);

    const done = await continueRun(paused);

    expect(done.status).toBe("completed");
    expect(signSafeTx).toHaveBeenCalledTimes(1); // the one from asking
    expect(proposeSafeTx).toHaveBeenCalledTimes(1);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(sentSignatures()).toContain(signatureOf(CO_SIGNER).slice(2));
    expectNoQuotes();
  });

  test("still not enough: it pauses again, with the signatures so far, and asks for nothing", async () => {
    world.threshold = 3;
    const paused = await run(makeRun(swap()));
    sign(CO_SIGNER);

    const again = await continueRun(paused);

    expect(codeOf(again)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(savedIn(again)?.confirmations.map(({ owner }) => owner)).toEqual([WALLET, CO_SIGNER]);
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(proposeSafeTx).toHaveBeenCalledTimes(1);
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("executed by someone else: the step succeeds with an input balance of 0, and the next one starts", async () => {
    const paused = await run(makeRun(swap(), transfer()));
    expect(world.balances).toMatchObject({ [DAI]: 1000n, [USDC]: 0n });
    useNonce(lastPosted().safeTxHash, h(50), true);
    Object.assign(lastPosted(), { isExecuted: true, isSuccessful: true, transactionHash: h(50) });
    expect(world.balances).toMatchObject({ [DAI]: 0n, [USDC]: 900n });

    const next = await continueRun(paused);

    expect(next.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(50) });
    expect(next.results["swap-1"].actualOutput?.amount).toBe(900n);
    expect(sendTransaction).not.toHaveBeenCalled();
    // The transfer asks for its own signatures, at the next number.
    expect(codeOf(next, "transfer-1")).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(savedIn(next, "b2")).toMatchObject({ safeNonce: 8, status: "proposed" });
  });

  test("executed by someone else, and the service doesn't know yet: found on chain", async () => {
    const paused = await run(makeRun(swap()));
    useNonce(lastPosted().safeTxHash, h(50), true);

    const done = await continueRun(paused);

    expect(done.status).toBe("completed");
    expect(done.results["swap-1"].transactionHash).toBe(h(50));
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });

  test("rejected or replaced: SAFE_TX_SUPERSEDED, also the next time; only asking again makes a new request", async () => {
    const paused = await run(makeRun(swap()));
    useNonce(h(99), h(50), false);

    const replaced = await continueRun(paused);
    expect(codeOf(replaced)).toBe("SAFE_TX_SUPERSEDED");
    expect(savedIn(replaced)?.status).toBe("superseded");
    expect(signSafeTx).toHaveBeenCalledTimes(1);

    const still = await continueRun(replaced);
    expect(codeOf(still)).toBe("SAFE_TX_SUPERSEDED");
    expect(signSafeTx).toHaveBeenCalledTimes(1);

    const asked = await askAgain(still);
    expect(codeOf(asked)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(getSwapQuote).toHaveBeenCalledTimes(1);
    expect(signSafeTx).toHaveBeenCalledTimes(2);
    expect(savedIn(asked)).toMatchObject({ safeNonce: 8, status: "proposed" });
    expect(savedIn(asked)?.refreshed).toBeUndefined();
  });

  test("after it was replaced, a price that fell too far pauses before anyone signs", async () => {
    const paused = await run(makeRun(swap()));
    useNonce(h(99), h(50), false);
    const replaced = await continueRun(paused);
    vi.mocked(getSwapQuote).mockImplementation(async (_in, out) => ({ ...out, amount: 100n }));

    const drifted = await askAgain(replaced);

    expect(drifted.status).toBe("paused");
    expect(drifted.plan[0].outputToken.amount).toBe(100n);
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });
});

describe("the price while it waits", () => {
  const steps = { swap, route };
  beforeEach(() => {
    vi.mocked(getSwapQuote).mockImplementation(async (_in, out) => ({ ...out, amount: 100n }));
  });

  test.each(["swap", "route"] as const)(
    "a waiting %s keeps its signed price: no new quote, no QuoteDriftError",
    async (type) => {
      const paused = await run(makeRun(steps[type]()));
      expect(codeOf(paused)).toBe("SAFE_CONFIRMATION_TIMEOUT");

      const waiting = await continueRun(paused);
      expect(codeOf(waiting)).toBe("SAFE_CONFIRMATION_TIMEOUT");
      expect(waiting.plan[0].outputToken.amount).toBe(900n);

      sign(CO_SIGNER);
      const done = await continueRun(waiting);
      expect(done.status).toBe("completed");
      expect(signSafeTx).toHaveBeenCalledTimes(1);
      expectNoQuotes();
    },
  );

  test("also when it was blocked by the Safe's queue", async () => {
    world.service.set(h(70), { safeTxHash: h(70), nonce: 7, isExecuted: false, confirmations: [] } as never);
    const paused = await run(makeRun(swap()));
    expect(savedIn(paused)?.safeNonce).toBe(8);
    sign(CO_SIGNER);

    const blocked = await continueRun(paused);
    expect(codeOf(blocked)).toBe("SAFE_QUEUE_BLOCKED");
    expect(savedIn(blocked)).toMatchObject({ status: "proposed" });

    useNonce(h(70), h(50), false);
    const done = await continueRun(blocked);
    expect(done.status).toBe("completed");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expectNoQuotes();
  });

  test("if sending it would fail, it is replaced by a fresh request and pauses", async () => {
    vi.mocked(getSwapQuote).mockImplementation(async (_in, out) => ({ ...out, amount: 899n }));
    const paused = await run(makeRun(swap(), transfer()));
    const first = lastPosted();
    sign(CO_SIGNER);
    world.reverts = "GS013";

    const refreshed = await continueRun(paused);

    expect(codeOf(refreshed)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(lastPosted()).toMatchObject({ nonce: 7, data: FRESH_CALL.data });
    expect(savedIn(refreshed)).toMatchObject({
      status: "proposed",
      safeTxHash: lastPosted().safeTxHash,
      safeNonce: 7,
      replacedTxHashes: [first.safeTxHash],
      refreshed: true,
    });
    // Within the limit, and what is shown is the new amount.
    expect(refreshed.plan[0].outputToken.amount).toBe(899n);
    expect(refreshed.plan[1].inputTokens[0].amount).toBe(899n);
    expect(simulateSwapDelivery).toHaveBeenCalledTimes(1);

    // The mark stays while it waits, and the new one goes out once it is signed.
    world.reverts = undefined;
    const waiting = await continueRun(refreshed);
    expect(savedIn(waiting)).toMatchObject({ refreshed: true, status: "proposed" });
    sign(CO_SIGNER);
    expect((await continueRun(waiting)).results["swap-1"].status).toBe("success");
    expect(signSafeTx).toHaveBeenCalledTimes(3); // the swap twice, and then the transfer
  });
});

describe("the price fell too far, and sending would fail", () => {
  const quoteAt = (amount: bigint) => {
    vi.mocked(getSwapQuote).mockImplementation(async (_in, out) => ({ ...out, amount }));
    vi.mocked(getOwnQuote).mockImplementation(async (input, target) => ({
      route: {
        chainId: 1,
        tokenIn: input.token,
        tokenOut: target.token,
        amountIn: input.amount,
        amountOut: amount,
        hops: [],
        gasUnits: 1n,
      },
      output: { ...target, amount },
      gasUnits: 1n,
      settler: ROUTER,
    }));
  };
  const second = (): TransactionStep => ({
    ...swap(),
    id: "swap-2",
    inputTokens: [makeToken(WETH, 10n, 1, inSafe)],
  });

  test.each([
    ["swap", () => [swap(), transfer()]],
    ["route", () => [route(), transfer()]],
    ["batch", () => [swap(), second(), transfer()]],
  ] as const)(
    "%s: the first Continue shows the new amount and nobody signs, the second replaces it",
    async (type, plan) => {
      if (type === "batch") vi.mocked(buildDeloraCalls).mockResolvedValue({ calls: [SWAP_CALL], minOutputAmount: 1n });
      const paused = await run(makeRun(...plan()));
      const first = lastPosted();
      sign(CO_SIGNER);
      world.reverts = "GS013";
      quoteAt(100n);
      vi.mocked(buildDeloraCalls).mockResolvedValue({ calls: [FRESH_CALL], minOutputAmount: 1n });
      vi.mocked(buildRouteCalls).mockResolvedValue({ calls: [FRESH_CALL], minOutput: 1n });

      const drifted = await continueRun(paused);

      expect(codeOf(drifted)).toBe("SLIPPAGE_EXCEEDED");
      for (const step of drifted.plan.filter(({ type }) => type !== "transfer")) {
        expect(step.outputToken.amount).toBe(100n);
      }
      expect(drifted.plan.at(-1)?.inputTokens[0].amount).toBe(100n);
      expect(signSafeTx).toHaveBeenCalledTimes(1);
      expect(proposeSafeTx).toHaveBeenCalledTimes(1);
      expect(savedIn(drifted)).toMatchObject({ safeTxHash: first.safeTxHash, confirmations: [{}, {}] });
      expect(savedIn(drifted)?.refreshed).toBeUndefined();

      const replaced = await continueRun(drifted);

      expect(codeOf(replaced)).toBe("SAFE_CONFIRMATION_TIMEOUT");
      expect(signSafeTx).toHaveBeenCalledTimes(2);
      expect(savedIn(replaced)).toMatchObject({
        refreshed: true,
        safeNonce: 7,
        replacedTxHashes: [first.safeTxHash],
        status: "proposed",
      });
      expect(sendTransaction).not.toHaveBeenCalled();
    },
  );

  test("one owner: nothing is sent at the new price until the next Continue", async () => {
    world.threshold = 1;
    sendTransaction.mockRejectedValueOnce(rejection());
    const rejected = await run(makeRun(swap()));
    world.reverts = "GS013";
    quoteAt(100n);

    const drifted = await continueRun(rejected);
    expect(codeOf(drifted)).toBe("SLIPPAGE_EXCEEDED");
    expect(drifted.plan[0].outputToken.amount).toBe(100n);
    expect(sendTransaction).toHaveBeenCalledTimes(1); // the rejected one

    expect((await continueRun(drifted)).status).toBe("completed");
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  test("a request made again for another sending wallet also stops at the new price", async () => {
    world.threshold = 1;
    sendTransaction.mockRejectedValueOnce(rejection());
    const rejected = await run(makeRun(swap()));
    const saved = savedIn(rejected);
    if (!saved) throw new Error("no request");
    // Saved for an owner that sends it itself, and now another wallet does.
    saved.confirmations = [{ owner: WALLET, signature: approvedHashSignature(WALLET) }];
    rejected.plan[0].execution = { ...execution("b1"), executorAddress: THIRD };
    quoteAt(100n);

    const drifted = await continueRun(rejected);

    expect(codeOf(drifted)).toBe("SLIPPAGE_EXCEEDED");
    expect(signSafeTx).not.toHaveBeenCalled();
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("no new quote: nobody signs, and the request stays", async () => {
    const paused = await run(makeRun(swap()));
    sign(CO_SIGNER);
    world.reverts = "GS013";
    vi.mocked(getSwapQuote).mockRejectedValue(new Error("ExternalAPIError: down"));

    const failed = await continueRun(paused);

    expect(codeOf(failed)).toBe("EXTERNAL_API_ERROR");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(savedIn(failed)?.safeTxHash).toBe(savedIn(paused)?.safeTxHash);
  });
});

describe("the node doesn't say why sending would fail", () => {
  const signedAndFailing = async (reverts: string) => {
    const paused = await run(makeRun(swap()));
    sign(CO_SIGNER);
    world.reverts = reverts;
    return paused;
  };

  test.each([
    ["GS020", "SAFE_SIGNATURE_REFUSED", 1],
    ["GS013", "SAFE_CONFIRMATION_TIMEOUT", 2],
  ])("%s only in the data of the error: read from there", async (reason, code, signed) => {
    const paused = await signedAndFailing(reason);
    world.reasonInData = true;
    expect(codeOf(await continueRun(paused))).toBe(code);
    expect(signSafeTx).toHaveBeenCalledTimes(signed);
  });

  test.each([
    ["the calls work", async () => ({ results: [{ status: "success" }] })],
    ["the calls can't be tried", async () => Promise.reject(new Error("no eth_simulateV1"))],
  ])("no reason at all, and %s: the request is kept", async (_name, simulate) => {
    const paused = await signedAndFailing("");
    simulateCalls.mockImplementation(simulate);

    const failed = await continueRun(paused);

    expect(codeOf(failed)).toBe("EXTERNAL_API_ERROR");
    expect(savedIn(failed)?.safeTxHash).toBe(savedIn(paused)?.safeTxHash);
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(simulateCalls).toHaveBeenCalledWith({
      account: SAFE,
      calls: [{ to: ROUTER, data: SWAP_CALL.data, value: 0n }],
    });
  });

  test("no reason at all, and the calls fail too: replaced", async () => {
    const paused = await signedAndFailing("");
    simulateCalls.mockResolvedValue({ results: [{ status: "failure" }] });
    const replaced = await continueRun(paused);
    expect(codeOf(replaced)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(savedIn(replaced)?.refreshed).toBe(true);
  });

  test("it turns out not to be our turn: kept, and blocked by the queue", async () => {
    const paused = await signedAndFailing("");
    const at = { address: SAFE, owners: world.owners, threshold: 2, nonce: 7, version: "1.4.1" };
    for (let i = 0; i < 3; i++) vi.mocked(readSafeInfo).mockResolvedValueOnce(at);
    vi.mocked(readSafeInfo).mockResolvedValueOnce({ ...at, nonce: 6 });
    const blocked = await continueRun(paused);
    expect(codeOf(blocked)).toBe("SAFE_QUEUE_BLOCKED");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });
});

describe("a deposit into the Omnibridge keeps the balance from before it", () => {
  const deposit = (): TransactionStep => ({
    ...swap(),
    id: "deposit-1",
    type: "gnosis-bridge",
    inputTokens: [makeToken(DAI, 1000n, 1, inSafe)],
    outputToken: makeToken(ON_GNOSIS, 1000n, 100, inSafe),
  });
  const baselineIn = (state: ConsolidationState) => state.metadata?.omnibridge?.deliveries?.map((d) => d.baselineUnits);
  beforeEach(() => {
    world.balances[ON_GNOSIS] = 500n;
  });

  test("executed by someone else: the balance from when it was asked, also when the money arrived since", async () => {
    const paused = await run(makeRun(deposit()));
    expect(codeOf(paused, "deposit-1")).toBe("SAFE_CONFIRMATION_TIMEOUT");
    useNonce(lastPosted().safeTxHash, h(50), false);
    world.balances[ON_GNOSIS] = 1500n;

    const done = await continueRun(paused);

    expect(done.status).toBe("completed");
    expect(baselineIn(done)).toEqual(["500"]);
  });

  test("sent by us days later: the balance from right before sending", async () => {
    const paused = await run(makeRun(deposit()));
    world.balances[ON_GNOSIS] = 300n;
    // A Continue that doesn't send leaves the saved one alone.
    const waiting = await continueRun(paused);
    expect(waiting.plan[0].deliveryBaseline).toBe("500");
    sign(CO_SIGNER);

    const done = await continueRun(waiting);

    expect(done.status).toBe("completed");
    expect(baselineIn(done)).toEqual(["300"]);
  });
});

describe("owners and threshold changed while it waited", () => {
  test("a signature of a former owner doesn't count and isn't sent", async () => {
    const paused = await run(makeRun(swap()));
    sign(CO_SIGNER);
    world.owners = [WALLET, THIRD];

    const waiting = await continueRun(paused);
    expect(codeOf(waiting)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(sendTransaction).not.toHaveBeenCalled();

    sign(THIRD);
    expect((await continueRun(waiting)).status).toBe("completed");
    expect(sentSignatures()).toBe(signatureOf(WALLET) + signatureOf(THIRD).slice(2));
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });

  test("more signatures needed now than the service says: it goes on waiting", async () => {
    const paused = await run(makeRun(swap()));
    sign(CO_SIGNER);
    world.threshold = 3;

    const waiting = await continueRun(paused);

    expect(codeOf(waiting)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(savedIn(waiting)).toMatchObject({ threshold: 3, status: "proposed" });
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("one signature is enough now: ours is sent", async () => {
    const paused = await run(makeRun(swap()));
    world.threshold = 1;
    expect((await continueRun(paused)).status).toBe("completed");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });

  test("the Safe refuses a signature: it says so, and the request isn't replaced", async () => {
    const paused = await run(makeRun(swap()));
    sign(CO_SIGNER);
    world.reverts = "GS020";

    const failed = await continueRun(paused);

    expect(codeOf(failed)).toBe("SAFE_SIGNATURE_REFUSED");
    expect(savedIn(failed)?.safeTxHash).toBe(lastPosted().safeTxHash);
    expect(proposeSafeTx).toHaveBeenCalledTimes(1);
    expect(signSafeTx).toHaveBeenCalledTimes(1);

    world.reverts = undefined;
    expect((await continueRun(failed)).status).toBe("completed");
  });

  test("the node was behind and more signatures are needed: pauses with the same request", async () => {
    const paused = await run(makeRun(swap()));
    sign(CO_SIGNER);
    world.threshold = 3;
    world.reverts = "GS020";
    const behind = { address: SAFE, owners: world.owners, threshold: 2, nonce: 7, version: "1.4.1" };
    // The executor's look, the send path's look, and the one right before sending.
    for (let i = 0; i < 3; i++) vi.mocked(readSafeInfo).mockResolvedValueOnce(behind);

    const waiting = await continueRun(paused);

    expect(codeOf(waiting)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(savedIn(waiting)).toMatchObject({
      status: "proposed",
      threshold: 3,
      safeTxHash: savedIn(paused)?.safeTxHash,
    });
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("the chain can't be read: nothing sent or asked, and the signatures are kept", async () => {
    const paused = await run(makeRun(swap()));
    sign(CO_SIGNER);
    vi.mocked(readSafeInfo).mockRejectedValue(new Error("down"));

    const failed = await continueRun(paused);

    expect(codeOf(failed)).toBe("EXTERNAL_API_ERROR");
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(savedIn(failed)).toMatchObject({ status: "proposed", safeTxHash: lastPosted().safeTxHash });
    expect(savedIn(failed)?.confirmations).toHaveLength(2);
  });

  test("made when one signature was enough and never sent: the same request is signed and posted", async () => {
    world.threshold = 1;
    sendTransaction.mockRejectedValueOnce(Object.assign(new Error("User rejected the request."), { code: 4001 }));
    const rejected = await run(makeRun(swap()));
    expect(codeOf(rejected)).toBe("USER_REJECTED");
    expect(signSafeTx).not.toHaveBeenCalled();
    world.threshold = 2;

    const paused = await continueRun(rejected);

    expect(codeOf(paused)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(lastPosted().safeTxHash).toBe(savedIn(rejected)?.safeTxHash);
    expect(savedIn(paused)).toMatchObject({ status: "proposed", posted: true });
    sign(CO_SIGNER);
    expect((await continueRun(paused)).status).toBe("completed");
    expect(sentSignatures()).toBe(signatureOf(WALLET) + signatureOf(CO_SIGNER).slice(2));
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });
});

describe("the service says it was executed, without a hash yet", () => {
  const executedWithoutHash = async () => {
    const paused = await run(makeRun(swap()));
    Object.assign(lastPosted(), { isExecuted: true, isSuccessful: true });
    return paused;
  };

  test("the chain shows it: settled", async () => {
    const paused = await executedWithoutHash();
    useNonce(lastPosted().safeTxHash, h(50), true);
    const read = vi.mocked(readSafeInfo).getMockImplementation() as typeof readSafeInfo;
    // The executor's own look gets a node that is behind, so the send path has to find it.
    vi.mocked(readSafeInfo).mockImplementationOnce(async (...args) => ({ ...(await read(...args)), nonce: 7 }));

    const done = await continueRun(paused);

    expect(done.results["swap-1"]).toMatchObject({ status: "success", transactionHash: h(50) });
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  test("the chain doesn't show it yet: pauses without sending, and Continue settles it later", async () => {
    const paused = await executedWithoutHash();
    sign(CO_SIGNER);

    const again = await continueRun(paused);
    // Not the code of a run that waits for signatures: the page has to say why Continue did nothing.
    expect(codeOf(again)).toBe("EXTERNAL_API_ERROR");
    expect(savedIn(again)).toMatchObject({ status: "proposed", safeTxHash: lastPosted().safeTxHash });
    expect(savedIn(again)?.confirmations).toHaveLength(2);
    expect(sendTransaction).not.toHaveBeenCalled();

    useNonce(lastPosted().safeTxHash, h(50), true);
    lastPosted().transactionHash = h(50);
    expect((await continueRun(again)).status).toBe("completed");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(sendTransaction).not.toHaveBeenCalled();
  });
});

describe("Ask again, from a request that is still saved as waiting", () => {
  test("one click settles the old request and posts the new one, at a fresh price", async () => {
    const paused = await run(makeRun(swap()));
    useNonce(h(99), h(50), false);
    expect(savedIn(paused)?.status).toBe("proposed");

    const asked = await askAgain(paused);

    expect(codeOf(asked)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(getSwapQuote).toHaveBeenCalledTimes(1);
    expect(proposeSafeTx).toHaveBeenCalledTimes(2);
    expect(savedIn(asked)).toMatchObject({ safeNonce: 8, status: "proposed" });
    expect(savedIn(asked)?.outcome).toBeUndefined();
    expect(savedIn(asked)?.safeTxHash).not.toBe(savedIn(paused)?.safeTxHash);
  });

  test("the price fell too far: nobody signs, and the next Ask again accepts it", async () => {
    const paused = await run(makeRun(swap()));
    useNonce(h(99), h(50), false);
    vi.mocked(getSwapQuote).mockImplementation(async (_in, out) => ({ ...out, amount: 100n }));

    const drifted = await askAgain(paused);
    expect(codeOf(drifted)).toBe("SLIPPAGE_EXCEEDED");
    expect(savedIn(drifted)).toMatchObject({ status: "superseded", outcome: "replaced" });
    expect(signSafeTx).toHaveBeenCalledTimes(1);

    expect(codeOf(await askAgain(drifted))).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(signSafeTx).toHaveBeenCalledTimes(2);
  });

  test("it was executed after all: settled, without a new request", async () => {
    const paused = await run(makeRun(swap()));
    useNonce(lastPosted().safeTxHash, h(50), true);
    expect((await askAgain(paused)).status).toBe("completed");
    expect(proposeSafeTx).toHaveBeenCalledTimes(1);
  });

  test("the chain can't prove it: no new request", async () => {
    const paused = await run(makeRun(swap()));
    useNonce(h(99), h(50), false);
    world.logs = [];
    const unsure = await askAgain(paused);
    expect(codeOf(unsure)).toBe("SEND_UNCERTAIN");
    expect(savedIn(unsure)?.outcome).toBeUndefined();
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });

  test("a node that is behind: no new request", async () => {
    const paused = await run(makeRun(swap()));
    useNonce(h(99), h(50), false);
    const replaced = await continueRun(paused);
    world.nonces = [7, 7];
    const behind = await askAgain(replaced);
    expect(codeOf(behind)).toBe("EXTERNAL_API_ERROR");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });

  test("it only counts for the request the person saw", async () => {
    const paused = await run(makeRun(swap()));
    useNonce(h(99), h(50), false);
    expect(codeOf(await continueRun(paused, h(98)))).toBe("SAFE_TX_SUPERSEDED");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });
});

describe("a payment from a Safe", () => {
  const pay = (): TransactionStep => ({
    id: "pay",
    type: "transfer",
    status: "pending",
    chainId: 1,
    inputTokens: [makeToken(USDC, 900n, 1, inSafe)],
    outputToken: makeToken(USDC, 800n, 1, { walletAddress: RECEIVER }),
    exactAmount: 800n,
    execution: execution("b1"),
  });
  const paymentRun = () => ({
    ...makeRun(pay()),
    kind: "payment" as const,
    destinationToken: makeToken(USDC, 0n, 1, inSafe),
    payment: { recipient: RECEIVER, amount: 800n, recipientIsOwn: false },
  });
  const failureLog = (safeTxHash: Hex) => ({
    ...executionLog(safeTxHash, h(50)),
    topics: [toEventSelector("ExecutionFailure(bytes32,uint256)")],
  });
  /** Signed by enough owners and sent, but no receipt came. */
  async function sentWithoutReceipt() {
    world.balances[USDC] = 900n;
    const paused = await run(paymentRun());
    sign(CO_SIGNER);
    sendTransaction.mockResolvedValueOnce(h(40));
    vi.mocked(waitForTransactionReceipt).mockRejectedValueOnce(new Error("Timed out while waiting"));
    const timedOut = await continueRun(paused);
    expect(codeOf(timedOut, "pay")).toBe("TIMEOUT");
    expect(timedOut.plan[0].attempt?.sent).toHaveLength(1);
    return timedOut;
  }

  test("sent without a receipt, then replaced: it says so, and asking again makes one new request", async () => {
    const sent = await sentWithoutReceipt();
    useNonce(h(99), h(50), false);

    const replaced = await continueRun(sent);
    expect(codeOf(replaced, "pay")).toBe("SAFE_TX_SUPERSEDED");
    expect(signSafeTx).toHaveBeenCalledTimes(1);

    const asked = await askAgain(sent);
    expect(codeOf(asked, "pay")).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(asked.plan[0].attempt).toBeUndefined();
    expect(savedIn(asked)).toMatchObject({ safeNonce: 8, status: "proposed" });
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("sent without a receipt, executed, and it paid nothing: the same", async () => {
    const sent = await sentWithoutReceipt();
    useNonce(h(99), h(50), false);
    world.logs = [failureLog(lastPosted().safeTxHash)];

    const failed = await continueRun(sent);
    expect(failed.status).toBe("paused");
    expect(codeOf(failed, "pay")).not.toBe("PAYMENT_UNCERTAIN");
    expect(savedIn(failed)).toMatchObject({ status: "superseded", outcome: "failed" });
    expect(signSafeTx).toHaveBeenCalledTimes(1);

    expect(codeOf(await askAgain(failed), "pay")).toBe("SAFE_CONFIRMATION_TIMEOUT");
    expect(signSafeTx).toHaveBeenCalledTimes(2);
  });

  test("the chain can't prove what used the number: uncertain, no new request, and the money can't be called kept", async () => {
    const sent = await sentWithoutReceipt();
    useNonce(h(99), h(50), false);
    world.logs = [];
    const unsure = await askAgain(sent);
    expect(codeOf(unsure, "pay")).toBe("PAYMENT_UNCERTAIN");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(await provenUnpaid(unsure)).toBeNull();
    expect(withKeptMoney(unsure)).toBeNull();

    // The chain answers later.
    world.logs = [executionLog(h(99), h(50))];
    expect(codeOf(await askAgain(unsure), "pay")).toBe("SAFE_CONFIRMATION_TIMEOUT");
  });

  test("an earlier version of it was executed: paid, whatever was asked", async () => {
    const sent = await sentWithoutReceipt();
    const record = savedIn(sent);
    if (!record) throw new Error("no record");
    const proposals = { b1: { ...record, replacedTxHashes: [h(77)] } };
    const state = { ...sent, metadata: { safe: { proposals } } };
    useNonce(h(77), h(50), false);
    expect(await provenUnpaid(state)).toBeNull();
    const done = await askAgain(state);
    expect(done.status).toBe("completed");
    expect(done.payment?.outcome).toBe("paid");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });

  test("keeping the money needs the same proof, and sends nothing", async () => {
    const sent = await sentWithoutReceipt();
    expect(await provenUnpaid(sent)).toBeNull(); // it can still be executed
    useNonce(h(99), h(50), false);
    expect(withKeptMoney(sent)).toBeNull();

    const proven = await provenUnpaid(sent);
    const kept = proven && withKeptMoney(proven);
    expect(kept).toMatchObject({ status: "partial", payment: { outcome: "not-sent" } });
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(signSafeTx).toHaveBeenCalledTimes(1);
  });

  test("never called kept after the person sent it again before", async () => {
    const sent = await sentWithoutReceipt();
    useNonce(h(99), h(50), false);
    const payment = { ...paymentRun().payment, earlierTries: [{ at: 1, hashes: [h(39)], sameNonce: false }] };
    expect(await provenUnpaid({ ...sent, payment })).toBeNull();
  });

  test("the money is gone when asking again: short, nobody signs, and it can be kept", async () => {
    const sent = await sentWithoutReceipt();
    useNonce(h(99), h(50), false);
    world.balances[USDC] = 100n;
    const short = await askAgain(sent);
    expect(codeOf(short, "pay")).toBe("PAYMENT_SHORTFALL");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(withKeptMoney(short)).toMatchObject({ status: "partial" });
  });
});

// The Safe takes the sentinel from its owner for any hash, so what we sent with it stays valid at the next number.
describe("one signature is enough, and the owner sends: a pending send outlives its number", () => {
  const alone = (step: TransactionStep, over = {}): TransactionStep => ({
    ...step,
    execution: { ...execution("b1"), threshold: 1, ...over },
  });
  const pay = (): TransactionStep => ({
    id: "pay",
    type: "transfer",
    status: "pending",
    chainId: 1,
    inputTokens: [makeToken(USDC, 900n, 1, inSafe)],
    outputToken: makeToken(USDC, 800n, 1, { walletAddress: RECEIVER }),
    exactAmount: 800n,
  });
  const paymentRun = (over = {}): ConsolidationState => ({
    ...makeRun(alone(pay(), over)),
    kind: "payment",
    accounts: { [SAFE]: { kind: "safe", address: SAFE, ownerAddress: WALLET, deployments: {}, fetchedAt: 0 } },
    destinationToken: makeToken(USDC, 0n, 1, inSafe),
    payment: { recipient: RECEIVER, amount: 800n, recipientIsOwn: false },
  });
  const runs = { pay: paymentRun, "swap-1": (over = {}) => makeRun(alone(swap(), over)) };
  type Id = keyof typeof runs;
  const sentNonces = () => sendTransaction.mock.calls.map(([{ nonce }]) => nonce);

  /** Our send gets no receipt and stays pending at wallet nonce 5. */
  async function pending(id: Id, over = {}) {
    world.shown.set(h(40), 5);
    world.threshold = 1;
    world.balances[USDC] = 900n;
    sendTransaction.mockResolvedValueOnce(h(40));
    vi.mocked(waitForTransactionReceipt).mockRejectedValueOnce(new Error("Timed out while waiting"));
    const timedOut = await run(runs[id](over));
    expect(codeOf(timedOut, id)).toBe("TIMEOUT");
    expect(sentNonces()).toEqual([5]);
    return timedOut;
  }
  /** Another owner executes something else at the number of our request. */
  const replace = () => useNonce(h(99), h(50), false);
  /** The wallet used nonce 5 for something that isn't the hash we know. */
  function useWalletNonce(tx: object) {
    world.nonces.push(nonce());
    world.walletTxs.push({ block: world.nonces.length - 1, nonce: 5, tx });
    world.walletNonce = 6;
  }

  test("a payment: every Retry stays uncertain, and nothing says that it didn't go out", async () => {
    let state = await pending("pay");
    replace();
    for (let i = 0; i < 3; i++) {
      state = await continueRun(state);
      expect(codeOf(state, "pay")).toBe("PAYMENT_UNCERTAIN");
      expect(savedIn(state)?.outcome).toBeUndefined();
      expect(await provenUnpaid(state)).toBeNull();
      expect(withKeptMoney(state)).toBeNull();
      expect(moneyPlace(state)).toBeNull();
      expect(runOutcome(state).steps.get("pay")?.mayBeSent).toBe(true);
    }
    expect(codeOf(await askAgain(state), "pay")).toBe("PAYMENT_UNCERTAIN");
    expect(sentNonces()).toEqual([5]);
  });

  test("a payment that the person sends again goes out at the same wallet nonce, so only one can pay", async () => {
    const sent = await pending("pay");
    replace();
    const unsure = await continueRun(sent);
    expect((await sendPaymentAgain(unsure)).status).toBe("completed");
    expect(sentNonces()).toEqual([5, 5]);
  });

  test("a swap: what is sent again has the same wallet nonce", async () => {
    let state = await pending("swap-1");
    replace();
    for (let i = 0; i < 3; i++) {
      expect(moneyPlace(state)).toBeNull();
      state = await continueRun(state);
      expect(codeOf(state)).toBe("SEND_UNCERTAIN");
      expect(savedIn(state)?.outcome).toBeUndefined();
    }
    state = await goOn(state);
    expect(state.status).toBe("completed");
    expect(sentNonces()).toEqual([5, 5]);
  });

  test.each<Id>(["pay", "swap-1"])("%s: another transaction used the wallet's nonce, so it may go on", async (id) => {
    const sent = await pending(id);
    replace();
    useWalletNonce({ hash: h(60), to: RECEIVER, input: "0x" });
    const replaced = await continueRun(sent);
    expect(codeOf(replaced, id)).toBe("SAFE_TX_SUPERSEDED");
    expect(savedIn(replaced)?.outcome).toBe("replaced");
    if (id === "pay") expect(await provenUnpaid(sent)).not.toBeNull();
    expect((await continueRun(replaced)).status).toBe("completed");
    expect(sentNonces()).toEqual([5, 6]);
  });

  test.each<Id>(["pay", "swap-1"])("%s: but not when no node showed ours: it can have another nonce", async (id) => {
    const sent = await pending(id);
    world.shown.clear();
    updateSends([openSends()[0].id], ({ isNonceSeen: _, ...send }) => send);
    replace();
    useWalletNonce({ hash: h(60), to: RECEIVER, input: "0x" });
    const unsure = await continueRun(sent);
    expect(codeOf(unsure, id)).toBe(id === "pay" ? "PAYMENT_UNCERTAIN" : "SEND_UNCERTAIN");
    expect(savedIn(unsure)?.outcome).toBeUndefined();
    expect(sentNonces()).toEqual([5]);
  });

  test.each<Id>(["pay", "swap-1"])("%s: ours was mined and did nothing, so it may go on", async (id) => {
    const sent = await pending(id);
    replace();
    world.walletNonce = 6;
    world.receipts.set(h(40), { status: "reverted", to: SAFE, transactionHash: h(40), logs: [] });
    expect((await continueRun(await continueRun(sent))).status).toBe("completed");
    expect(sentNonces()).toEqual([5, 6]);
  });

  test("sped up in the wallet, it landed at the next number under another hash: paid, not sent again", async () => {
    const sent = await pending("pay");
    replace();
    const { to, data } = sendTransaction.mock.calls[0][0];
    useNonce(h(98), h(61), false);
    useWalletNonce({ hash: h(61), to, input: data });
    const done = await continueRun(sent);
    expect(done.status).toBe("completed");
    expect(done.results.pay.transactionHash).toBe(h(61));
    expect(sentNonces()).toEqual([5]);
  });

  test.each<[Id, string]>([
    ["pay", "PAYMENT_UNCERTAIN"],
    ["swap-1", "SEND_UNCERTAIN"],
  ])("%s: nobody can tell what used the wallet's nonce: it stops", async (id, code) => {
    const sent = await pending(id);
    replace();
    world.walletNonce = 6; // and the node has no transaction for it
    let state = await continueRun(sent);
    expect(codeOf(state, id)).toBe(code);
    state = await continueRun(state);
    expect(codeOf(state, id)).toBe(code);
    expect(sentNonces()).toEqual([5]);
  });

  test.each<[Id, string]>([
    ["pay", "PAYMENT_UNCERTAIN"],
    ["swap-1", "SEND_UNCERTAIN"],
  ])("%s: its number isn't used yet, but the wallet's nonce can't be read: not sent beside it", async (id, code) => {
    const sent = await pending(id);
    const client = getPublicClient(1);
    vi.mocked(getPublicClient).mockReturnValue({
      ...client,
      getTransactionCount: async () => {
        throw new Error("down");
      },
    } as never);
    expect(codeOf(await continueRun(sent), id)).toBe(code);
    expect(sentNonces()).toEqual([5]);
  });

  test("the number is lost while we wait for our own send: uncertain right away, not replaced", async () => {
    world.threshold = 1;
    world.balances[USDC] = 900n;
    sendTransaction.mockResolvedValueOnce(h(40));
    vi.mocked(waitForTransactionReceipt).mockImplementationOnce(async () => {
      replace();
      throw new Error("Timed out while waiting");
    });
    const state = await run(paymentRun());
    expect(codeOf(state, "pay")).toBe("PAYMENT_UNCERTAIN");
    expect(codeOf(await continueRun(state), "pay")).toBe("PAYMENT_UNCERTAIN");
    expect(sentNonces()).toEqual([5]);
  });

  test("two signatures, one of them the sentinel of who sends: the threshold can drop, so it isn't over", async () => {
    const sent = await pending("swap-1");
    const saved = savedIn(sent);
    if (!saved) throw new Error("no request");
    saved.confirmations.push({ owner: CO_SIGNER, signature: "0x5170" });
    saved.threshold = 2;
    world.threshold = 2;
    replace();
    expect(codeOf(await continueRun(sent))).toBe("SEND_UNCERTAIN");
    expect(savedIn(sent)?.outcome).toBeUndefined();
    expect(sentNonces()).toEqual([5]);
  });

  test("sent again by choice when nobody can tell: it goes out once more, and never a third time by itself", async () => {
    const sent = await pending("pay");
    replace();
    world.walletNonce = 6; // and the node has no transaction for it
    const unsure = await continueRun(sent);
    sendTransaction.mockResolvedValueOnce(h(41));
    vi.mocked(waitForTransactionReceipt).mockRejectedValueOnce(new Error("Timed out while waiting"));
    const second = await sendPaymentAgain(unsure);
    expect(sentNonces()).toEqual([5, 6]);
    expect(savedIn(second)?.outcome).toBeUndefined();
    expect(await provenUnpaid(second)).toBeNull();
    useNonce(h(97), h(51), false);
    expect(codeOf(await continueRun(second), "pay")).toBe("PAYMENT_UNCERTAIN");
    expect(sentNonces()).toEqual([5, 6]);
  });

  test("sent again by choice, and that one is proven over: the next one asks about the first again", async () => {
    const sent = await pending("pay");
    replace();
    world.walletNonce = 6; // and the node has no transaction for it
    const unsure = await continueRun(sent);
    sendTransaction.mockResolvedValueOnce(h(41));
    vi.mocked(waitForTransactionReceipt).mockRejectedValueOnce(new Error("Timed out while waiting"));
    const second = await sendPaymentAgain(unsure);
    useNonce(h(97), h(51), false);
    world.walletNonce = 7;
    world.receipts.set(h(41), { status: "reverted", to: SAFE, transactionHash: h(41), logs: [] });
    const replaced = await continueRun(second);
    expect(codeOf(replaced, "pay")).toBe("SAFE_TX_SUPERSEDED");
    // Nobody can tell yet what became of the first one, so it asks about that once more.
    const asked = await continueRun(replaced);
    expect([codeOf(asked, "pay"), sentNonces()]).toEqual(["PAYMENT_UNCERTAIN", [5, 6]]);
    expect((await sendPaymentAgain(asked)).status).toBe("completed");
    expect(sentNonces()).toEqual([5, 6, 7]);
  });

  test("its number isn't used yet: once the person chose that, it goes out at the same wallet nonce", async () => {
    const unsure = await continueRun(await pending("pay"));
    expect([codeOf(unsure, "pay"), sentNonces()]).toEqual(["PAYMENT_UNCERTAIN", [5]]);
    expect((await sendPaymentAgain(unsure)).status).toBe("completed");
    expect(sentNonces()).toEqual([5, 5]);
  });

  test("the Safe needs more signatures since: no request goes to the others while ours is pending", async () => {
    const sent = await pending("swap-1");
    world.threshold = 2;
    replace();
    const state = await continueRun(await continueRun(sent));
    expect(codeOf(state)).toBe("SEND_UNCERTAIN");
    expect(proposeSafeTx).not.toHaveBeenCalled();
    expect(sentNonces()).toEqual([5]);
  });

  test("another wallet has to send it now: it can't replace ours, so it stops", async () => {
    const sent = await pending("swap-1");
    sent.plan[0].execution = { ...execution("b1"), threshold: 1, executorAddress: THIRD };
    expect(codeOf(await continueRun(sent))).toBe("SEND_UNCERTAIN");
    expect(sentNonces()).toEqual([5]);
  });

  test.each<Id>(["pay", "swap-1"])(
    "%s, sent by another wallet: the owner's signature is for one number, so it may go on",
    async (id) => {
      const sent = await pending(id, { executorAddress: THIRD });
      expect(signSafeTx).toHaveBeenCalledTimes(1);
      replace();
      const replaced = await continueRun(sent);
      expect(codeOf(replaced, id)).toBe("SAFE_TX_SUPERSEDED");
      expect(savedIn(replaced)?.outcome).toBe("replaced");
      expect((await continueRun(replaced)).status).toBe("completed");
      expect(sendTransaction).toHaveBeenCalledTimes(2);
    },
  );

  // The Safe's number changes between two versions of one step, but they share the wallet's nonce.
  describe.each(["swap", "route"] as const)(
    "a %s that went out twice at one wallet nonce, with other calls",
    (type) => {
      const SECOND = { to: ROUTER, data: "0xabad1dea" as Hex };
      beforeEach(() => {
        vi.mocked(getOwnQuote).mockImplementation(async (input, target) => ({
          route: {
            chainId: 1,
            tokenIn: input.token,
            tokenOut: target.token,
            amountIn: input.amount,
            amountOut: 900n,
            hops: [],
            gasUnits: 1n,
          },
          output: { ...target, amount: 900n },
          gasUnits: 1n,
          settler: ROUTER,
        }));
      });
      /** From now on the step is built with other calls, as with a fresh quote. */
      function buildWith(call: typeof SECOND) {
        vi.mocked(buildRouteCalls).mockResolvedValue({ calls: [call], minOutput: 1n });
        vi.mocked(executeDeloraSwap).mockImplementation(async (tokens, out, sendCalls, hints) => {
          const [transactionHash] = await sendCalls("swap", 1, tokens[0].walletAddress, [call], "atomic-steps", hints);
          return { amount: out.amount, transactionHash };
        });
      }
      const dataOf = (index: number): Hex => sendTransaction.mock.calls[index][0].data;
      /** What was asked for then is mined at the Safe's next number, under a hash that we don't know. */
      function land(index: number, amount: bigint) {
        useNonce(h(98), h(61), true, amount);
        world.balances[DAI] = 2000n; // enough left to do it again
        useWalletNonce({ hash: h(61), to: SAFE, input: dataOf(index) });
      }
      const timeOut = (hash: Hex) => {
        world.shown.set(hash, 5);
        sendTransaction.mockResolvedValueOnce(hash);
        vi.mocked(waitForTransactionReceipt).mockRejectedValueOnce(new Error("Timed out while waiting"));
      };
      /** The first is pending, and its number in the Safe is used by something else. */
      async function first() {
        world.threshold = 1;
        world.balances[DAI] = 3000n;
        timeOut(h(40));
        const sent = await run(makeRun(alone(type === "swap" ? swap() : route())));
        expect(codeOf(sent)).toBe("TIMEOUT");
        replace();
        buildWith(SECOND);
        return sent;
      }
      /** Both are pending at nonce 5. */
      async function both() {
        const sent = await first();
        timeOut(h(41));
        const second = await lookAndGoOn(sent);
        expect(codeOf(second)).toBe("TIMEOUT");
        expect(sentNonces()).toEqual([5, 5]);
        expect(dataOf(1)).not.toBe(dataOf(0));
        return second;
      }
      function expectSettled(state: ConsolidationState, amount: bigint) {
        expect(state.status).toBe("completed");
        expect(state.results["swap-1"]).toMatchObject({ transactionHash: h(61), actualOutput: { amount } });
        expect(sentNonces()).toEqual([5, 5]);
      }

      test("the first one wins: settled with what it delivered", async () => {
        const state = await both();
        land(0, 870n);
        expectSettled(await continueRun(state), 870n);
      });

      test("the second one wins: settled with what it delivered", async () => {
        const state = await both();
        land(1, 880n);
        expectSettled(await continueRun(state), 880n);
      });

      test("the first one wins while the wallet asks for the second", async () => {
        const sent = await first();
        sendTransaction.mockImplementationOnce(async () => {
          land(0, 870n);
          throw new Error("nonce too low: next nonce 6, tx nonce 5");
        });
        const state = await lookAndGoOn(sent);
        expect(codeOf(state)).toBe("SEND_UNCERTAIN");
        expectSettled(await continueRun(state), 870n);
      });

      test("the second one is refused in the wallet, and then the first one wins", async () => {
        const sent = await first();
        sendTransaction.mockRejectedValueOnce(rejection());
        const state = await lookAndGoOn(sent);
        expect(codeOf(state)).toBe("USER_REJECTED");
        land(0, 870n);
        expectSettled(await continueRun(state), 870n);
      });

      test("the first of three wins", async () => {
        const state = await both();
        useNonce(h(97), h(51), false);
        buildWith({ to: ROUTER, data: "0x0badf00d" });
        timeOut(h(42));
        const third = await lookAndGoOn(state);
        expect(sentNonces()).toEqual([5, 5, 5]);
        land(0, 870n);
        const done = await continueRun(third);
        expect(done.results["swap-1"]).toMatchObject({ transactionHash: h(61), actualOutput: { amount: 870n } });
        expect(sentNonces()).toEqual([5, 5, 5]);
      });

      test.each([
        ["a payment from the wallet", { to: RECEIVER, input: "0x" }],
        ["something else in this Safe", { to: SAFE, input: "other" }],
      ])("%s takes the nonce: it may go on", async (_, tx) => {
        const state = await both();
        const other = encodeFunctionData({
          abi: EXEC_ABI,
          functionName: "execTransaction",
          args: [RECEIVER, 1n, "0x", 0, 0n, 0n, 0n, RECEIVER, RECEIVER, "0x"],
        });
        useNonce(h(97), h(62), false);
        useWalletNonce({ hash: h(62), ...tx, ...(tx.input === "other" ? { input: other } : {}) });
        const replaced = await continueRun(state);
        expect(codeOf(replaced)).toBe("SAFE_TX_SUPERSEDED");
        expect((await continueRun(replaced)).status).toBe("completed");
        expect(sentNonces()).toEqual([5, 5, 6]);
      });

      test("one of them was mined under an unknown hash and did nothing: it may go on", async () => {
        const state = await both();
        useWalletNonce({ hash: h(63), to: SAFE, input: dataOf(0) });
        world.receipts.set(h(63), { status: "reverted", to: SAFE, transactionHash: h(63), logs: [] });
        const replaced = await continueRun(state);
        expect(replaced.status).toBe("completed");
        expect(sentNonces()).toEqual([5, 5, 6]);
      });

      test("saved by a version that kept no earlier calls: nobody can tell, so it stops", async () => {
        const state = await both();
        delete (savedIn(state) as { sentBefore?: unknown }).sentBefore;
        land(0, 870n);
        for (let i = 0, next = state; i < 3; i++) {
          next = await continueRun(next);
          expect(codeOf(next)).toBe("SEND_UNCERTAIN");
          expect(savedIn(next)?.outcome).toBeUndefined();
        }
        expect(sentNonces()).toEqual([5, 5]);
      });

      test("saved by such a version, and sent again since: the gap isn't forgotten", async () => {
        const state = await both();
        delete (savedIn(state) as { sentBefore?: unknown }).sentBefore;
        useNonce(h(97), h(51), false);
        buildWith({ to: ROUTER, data: "0x0badf00d" });
        timeOut(h(42));
        const third = await lookAndGoOn(state);
        land(0, 870n);
        expect(codeOf(await continueRun(third))).toBe("SEND_UNCERTAIN");
        expect(sentNonces()).toEqual([5, 5, 5]);
      });
    },
  );

  test("a swap whose number isn't used yet: a fresh version has the same wallet nonce, and the first can still win", async () => {
    const sent = await pending("swap-1");
    world.balances[DAI] = 3000n;
    world.reverts = "GS013"; // the first one's calls would fail now
    sendTransaction.mockResolvedValueOnce(h(41));
    vi.mocked(waitForTransactionReceipt).mockRejectedValueOnce(new Error("Timed out while waiting"));
    const second = await lookAndGoOn(sent);
    expect(sentNonces()).toEqual([5, 5]);
    expect(savedIn(second)).toMatchObject({ safeNonce: 7, replacedTxHashes: [savedIn(sent)?.safeTxHash] });
    useNonce(savedIn(sent)?.safeTxHash as Hex, h(61), true, 870n);
    world.balances[DAI] = 2000n;
    useWalletNonce({ hash: h(61), to: SAFE, input: sendTransaction.mock.calls[0][0].data });
    const done = await continueRun(second);
    expect(done.results["swap-1"]).toMatchObject({ transactionHash: h(61), actualOutput: { amount: 870n } });
    expect(sentNonces()).toEqual([5, 5]);
  });

  test("the first went out with the sentinel and the next with a signature: the first still counts", async () => {
    const sent = await pending("swap-1");
    world.balances[DAI] = 3000n;
    const saved = savedIn(sent);
    if (!saved) throw new Error("no request");
    saved.posted = true; // so the next version gets a real signature
    world.reverts = "GS013";
    sendTransaction.mockResolvedValueOnce(h(41));
    vi.mocked(waitForTransactionReceipt).mockRejectedValueOnce(new Error("Timed out while waiting"));
    const second = await lookAndGoOn(sent);
    // Once for the posted request, which may not go out with the sentinel any more, and once for its replacement.
    expect(signSafeTx).toHaveBeenCalledTimes(2);
    expect(sentNonces()).toEqual([5, 5]);
    world.reverts = undefined;
    replace();
    useNonce(h(98), h(61), true, 870n);
    world.balances[DAI] = 2000n;
    useWalletNonce({ hash: h(61), to: SAFE, input: sendTransaction.mock.calls[0][0].data });
    expect((await continueRun(second)).results["swap-1"]).toMatchObject({ transactionHash: h(61) });
    expect(sentNonces()).toEqual([5, 5]);
  });

  test("the others can execute the first request: its replacement gets a signature that is only for its number", async () => {
    world.threshold = 2;
    const asked = await run(makeRun(swap()));
    expect(codeOf(asked)).toBe("SAFE_CONFIRMATION_TIMEOUT");
    world.threshold = 1;
    world.reverts = "GS013";
    const done = await continueRun(asked);
    expect(done.status).toBe("completed");
    expect(signSafeTx).toHaveBeenCalledTimes(2);
    expect(sentSignatures()).toBe(signatureOf(WALLET));
  });
});
