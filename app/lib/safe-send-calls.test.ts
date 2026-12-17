import type { Address, Hex } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { ConsolidationState, SafeProposalRecord, TransactionStep } from "./types";

vi.mock("./api/safe-transaction-service", () => ({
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
// Make the confirmation-wait sleep instantaneous so poll loops advance
// without fake timers.
vi.mock("./cctp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cctp")>()),
  abortableSleep: vi.fn().mockResolvedValue(undefined),
}));

import { getSafeTx, proposeSafeTx } from "./api/safe-transaction-service";
import { SendUncertainError } from "./errors";
import { getPublicClient } from "./public-client";
import { approvedHashSignature, readSafeInfo, signSafeTx } from "./safe";
import { prepareStepSendCalls, type SafeStepHooks, type StepSendHooks } from "./safe-send-calls";
import { prepareSendCalls, SendCallsError } from "./send-calls";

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
  };
}

const eoaSend = vi.fn();

beforeEach(() => {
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
  vi.mocked(proposeSafeTx).mockResolvedValue(undefined);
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

describe("N-of-M propose-and-wait", () => {
  test("signs, proposes, waits for the co-signer, then executes with both signatures", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue({
      address: SAFE,
      owners: [OWNER, CO_SIGNER],
      threshold: 2,
      nonce: 7,
      version: "1.4.1",
    });
    // First poll: only our confirmation; second poll: co-signer confirmed.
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

    const [hash] = await sendCalls("swap", 10, SAFE, CALLS, "atomic-steps", undefined);

    expect(hash).toBe("0xexechash");
    expect(signSafeTx).toHaveBeenCalledTimes(1);
    expect(proposeSafeTx).toHaveBeenCalledTimes(1);
    const proposePayload = vi.mocked(proposeSafeTx).mock.calls[0][2];
    expect(proposePayload).toMatchObject({ nonce: 7, sender: OWNER, signature: "0x5170" });
    // Proposal persisted BEFORE the wait; final record executed.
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

  test("resume: a still-pending proposal re-enters the wait and executes once confirmed", async () => {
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
      /SafeTxSupersededError.*replaced with freshly-quoted calldata/s,
    );
    // The replacement was signed and proposed at the SAME Safe nonce.
    expect(proposeSafeTx).toHaveBeenCalledTimes(1);
    expect(vi.mocked(proposeSafeTx).mock.calls[0][2]).toMatchObject({ nonce: 7 });
    expect(hooks.persisted.at(-1)).toMatchObject({ status: "proposed", safeNonce: 7 });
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
    vi.mocked(readSafeInfo).mockResolvedValueOnce(safeInfo(7, 1)).mockResolvedValue(safeInfo(8, 1));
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
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue(safeInfo(8, 1));
    eoaSend.mockRejectedValueOnce(new SendCallsError("Transaction would revert: GS026"));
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

    await expect(sendCalls("swap", 10, SAFE, CALLS)).rejects.toThrow(/SafeTxSupersededError/);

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

describe("attempt hooks", () => {
  const attempt = { onBeforeSend: vi.fn(), onSent: vi.fn(), onNotSent: vi.fn() };

  test.each([
    ["a plain step", EOA],
    ["a claim sent by the owner of a Safe", OWNER],
    ["a Safe's execTransaction", SAFE],
  ])("%s passes them to the wallet's own transaction", async (_name, from) => {
    const step = makeStep(1);
    const state = makeState(step);
    const sendCalls = prepareStepSendCalls(walletClient, step, state, { ...makeHooks(state), attempt });

    await sendCalls("swap", 10, from, CALLS);

    expect(eoaSend.mock.calls[0][6]).toBe(attempt);
  });
});
