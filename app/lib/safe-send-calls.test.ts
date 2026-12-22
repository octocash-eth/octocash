import type { Address, Hex } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { ConsolidationState, SafeProposalRecord, TransactionStep } from "./types";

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
vi.mock("./send-calls", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./send-calls")>()),
  prepareSendCalls: vi.fn(),
  switchChain: vi.fn(),
}));
vi.mock("./public-client", () => ({
  getPublicClient: vi.fn(),
  retryOnRateLimit: (fn: () => unknown) => fn(),
}));
// To see that nothing waits inside the run.
vi.mock("./cctp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cctp")>()),
  abortableSleep: vi.fn(async () => {
    throw new Error("waited inside the run");
  }),
}));

import { getPendingSafeTxs, getSafeTx, proposeSafeTx, type SafeServiceTx } from "./api/safe-transaction-service";
import { abortableSleep } from "./cctp";
import { createTransactionError, SendUncertainError } from "./errors";
import { getPublicClient } from "./public-client";
import { approvedHashSignature, mayBePosted, readSafeInfo, SafeQueueBlockedError, signSafeTx } from "./safe";
import { nextSafeNonce, prepareStepSendCalls, type SafeStepHooks, type StepSendHooks } from "./safe-send-calls";
import { prepareSendCalls, SendCallsError } from "./send-calls";
import { stepGate } from "./send-gate";

const SAFE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const CO_SIGNER = "0x2222222222222222222222222222222222222222" as Address;
const EOA = "0x3333333333333333333333333333333333333333" as Address;
const EXECUTOR = "0x4444444444444444444444444444444444444444" as Address;
const CALLS = [{ to: EOA, data: "0xabcdef" as Hex, value: 0n }];

const walletClient = { account: { address: OWNER } } as never;

function makeStep(threshold: number, withExecution = true, executorAddress?: Address): TransactionStep {
  return {
    id: "step-1",
    type: "swap",
    status: "executing",
    chainId: 10,
    inputTokens: [{ token: EOA, amount: 10n, chainId: 10, walletAddress: SAFE, symbol: "AAA", decimals: 18 }],
    outputToken: { token: EOA, amount: 5n, chainId: 10, walletAddress: SAFE, symbol: "USDC", decimals: 6 },
    ...(withExecution
      ? {
          execution: {
            via: "safe" as const,
            safeAddress: SAFE,
            ownerAddress: OWNER,
            ...(executorAddress ? { executorAddress } : {}),
            threshold,
            safeVersion: "1.4.1",
            batchId: "batch-1",
          },
        }
      : {}),
  };
}

function makeState(step: TransactionStep, proposal?: SafeProposalRecord): ConsolidationState {
  return {
    id: "c1",
    plan: [step],
    currentStepIndex: 0,
    status: "executing",
    results: {},
    sourceTokens: [],
    destinationToken: step.outputToken,
    ...(proposal ? { metadata: { safe: { proposals: { "batch-1": proposal } } } } : {}),
    createdAt: 0,
    updatedAt: 0,
  };
}

function makeHooks(state: ConsolidationState): StepSendHooks & { persisted: SafeProposalRecord[] } {
  const persisted: SafeProposalRecord[] = [];
  const safe: SafeStepHooks = {
    getProposal: () => state.metadata?.safe?.proposals?.["batch-1"],
    persistProposal: (record) => {
      persisted.push(record);
      state.metadata = { ...state.metadata, safe: { proposals: { "batch-1": record } } };
    },
    onProgress: vi.fn(),
  };
  return {
    persisted,
    safe,
    smart: { getBundle: () => undefined, persistBundle: vi.fn(), onProgress: vi.fn() },
    gate: stepGate(state.plan[0], state, { walletClient, save: () => true }),
  };
}

const eoaSend = vi.fn();

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.mocked(prepareSendCalls).mockReturnValue(eoaSend);
  eoaSend.mockResolvedValue(["0xexechash", [[]]]);
  vi.mocked(readSafeInfo).mockResolvedValue({
    address: SAFE,
    owners: [OWNER, CO_SIGNER],
    threshold: 1,
    nonce: 7,
    version: "1.4.1",
  });
  vi.mocked(signSafeTx).mockResolvedValue("0x5170" as Hex);
  vi.mocked(getSafeTx).mockResolvedValue(null);
  vi.mocked(getPendingSafeTxs).mockReset().mockResolvedValue([]);
  vi.mocked(proposeSafeTx).mockReset().mockResolvedValue(undefined);
  vi.mocked(getPublicClient).mockReturnValue({
    getTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs: [{ address: EOA }] }),
  } as never);
});

describe("prepareStepSendCalls routing", () => {
  test("steps without an execution tag take the EOA path untouched", async () => {
    const step = makeStep(1, false);
    const state = makeState(step);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, makeHooks(state));

    await sendCalls("swap", 10, EOA, CALLS, "atomic-steps", undefined);

    expect(eoaSend).toHaveBeenCalledWith("swap", 10, EOA, CALLS, "atomic-steps", undefined);
    expect(readSafeInfo).not.toHaveBeenCalled();
  });

  test("non-Safe senders on a tagged step (e.g. owner-EOA claims) also pass through", async () => {
    const step = makeStep(1);
    const state = makeState(step);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, makeHooks(state));

    await sendCalls("mint", 10, OWNER, CALLS, "atomic-multicall", undefined);

    expect(eoaSend).toHaveBeenCalledWith("mint", 10, OWNER, CALLS, "atomic-multicall", undefined);
    expect(readSafeInfo).not.toHaveBeenCalled();
  });
});

describe("1/1 fast path", () => {
  test("executes immediately via approved-hash: no signature popup, no service round-trip", async () => {
    const step = makeStep(1);
    const state = makeState(step);
    const hooks = makeHooks(state);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, hooks);

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined);

    expect(hash).toBe("0xexechash");
    expect(signSafeTx).not.toHaveBeenCalled();
    expect(proposeSafeTx).not.toHaveBeenCalled();
    // The one on-chain tx is execTransaction to the Safe, sent by the owner.
    const [txId, chainId, from, calls] = eoaSend.mock.calls[0];
    expect([txId, chainId, from]).toEqual(["swap", 10, OWNER]);
    expect(calls[0].to).toBe(SAFE);
    expect(calls[0].data).toContain("6a761202"); // execTransaction selector
    // Approved-hash sentinel for the executing owner is embedded in the calldata.
    expect(calls[0].data).toContain(approvedHashSignature(OWNER).slice(2, 42).toLowerCase());
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "executed", executedTxHash: "0xexechash" });
  });

  test("connected non-owner is rejected before any transaction", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue({
      address: SAFE,
      owners: [CO_SIGNER],
      threshold: 1,
      nonce: 7,
      version: "1.4.1",
    });
    const step = makeStep(1);
    const state = makeState(step);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, makeHooks(state));

    await expect(sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined)).rejects.toThrow(/SafeNotOwnerError/);
    expect(eoaSend).not.toHaveBeenCalled();
  });
});

describe("N-of-M propose-and-pause", () => {
  test("signs, proposes and pauses; trying again executes with both signatures", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue({
      address: SAFE,
      owners: [OWNER, CO_SIGNER],
      threshold: 2,
      nonce: 7,
      version: "1.4.1",
    });
    // First look: only our confirmation; on the retry the co-signer confirmed.
    vi.mocked(getSafeTx)
      .mockResolvedValueOnce({
        safeTxHash: "0x00" as Hex,
        nonce: 7,
        to: EOA,
        value: "0",
        data: "0x",
        operation: 0,
        isExecuted: false,
        isSuccessful: null,
        transactionHash: null,
        confirmations: [{ owner: OWNER, signature: "0x5170" as Hex, signatureType: "EOA" }],
        confirmationsRequired: 2,
      })
      .mockResolvedValueOnce({
        safeTxHash: "0x00" as Hex,
        nonce: 7,
        to: EOA,
        value: "0",
        data: "0x",
        operation: 0,
        isExecuted: false,
        isSuccessful: null,
        transactionHash: null,
        confirmations: [
          { owner: OWNER, signature: "0x5170" as Hex, signatureType: "EOA" },
          { owner: CO_SIGNER, signature: `0x${"11".repeat(65)}` as Hex, signatureType: "EOA" },
        ],
        confirmationsRequired: 2,
      });

    const step = makeStep(2);
    const state = makeState(step);
    const hooks = makeHooks(state);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, hooks);

    await expect(sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined)).rejects.toThrow(
      /SafeConfirmationTimeoutError.*1\/2/,
    );
    expect(getSafeTx).toHaveBeenCalledTimes(1);
    expect(abortableSleep).not.toHaveBeenCalled();
    expect(eoaSend).not.toHaveBeenCalled();

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined);

    expect(hash).toBe("0xexechash");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(proposeSafeTx).toHaveBeenCalledTimes(1);
    const proposePayload = vi.mocked(proposeSafeTx).mock.calls[0][2];
    expect(proposePayload).toMatchObject({ nonce: 7, sender: OWNER, signature: "0x5170" });
    // Proposal persisted BEFORE the pause; final record executed.
    expect(hooks.persisted[0]).toMatchObject({ status: "proposed", safeNonce: 7, threshold: 2 });
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "executed" });
    // The exec calldata carries the co-signer's signature too.
    const execData = eoaSend.mock.calls[0][3][0].data as string;
    expect(execData).toContain("11".repeat(65));
  });

  test("detects execution by someone else and settles from their receipt", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue({
      address: SAFE,
      owners: [OWNER, CO_SIGNER],
      threshold: 2,
      nonce: 7,
      version: "1.4.1",
    });
    vi.mocked(getSafeTx).mockResolvedValue({
      safeTxHash: "0x00" as Hex,
      nonce: 7,
      to: EOA,
      value: "0",
      data: "0x",
      operation: 0,
      isExecuted: true,
      isSuccessful: true,
      transactionHash: "0xsomeoneelse" as Hex,
      confirmations: [],
      confirmationsRequired: 2,
    });

    const step = makeStep(2);
    const state = makeState(step);
    const hooks = makeHooks(state);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, hooks);

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined);

    expect(hash).toBe("0xsomeoneelse");
    expect(eoaSend).not.toHaveBeenCalled();
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "executed", executedTxHash: "0xsomeoneelse" });
  });

  test("resume: a persisted proposal whose nonce was consumed is superseded", async () => {
    const record: SafeProposalRecord = {
      chainId: 10,
      safeAddress: SAFE,
      stepIds: ["step-1"],
      safeTxHash: `0x${"aa".repeat(32)}` as Hex,
      safeNonce: 6,
      tx: { to: EOA, value: "0", data: "0xabcdef", operation: 0 },
      threshold: 2,
      confirmations: [{ owner: OWNER, signature: "0x5170" as Hex }],
      executor: OWNER,
      proposedAt: 0,
      status: "proposed",
    };
    // On-chain nonce (7) has advanced past the record's (6).
    const step = makeStep(2);
    const state = makeState(step, record);
    const hooks = makeHooks(state);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, hooks);

    await expect(sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined)).rejects.toThrow(
      /SafeTxSupersededError/,
    );
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "superseded" });
    expect(eoaSend).not.toHaveBeenCalled();
  });

  test("resume: a still-pending proposal executes once confirmed", async () => {
    const record: SafeProposalRecord = {
      chainId: 10,
      safeAddress: SAFE,
      stepIds: ["step-1"],
      safeTxHash: `0x${"aa".repeat(32)}` as Hex,
      safeNonce: 7,
      tx: { to: EOA, value: "0", data: "0xabcdef", operation: 0 },
      threshold: 2,
      confirmations: [{ owner: OWNER, signature: "0x5170" as Hex }],
      executor: OWNER,
      proposedAt: 0,
      status: "proposed",
    };
    vi.mocked(getSafeTx).mockResolvedValue({
      safeTxHash: record.safeTxHash,
      nonce: 7,
      to: EOA,
      value: "0",
      data: "0xabcdef",
      operation: 0,
      isExecuted: false,
      isSuccessful: null,
      transactionHash: null,
      confirmations: [
        { owner: OWNER, signature: "0x5170" as Hex, signatureType: "EOA" },
        { owner: CO_SIGNER, signature: `0x${"22".repeat(65)}` as Hex, signatureType: "EOA" },
      ],
      confirmationsRequired: 2,
    });

    const step = makeStep(2);
    const state = makeState(step, record);
    const hooks = makeHooks(state);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, hooks);

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined);

    expect(hash).toBe("0xexechash");
    // No re-sign, no re-propose: the stored proposal carried our signature.
    expect(signSafeTx).not.toHaveBeenCalled();
    expect(proposeSafeTx).not.toHaveBeenCalled();
  });
});

describe("separated executor (owner signs, another wallet submits)", () => {
  test("1/1: the owner signs EIP-712 (no sentinel) and the executor submits execTransaction", async () => {
    const step = makeStep(1, true, EXECUTOR);
    const state = makeState(step);
    const hooks = makeHooks(state);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, hooks);

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined);

    expect(hash).toBe("0xexechash");
    // The sentinel is invalid when msg.sender ≠ owner, so exactly one EIP-712
    // signature is requested FROM THE OWNER — still no service round-trip.
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(vi.mocked(signSafeTx).mock.calls[0][4]).toBe(OWNER);
    expect(proposeSafeTx).not.toHaveBeenCalled();
    // execTransaction goes out from the separate executor, not the owner.
    const [txId, chainId, from, calls] = eoaSend.mock.calls[0];
    expect([txId, chainId, from]).toEqual(["swap", 10, EXECUTOR]);
    expect(calls[0].to).toBe(SAFE);
    expect(calls[0].data).toContain("6a761202"); // execTransaction selector
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "executed", executor: EXECUTOR });
  });

  test("resume: a persisted owner sentinel is foreign to the executor — superseded and rebuilt via EIP-712", async () => {
    const record: SafeProposalRecord = {
      chainId: 10,
      safeAddress: SAFE,
      stepIds: ["step-1"],
      safeTxHash: `0x${"aa".repeat(32)}` as Hex,
      safeNonce: 7,
      tx: { to: EOA, value: "0", data: "0xabcdef", operation: 0 },
      threshold: 1,
      confirmations: [{ owner: OWNER, signature: approvedHashSignature(OWNER) }],
      executor: OWNER,
      proposedAt: 0,
      status: "proposed",
    };
    const step = makeStep(1, true, EXECUTOR);
    const state = makeState(step, record);
    const hooks = makeHooks(state);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, hooks);

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined);

    expect(hash).toBe("0xexechash");
    // The pre-feature sentinel can't validate for the executor: the record is
    // superseded and the step rebuilds with a real owner signature.
    expect(hooks.persisted[0]).toMatchObject({ status: "superseded" });
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(vi.mocked(signSafeTx).mock.calls[0][4]).toBe(OWNER);
    expect(eoaSend.mock.calls[0][2]).toBe(EXECUTOR);
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "executed", executor: EXECUTOR });
  });

  test("N-of-M: proposes with sender = owner and submits execTransaction from the executor", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue({
      address: SAFE,
      owners: [OWNER, CO_SIGNER],
      threshold: 2,
      nonce: 7,
      version: "1.4.1",
    });
    vi.mocked(getSafeTx).mockResolvedValue({
      safeTxHash: "0x00" as Hex,
      nonce: 7,
      to: EOA,
      value: "0",
      data: "0x",
      operation: 0,
      isExecuted: false,
      isSuccessful: null,
      transactionHash: null,
      confirmations: [
        { owner: OWNER, signature: "0x5170" as Hex, signatureType: "EOA" },
        { owner: CO_SIGNER, signature: `0x${"11".repeat(65)}` as Hex, signatureType: "EOA" },
      ],
      confirmationsRequired: 2,
    });

    const step = makeStep(2, true, EXECUTOR);
    const state = makeState(step);
    const hooks = makeHooks(state);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, hooks);

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined);

    expect(hash).toBe("0xexechash");
    // The Transaction Service verifies sender-vs-signature: the proposal is
    // authored by the signing owner even though the executor submits later.
    expect(vi.mocked(proposeSafeTx).mock.calls[0][2]).toMatchObject({ sender: OWNER, signature: "0x5170" });
    expect(eoaSend.mock.calls[0][2]).toBe(EXECUTOR);
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "executed", executor: EXECUTOR });
  });

  test("BUILD validates ownership of the OWNER, not the executor", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue({
      address: SAFE,
      owners: [CO_SIGNER], // the marker's owner is not in the owner set
      threshold: 1,
      nonce: 7,
      version: "1.4.1",
    });
    const step = makeStep(1, true, EXECUTOR);
    const state = makeState(step);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, makeHooks(state));

    await expect(sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined)).rejects.toThrow(
      new RegExp(`SafeNotOwnerError.*${OWNER}`, "s"),
    );
    expect(eoaSend).not.toHaveBeenCalled();
  });
});

describe("stale-proposal refresh", () => {
  test("1/1: an estimate-revert rebuilds fresh calls and executes the replacement immediately", async () => {
    eoaSend
      .mockRejectedValueOnce(new SendCallsError("Transaction would revert: GS013"))
      .mockResolvedValueOnce(["0xfreshhash", [[]]]);
    const rebuildCalls = vi.fn().mockResolvedValue([{ to: EOA, data: "0xfresh" as Hex, value: 0n }]);

    const step = makeStep(1);
    const state = makeState(step);
    const hooks = makeHooks(state);
    hooks.safe.rebuildCalls = rebuildCalls;
    const sendCalls = prepareStepSendCalls(walletClient, step, state, hooks);

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined);

    expect(hash).toBe("0xfreshhash");
    expect(rebuildCalls).toHaveBeenCalledTimes(1);
    expect(eoaSend).toHaveBeenCalledTimes(2);
  });

  test("N-of-M: an estimate-revert proposes freshly-quoted calldata at the same nonce and pauses", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue({
      address: SAFE,
      owners: [OWNER, CO_SIGNER],
      threshold: 2,
      nonce: 7,
      version: "1.4.1",
    });
    const record: SafeProposalRecord = {
      chainId: 10,
      safeAddress: SAFE,
      stepIds: ["step-1"],
      safeTxHash: `0x${"aa".repeat(32)}` as Hex,
      safeNonce: 7,
      tx: { to: EOA, value: "0", data: "0xstale", operation: 0 },
      threshold: 2,
      confirmations: [
        { owner: OWNER, signature: "0x5170" as Hex },
        { owner: CO_SIGNER, signature: `0x${"22".repeat(65)}` as Hex },
      ],
      executor: OWNER,
      proposedAt: 0,
      status: "proposed",
    };
    vi.mocked(getSafeTx).mockResolvedValue(null);
    eoaSend.mockRejectedValueOnce(new SendCallsError("Transaction would revert: GS013"));
    const rebuildCalls = vi.fn().mockResolvedValue([{ to: EOA, data: "0xfresh" as Hex, value: 0n }]);

    const step = makeStep(2);
    const state = makeState(step, record);
    const hooks = makeHooks(state);
    hooks.safe.rebuildCalls = rebuildCalls;
    const sendCalls = prepareStepSendCalls(walletClient, step, state, hooks);

    await expect(sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined)).rejects.toThrow(
      /SafeConfirmationTimeoutError.*1\/2/,
    );
    // The replacement was signed and proposed at the SAME Safe nonce.
    expect(proposeSafeTx).toHaveBeenCalledTimes(1);
    expect(vi.mocked(proposeSafeTx).mock.calls[0][2]).toMatchObject({ nonce: 7 });
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "proposed", safeNonce: 7, refreshed: true });
  });
});

describe("never replacing a transaction that was executed", () => {
  const record = (overrides: Partial<SafeProposalRecord> = {}): SafeProposalRecord => ({
    chainId: 10,
    safeAddress: SAFE,
    stepIds: ["step-1"],
    safeTxHash: `0x${"aa".repeat(32)}` as Hex,
    safeNonce: 6,
    tx: { to: EOA, value: "0", data: "0xabcdef", operation: 0 },
    threshold: 2,
    confirmations: [{ owner: OWNER, signature: "0x5170" as Hex }],
    executor: OWNER,
    proposedAt: 0,
    status: "proposed",
    ...overrides,
  });
  const safeInfo = (nonce: number, threshold = 2) => ({
    address: SAFE,
    owners: [OWNER, CO_SIGNER],
    threshold,
    nonce,
    version: "1.4.1",
  });
  const setup = (threshold: number, existing?: SafeProposalRecord, findExecution?: SafeStepHooks["findExecution"]) => {
    const step = makeStep(threshold);
    const state = makeState(step, existing);
    const hooks = makeHooks(state);
    hooks.safe.findExecution = findExecution;
    return { hooks, sendCalls: prepareStepSendCalls(walletClient, step, state, hooks) };
  };

  test("resume: the nonce was consumed by our own transaction, so it settles", async () => {
    const { hooks, sendCalls } = setup(2, record(), async () => ({ kind: "success", hash: "0xours" }));

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS);

    expect(hash).toBe("0xours");
    expect(hooks.persisted.map((r) => r.status)).toEqual(["executed"]);
    expect(eoaSend).not.toHaveBeenCalled();
  });

  test("resume: the nonce was consumed and no event shows ours, so it is superseded", async () => {
    const { hooks, sendCalls } = setup(2, record(), async () => ({ kind: "none" }));

    await expect(sendCalls("swap", 10, SAFE, CALLS)).rejects.toThrow(/SafeTxSupersededError/);
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "superseded" });
  });

  test("resume: the events can't be read, so the proposal stays", async () => {
    const { hooks, sendCalls } = setup(2, record(), async () => {
      throw new Error("block range too large");
    });

    await expect(sendCalls("swap", 10, SAFE, CALLS)).rejects.toThrow(SendUncertainError);
    expect(hooks.persisted).toEqual([]);
  });

  test("our execTransaction landed although waiting for it failed: settled, not superseded", async () => {
    vi.mocked(readSafeInfo)
      .mockResolvedValueOnce(safeInfo(7, 1))
      .mockResolvedValueOnce(safeInfo(7, 1))
      .mockResolvedValue(safeInfo(8, 1));
    eoaSend.mockRejectedValue(new SendCallsError("timed out", { transactionHash: "0xours" }));
    const { hooks, sendCalls } = setup(1, undefined, async () => ({ kind: "success", hash: "0xours" }));

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS);

    expect(hash).toBe("0xours");
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "executed", executedTxHash: "0xours" });
  });

  test("a stale proposal isn't rebuilt at a later nonce when ours was executed meanwhile", async () => {
    // The nonce check after the revert fails, so only the rebuild itself sees that the nonce moved.
    vi.mocked(readSafeInfo)
      .mockResolvedValueOnce(safeInfo(7, 1))
      .mockResolvedValueOnce(safeInfo(7, 1))
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue(safeInfo(8, 1));
    eoaSend.mockRejectedValueOnce(new SendCallsError("Transaction would revert: GS013"));
    const { hooks, sendCalls } = setup(1, undefined, async () => ({ kind: "success", hash: "0xours" }));
    hooks.safe.rebuildCalls = vi.fn().mockResolvedValue(CALLS);

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS);

    expect(hash).toBe("0xours");
    expect(eoaSend).toHaveBeenCalledTimes(1);
  });

  test("a refreshed proposal remembers the one it replaces, which co-signers can still execute", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(safeInfo(7));
    eoaSend.mockRejectedValueOnce(new SendCallsError("Transaction would revert: GS013"));
    const stale = record({
      safeNonce: 7,
      confirmations: [
        { owner: OWNER, signature: "0x5170" as Hex },
        { owner: CO_SIGNER, signature: `0x${"22".repeat(65)}` as Hex },
      ],
    });
    const { hooks, sendCalls } = setup(2, stale);
    hooks.safe.rebuildCalls = vi.fn().mockResolvedValue([{ to: EOA, data: "0xfe" as Hex, value: 0n }]);

    await expect(sendCalls("swap", 10, SAFE, CALLS)).rejects.toThrow(/SafeConfirmationTimeoutError/);

    expect(hooks.persisted.at(-1)).toMatchObject({ status: "proposed", replacedTxHashes: [stale.safeTxHash] });
  });

  test("a proposal is saved before it is posted, and posted again when the service never got it", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(safeInfo(7));
    vi.mocked(proposeSafeTx).mockRejectedValueOnce(new Error("network down"));
    const first = setup(2);
    await expect(first.sendCalls("swap", 10, SAFE, CALLS)).rejects.toThrow("network down");
    const saved = first.hooks.persisted.at(-1);
    expect(saved).toMatchObject({ status: "proposed", safeNonce: 7 });

    // The service doesn't know it on resume; after the second post a co-signer confirms.
    vi.mocked(getSafeTx)
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        isExecuted: false,
        confirmations: [{ owner: CO_SIGNER, signature: `0x${"11".repeat(65)}`, signatureType: "EOA" }],
      } as never);
    const [hash] = await setup(2, saved).sendCalls("swap", 10, SAFE, CALLS);

    expect(hash).toBe("0xexechash");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    const [posted, again] = vi.mocked(proposeSafeTx).mock.calls;
    expect(again).toEqual(posted);
  });

  test("a post that timed out may have arrived: still maybe posted, also when the service can't be asked", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(safeInfo(7));
    vi.mocked(proposeSafeTx).mockRejectedValue(new DOMException("signal timed out", "TimeoutError"));
    const first = setup(2);
    await expect(first.sendCalls("swap", 10, SAFE, CALLS)).rejects.toThrow("signal timed out");
    const saved = first.hooks.persisted.at(-1) as SafeProposalRecord;
    expect(saved).toMatchObject({ status: "proposed", posted: true, safeNonce: 7 });
    expect(mayBePosted(saved)).toBe(true);

    vi.mocked(getSafeTx).mockRejectedValue(new Error("ExternalAPIError: no answer in time"));
    const again = setup(2, saved);
    await expect(again.sendCalls("swap", 10, SAFE, CALLS)).rejects.toThrow();
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(eoaSend).not.toHaveBeenCalled();
    for (const record of again.hooks.persisted) {
      expect(record).toMatchObject({ safeTxHash: saved.safeTxHash, posted: true, status: "proposed" });
    }
  });

  test("a proposal the service refuses is superseded, so Retry makes a new one", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(safeInfo(7));
    vi.mocked(proposeSafeTx).mockRejectedValueOnce(
      new Error("SafeServiceError: Proposing Safe transaction failed (422): bad signature"),
    );
    const { hooks, sendCalls } = setup(2);

    await expect(sendCalls("swap", 10, SAFE, CALLS)).rejects.toThrow(/SafeServiceError/);
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "superseded" });
  });
});

describe("the Safe's queue", () => {
  const OURS = `0x${"aa".repeat(32)}` as Hex;
  const CO_SIGNATURE = `0x${"22".repeat(65)}` as Hex;
  const bothSigned = [
    { owner: OWNER, signature: "0x5170" as Hex },
    { owner: CO_SIGNER, signature: CO_SIGNATURE },
  ];
  const record = (overrides: Partial<SafeProposalRecord> = {}): SafeProposalRecord => ({
    chainId: 10,
    safeAddress: SAFE,
    stepIds: ["step-1"],
    safeTxHash: OURS,
    safeNonce: 9,
    tx: { to: EOA, value: "0", data: "0xabcdef", operation: 0 },
    threshold: 2,
    confirmations: [{ owner: OWNER, signature: "0x5170" as Hex }],
    executor: OWNER,
    proposedAt: 0,
    status: "proposed",
    ...overrides,
  });
  const waiting = (nonce: number, safeTxHash = `0x${String(nonce).padStart(64, "0")}` as Hex) =>
    ({ nonce, safeTxHash, isExecuted: false, confirmations: [], confirmationsRequired: 2 }) as unknown as SafeServiceTx;
  const queue = (...txs: SafeServiceTx[]) => vi.mocked(getPendingSafeTxs).mockResolvedValue(txs);
  const onChain = (nonce: number, threshold: number) => ({
    address: SAFE,
    owners: [OWNER, CO_SIGNER],
    threshold,
    nonce,
    version: "1.4.1",
  });
  const safeAt = (nonce: number, threshold: number) =>
    vi.mocked(readSafeInfo).mockReset().mockResolvedValue(onChain(nonce, threshold));
  const setup = (existing?: SafeProposalRecord, executor?: Address) => {
    const step = makeStep(2, true, executor);
    const state = makeState(step, existing);
    const hooks = makeHooks(state);
    hooks.safe.findExecution = vi.fn().mockResolvedValue({ kind: "none" });
    const send = prepareStepSendCalls(walletClient, step, state, hooks);
    return { hooks, saved: hooks.safe.getProposal, send: () => send("swap", 10, SAFE, CALLS) };
  };
  const postedNumbers = () => vi.mocked(proposeSafeTx).mock.calls.map(([, , payload]) => payload.nonce);
  const signedNumbers = () => vi.mocked(signSafeTx).mock.calls.map(([, , , tx]) => tx.nonce);
  /** Ends the run right after posting, as if the tab closed. */
  const stopAfterPosting = () =>
    vi.mocked(getSafeTx).mockResolvedValue({ isExecuted: true, isSuccessful: false } as never);

  describe("a new request", () => {
    beforeEach(() => {
      safeAt(7, 2);
      stopAfterPosting();
    });

    test("with numbers 7 and 8 waiting, a new request is signed and proposed at 9", async () => {
      queue(waiting(7), waiting(8));
      const { saved, send } = setup();

      await expect(send()).rejects.toThrow();

      expect(getPendingSafeTxs).toHaveBeenCalledWith(10, SAFE, 7);
      expect(signedNumbers()).toEqual([9]);
      expect(postedNumbers()).toEqual([9]);
      expect(saved()?.safeNonce).toBe(9);
    });

    test("with nothing waiting it uses the on-chain number", async () => {
      await expect(setup().send()).rejects.toThrow();
      expect(postedNumbers()).toEqual([7]);
    });

    test("a second run in the same Safe doesn't reuse the first run's number", async () => {
      const posted: SafeServiceTx[] = [];
      vi.mocked(getPendingSafeTxs).mockImplementation(async () => [...posted]);
      vi.mocked(proposeSafeTx).mockImplementation(async (_chainId, _safe, payload) => {
        posted.push(waiting(payload.nonce, payload.contractTransactionHash));
      });

      await expect(setup().send()).rejects.toThrow();
      await expect(setup().send()).rejects.toThrow();

      expect(postedNumbers()).toEqual([7, 8]);
    });

    test("queue unreadable: several owners fail with the service error; one owner goes on", async () => {
      vi.mocked(getPendingSafeTxs).mockRejectedValue(new TypeError("Failed to fetch"));
      const several = setup();
      const error = await several.send().catch((e) => e);
      expect(createTransactionError(error)).toMatchObject({ code: "EXTERNAL_API_ERROR", recoverable: true });
      expect(signSafeTx).not.toHaveBeenCalled();
      expect(proposeSafeTx).not.toHaveBeenCalled();
      expect(several.saved()).toBeUndefined();

      safeAt(7, 1);
      expect((await setup().send())[0]).toBe("0xexechash");
    });

    test("one owner goes on when the service never answers", async () => {
      vi.useFakeTimers();
      try {
        safeAt(7, 1);
        vi.mocked(getPendingSafeTxs).mockReturnValue(new Promise(() => {}));
        const sent = setup().send();
        await vi.advanceTimersByTimeAsync(60_000);
        expect((await sent)[0]).toBe("0xexechash");
      } finally {
        vi.useRealTimers();
      }
    });

    test("nextSafeNonce: after the highest one waiting, and never before the on-chain number", async () => {
      queue(waiting(7), waiting(12));
      expect(await nextSafeNonce(10, SAFE, 7)).toBe(13);
      queue();
      expect(await nextSafeNonce(10, SAFE, 7)).toBe(7);
    });
  });

  describe("one signature needed", () => {
    beforeEach(() => void safeAt(7, 1));

    test.each([
      ["the owner sends it", undefined],
      ["another wallet sends it", EXECUTOR],
    ])("one signature needed and something waiting: blocked before signing (%s)", async (_name, executor) => {
      queue(waiting(7));
      const { hooks, send } = setup(undefined, executor);

      await expect(send()).rejects.toThrow(SafeQueueBlockedError);

      expect(signSafeTx).not.toHaveBeenCalled();
      expect(eoaSend).not.toHaveBeenCalled();
      expect(hooks.persisted).toEqual([]);
    });

    test("only 9 waiting while the Safe is at 7: goes on at 7", async () => {
      queue(waiting(9));
      const { saved, send } = setup();
      await send();
      expect(saved()).toMatchObject({ safeNonce: 7, status: "executed" });
    });

    test("our own earlier versions don't block, another transaction at that number does", async () => {
      const replaced = `0x${"bb".repeat(32)}` as Hex;
      const earlier = record({ safeNonce: 7, status: "superseded", replacedTxHashes: [replaced] });
      queue(waiting(7, OURS.toUpperCase().replace("0X", "0x") as Hex), waiting(7, replaced));
      const free = setup(earlier);
      await free.send();
      expect(free.saved()).toMatchObject({ safeNonce: 7, replacedTxHashes: [replaced, OURS], status: "executed" });

      eoaSend.mockClear();
      queue(waiting(7, OURS), waiting(7));
      const blocked = setup(earlier);
      await expect(blocked.send()).rejects.toThrow(SafeQueueBlockedError);
      expect(eoaSend).not.toHaveBeenCalled();
      expect(blocked.hooks.persisted).toEqual([]);
    });

    test("a saved execution that is tried again also waits for another transaction", async () => {
      queue(waiting(7));
      const { hooks, send } = setup(
        record({ safeNonce: 7, threshold: 1, status: "executing", confirmations: [bothSigned[0]] }),
      );
      await expect(send()).rejects.toThrow(SafeQueueBlockedError);
      expect(eoaSend).not.toHaveBeenCalled();
      expect(hooks.persisted).toEqual([]);
    });

    test("an earlier request at 9, from when more had to sign, stays at 9: blocked without signing", async () => {
      const { hooks, send } = setup(record({ status: "superseded" }), EXECUTOR);
      await expect(send()).rejects.toThrow(SafeQueueBlockedError);
      expect(signSafeTx).not.toHaveBeenCalled();
      expect(eoaSend).not.toHaveBeenCalled();
      expect(hooks.persisted).toEqual([]);
    });
  });

  describe("right before sending", () => {
    test("enough signatures but an earlier one waiting: SafeQueueBlockedError, nothing sent", async () => {
      safeAt(7, 2);
      vi.mocked(getSafeTx).mockResolvedValue({
        isExecuted: false,
        confirmations: [{ ...bothSigned[1], signatureType: "EOA" }],
      } as never);
      const { hooks, saved, send } = setup(record());

      await expect(send()).rejects.toThrow(SafeQueueBlockedError);

      expect(eoaSend).not.toHaveBeenCalled();
      expect(saved()).toMatchObject({ safeTxHash: OURS, status: "proposed", confirmations: bothSigned });
      expect(hooks.persisted.map(({ status }) => status)).toEqual(["proposed"]);

      // Its turn: the same request goes out, with the signatures it already had.
      safeAt(9, 2);
      vi.mocked(getSafeTx).mockRejectedValue(new Error("down"));
      expect((await send())[0]).toBe("0xexechash");
      expect(signSafeTx).not.toHaveBeenCalled();
      expect(eoaSend.mock.calls[0][3][0].data).toContain(CO_SIGNATURE.slice(2));
    });

    test("the number can't be read: nothing sent, the proposal stays, and it can be retried", async () => {
      vi.mocked(readSafeInfo).mockReset().mockRejectedValue(new Error("down"));
      const signed = record({ confirmations: bothSigned });
      const { saved, send } = setup(signed);

      const error = await send().catch((e) => e);

      expect(createTransactionError(error)).toMatchObject({ code: "EXTERNAL_API_ERROR", recoverable: true });
      expect(eoaSend).not.toHaveBeenCalled();
      expect(saved()).toEqual(signed);
    });

    test.each([
      ["ours used it: settled", { kind: "success", hash: "0xours" }, "executed"],
      ["another one used it: replaced", { kind: "none" }, "superseded"],
    ])("the number was used a moment ago, %s", async (_name, execution, status) => {
      safeAt(10, 2);
      vi.mocked(readSafeInfo).mockResolvedValueOnce(onChain(9, 2));
      const { hooks, saved, send } = setup(record({ confirmations: bothSigned }));
      hooks.safe.findExecution = vi.fn().mockResolvedValue(execution);

      const result = await send().catch((e) => e);

      if (status === "executed") expect(result[0]).toBe("0xours");
      else expect(result.name).toBe("SafeTxSupersededError");
      expect(saved()?.status).toBe(status);
      expect(eoaSend).not.toHaveBeenCalled();
    });
  });

  describe("a new one-signature request, and the node that built it was behind", () => {
    test.each([
      ["the owner sends it", undefined],
      ["another wallet sends it", EXECUTOR],
    ])("nothing was saved or sent, so a plain error that can be retried (%s)", async (_name, executor) => {
      safeAt(8, 1);
      vi.mocked(readSafeInfo).mockResolvedValueOnce(onChain(7, 1));
      const { hooks, send } = setup(undefined, executor);
      hooks.safe.findExecution = vi.fn().mockRejectedValue(new Error("behind"));

      const error = await send().catch((e) => e);

      expect(createTransactionError(error)).toMatchObject({ code: "EXTERNAL_API_ERROR", recoverable: true });
      expect(hooks.safe.findExecution).not.toHaveBeenCalled();
      expect(hooks.persisted).toEqual([]);
      expect(eoaSend).not.toHaveBeenCalled();

      await send();
      expect(hooks.persisted.at(-1)).toMatchObject({ safeNonce: 8, status: "executed" });
    });

    test("with an earlier version at that number, it first looks whether that one was executed", async () => {
      safeAt(8, 1);
      vi.mocked(readSafeInfo).mockResolvedValueOnce(onChain(7, 1));
      const { hooks, send } = setup(record({ safeNonce: 7, status: "superseded" }));
      hooks.safe.findExecution = vi.fn().mockResolvedValue({ kind: "success", hash: "0xours" });
      expect((await send())[0]).toBe("0xours");
    });
  });

  describe("whether a request was posted", () => {
    test("marked before the post, and kept when it is refused and replaced with one signature", async () => {
      safeAt(7, 2);
      vi.mocked(proposeSafeTx).mockRejectedValueOnce(new Error("SafeServiceError: failed (422): no"));
      const { hooks, saved, send } = setup();
      await expect(send()).rejects.toThrow(/SafeServiceError/);
      expect(hooks.persisted.map(({ status, posted }) => [status, posted])).toEqual([
        ["proposed", true],
        ["superseded", true],
      ]);

      safeAt(7, 1);
      await send();
      expect(saved()).toMatchObject({ threshold: 1, posted: true, status: "executed" });
    });

    test("one signature: never posted. At a new number the earlier one doesn't matter", async () => {
      safeAt(7, 1);
      const first = setup();
      await first.send();
      expect(first.saved()?.posted).toBe(false);

      const later = setup(record({ safeNonce: 6, status: "superseded", posted: true }));
      await later.send();
      expect(later.saved()).toMatchObject({ safeNonce: 7, posted: false });
    });

    test("replacing a request of an earlier version, which has no mark: maybe posted", async () => {
      safeAt(7, 1);
      const { saved, send } = setup(record({ safeNonce: 7, status: "superseded" }));
      await send();
      expect(saved()?.posted).toBe(true);
    });
  });

  describe("replacing an earlier request", () => {
    const reverts = () => eoaSend.mockRejectedValueOnce(new SendCallsError("Transaction would revert: GS013"));
    const rebuilt = vi.fn();
    beforeEach(() => {
      rebuilt.mockReset().mockResolvedValue([{ to: EOA, data: "0xfe" as Hex, value: 0n }]);
      stopAfterPosting();
    });

    test("a replacement for an outdated request keeps its own number", async () => {
      // The node that answers the rebuild is behind, and others wait after ours.
      safeAt(9, 2);
      vi.mocked(getSafeTx).mockResolvedValue(null);
      queue(waiting(9, OURS), waiting(10));
      reverts();
      const { hooks, saved, send } = setup(record({ confirmations: bothSigned }));
      hooks.safe.rebuildCalls = async () => {
        safeAt(7, 2);
        return rebuilt();
      };

      await expect(send()).rejects.toThrow(/SafeConfirmationTimeoutError/);

      expect(postedNumbers()).toEqual([9]);
      expect(saved()).toMatchObject({ safeNonce: 9, replacedTxHashes: [OURS], status: "proposed" });
    });

    test.each([
      ["before its turn", 7],
      ["at its turn", 9],
    ])("a retry after superseded keeps the number, %s, also with others waiting", async (_name, nonce) => {
      safeAt(nonce, 2);
      queue(waiting(7), waiting(8), waiting(9, OURS), waiting(10));
      const earlier = `0x${"bb".repeat(32)}` as Hex;
      const { saved, send } = setup(record({ status: "superseded", replacedTxHashes: [earlier] }));

      await expect(send()).rejects.toThrow();

      expect(signedNumbers()).toEqual([9]);
      expect(postedNumbers()).toEqual([9]);
      expect(saved()).toMatchObject({ safeNonce: 9, replacedTxHashes: [earlier, OURS] });
    });

    test("a retry that keeps its number doesn't need the queue", async () => {
      safeAt(7, 2);
      vi.mocked(getPendingSafeTxs).mockRejectedValue(new Error("down"));
      await expect(setup(record({ status: "superseded" })).send()).rejects.toThrow();
      expect(postedNumbers()).toEqual([9]);
    });

    test("after a refused post, the retry asks at the same number", async () => {
      safeAt(7, 2);
      queue(waiting(7), waiting(8));
      vi.mocked(proposeSafeTx).mockRejectedValueOnce(new Error("SafeServiceError: failed (422): no"));
      const { send } = setup();
      await expect(send()).rejects.toThrow(/SafeServiceError/);
      // The service did keep it, and one more came after it.
      queue(waiting(7), waiting(8), waiting(9), waiting(10));
      await expect(send()).rejects.toThrow();
      expect(postedNumbers()).toEqual([9, 9]);
    });

    test("the sentinel of another owner: rebuilt at the same number", async () => {
      safeAt(7, 1);
      vi.mocked(getSafeTx).mockResolvedValue(null);
      const sentinel = [{ owner: OWNER, signature: approvedHashSignature(OWNER) }];
      const { saved, send } = setup(record({ safeNonce: 7, threshold: 1, confirmations: sentinel }), EXECUTOR);
      await send();
      expect(signedNumbers()).toEqual([7]);
      expect(saved()).toMatchObject({ safeNonce: 7, replacedTxHashes: [OURS], status: "executed" });
    });

    test("its number was used by another transaction: a new one from the queue", async () => {
      safeAt(10, 2);
      queue(waiting(10), waiting(11));
      const { hooks, saved, send } = setup(record({ status: "superseded", outcome: "replaced" }));
      await expect(send()).rejects.toThrow();
      expect(hooks.safe.findExecution).toHaveBeenCalledTimes(1);
      expect(postedNumbers()).toEqual([12]);
      expect(saved()?.replacedTxHashes).toBeUndefined();
    });

    test("and not while the chain didn't settle what used its number: both could be executed", async () => {
      safeAt(10, 2);
      queue(waiting(10), waiting(11));
      const { send } = setup(record({ status: "superseded" }));
      await expect(send()).rejects.toBeInstanceOf(SendUncertainError);
      expect(signSafeTx).not.toHaveBeenCalled();
      expect(postedNumbers()).toEqual([]);
    });

    test("its number was used by ours: settled, nothing new", async () => {
      safeAt(10, 2);
      const { hooks, send } = setup(record({ status: "superseded" }));
      hooks.safe.findExecution = vi.fn().mockResolvedValue({ kind: "success", hash: "0xours" });
      expect((await send())[0]).toBe("0xours");
      expect(signSafeTx).not.toHaveBeenCalled();
    });
  });
});

describe("the gate", () => {
  test("is the one that the wallet's own transactions go through", () => {
    const step = makeStep(1);
    const state = makeState(step);
    const hooks = makeHooks(state);
    prepareStepSendCalls(walletClient, step, state, hooks);
    expect(prepareSendCalls).toHaveBeenCalledExactlyOnceWith(walletClient, hooks.gate);
  });
});
