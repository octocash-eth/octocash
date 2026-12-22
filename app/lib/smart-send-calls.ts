import type { Account, Address, Call, Chain, Hex, HttpTransport, WalletClient } from "viem";
import { SendUncertainError } from "./errors";
import { noteBlock } from "./open-sends";
import { callKeys, indexAfterPaid } from "./paid-calls";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import {
  type BundleHooks,
  encodeMulticall3Call,
  SendCallsError,
  type SendCallsMode,
  sendCallsBundle,
  switchChain,
} from "./send-calls";
import type { SendGate } from "./send-gate";
import { movesMoney } from "./step-sends";
import type { SendCallsBundleRecord, SmartStepExecution, TokenAmount } from "./types";

/** Progress signal for the smart-wallet submission UI. */
export interface SmartStepProgress {
  phase: "sending" | "confirming";
  chainId: number;
  bundleId?: string;
  /** Sub-call position in sequential (non-atomic) mode. */
  call?: { index: number; total: number };
}

export interface SmartStepHooks {
  /** Reads the persisted bundle record for this step's batch group, if any. */
  getBundle: () => SendCallsBundleRecord | undefined;
  /** Persists the record immediately (mid-step, survives tab close). */
  persistBundle: (record: SendCallsBundleRecord) => void;
  onProgress?: (event: SmartStepProgress) => void;
}

/**
 * Whether the wallet refused `forceAtomic` (EIP-5792 error 5757 or viem's
 * AtomicityNotSupportedError) — the plan-time capability snapshot was stale
 * and the submission degrades to sequential single-call bundles once.
 */
function isAtomicityUnsupported(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    const name = (current as { name?: string }).name ?? "";
    const code = (current as { code?: number }).code;
    const message = (current as { message?: string }).message ?? "";
    if (name === "AtomicityNotSupportedError" || code === 5757) return true;
    if (/atomic/i.test(message) && /not.{0,10}support/i.test(message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

interface SmartSendContext {
  client: WalletClient<HttpTransport, Chain, Account>;
  txId: string;
  chainId: number;
  execution: SmartStepExecution;
  stepIds: string[];
  calls: Call[];
  /** What the calls spend, to recognise the list when it is built again. */
  inputs?: TokenAmount[];
  mode: SendCallsMode | undefined;
  hooks: SmartStepHooks;
  /** Decides whether it may go out, and saves that. The bundle record takes over once there is an id. */
  gate: SendGate;
}

type Logs = { address: Address; data: Hex; topics: Hex[] }[][];

/** What the RESUME reconciliation decided. */
type ReconcileOutcome = { kind: "done"; result: [string, Logs] } | { kind: "resume"; record: SendCallsBundleRecord }; // see resumeIndex

/**
 * The EIP-5792 smart-account submission path. Deliberately much smaller than
 * the Safe state machine: the connected smart wallet signs SYNCHRONOUSLY and
 * submits its own UserOperation — there is no proposal service and no
 * co-signer wait. What remains is transport care:
 *
 * RESUME     — a persisted bundle record reconciles first: confirmed → settle
 *              from its receipt; pending → re-enter the status wait; unknown
 *              id (bundle ids are wallet-scoped; the wallet restarted or a
 *              different one connected) → verify via the persisted tx hash,
 *              else pause recoverably — never blind-resend.
 * ATOMIC     — all calls in one `forceAtomic` bundle; if the wallet refuses
 *              atomicity (stale capability snapshot), degrade once to
 *              SEQUENTIAL — except in `atomic-batch` mode, which fails instead.
 * SEQUENTIAL — one single-call bundle per call, record overwritten per
 *              sub-bundle (callIndex), stop on first failure with
 *              per-iteration error scoping. A resume finds its place in the
 *              newly built list by the calls that already moved money.
 */
export async function sendCallsViaSmart(context: SmartSendContext): Promise<[string, Logs]> {
  const { client, chainId, execution, hooks } = context;

  // CCTP mints keep their Multicall3 wrapper: `destinationCaller` was pinned
  // to Multicall3 at burn time, so the smart account must call aggregate3.
  const calls = context.mode === "atomic-multicall" ? [encodeMulticall3Call(context.calls)] : context.calls;

  // `atomic-batch` calls must land together or not at all (e.g. transfers
  // into Settler followed by its execute): never split them into sub-bundles.
  const atomicOnly = context.mode === "atomic-batch";
  if (atomicOnly && !execution.atomic) {
    throw new Error(`Smart wallet ${execution.smartAddress} can't batch atomically on chain ${chainId}`);
  }

  let startIndex = 0;
  const existing = hooks.getBundle();
  if (existing && existing.chainId === chainId) {
    const outcome: ReconcileOutcome =
      existing.status === "failed"
        ? { kind: "resume", record: existing }
        : await reconcileBundle(context, existing, calls.length);
    if (outcome.kind === "done") return outcome.result;
    startIndex = resumeIndex(outcome.record, calls, context.inputs);
  }

  // Several wallets reject wallet_sendCalls whose chainId isn't the active
  // chain, even though the request names it.
  await switchChain(client, chainId);

  if (execution.atomic && startIndex === 0) {
    hooks.onProgress?.({ phase: "sending", chainId });
    try {
      return await sendCallsBundle(client, {
        txId: context.txId,
        chainId,
        from: execution.smartAddress,
        calls,
        forceAtomic: true,
        gate: context.gate,
        hooks: bundleHooks(context, calls, undefined),
      });
    } catch (error) {
      if (!isAtomicityUnsupported(error)) throw error;
      context.gate.onNotSent?.();
      if (atomicOnly) throw error;
      // Stale capability snapshot — the wallet can't batch atomically after
      // all. Nothing was accepted, so degrading to sequential is safe.
    }
  }

  return sendSequential(context, calls, startIndex);
}

/**
 * Where to go on in `calls` after the sub-bundle in `record`. The list was
 * built again since, so its index alone says nothing: skipping a call leaves
 * a payment out, and starting too early repeats one.
 */
function resumeIndex(record: SendCallsBundleRecord, calls: Call[], inputs?: TokenAmount[]): number {
  if (record.callIndex === undefined) return 0;
  // Sub-bundles go out one at a time, so everything before a failed one was confirmed.
  const done = record.status === "failed" ? record.callIndex : record.callIndex + 1;
  let index: number | null;
  if (record.callKeys) {
    index = indexAfterPaid(callKeys(calls, inputs), record.callKeys.slice(0, done), record.callKeys);
  } else if (record.callCount !== undefined) {
    index = calls.length - (record.callCount - done);
  } else {
    // Saved by an earlier version. The executor pauses on those before it gets here (see settleBundle).
    index = record.status === "failed" ? 0 : Math.min(done, calls.length - 1);
  }
  if (index === null || index < 0 || index >= calls.length) {
    throw new SendUncertainError(`Can't tell which calls after bundle ${record.id} still have to be sent`);
  }
  return index;
}

/** Waits for a bundle that is still pending and saves its outcome; throws when it failed or takes too long. */
export async function waitForBundle(
  client: WalletClient<HttpTransport, Chain, Account>,
  txId: string,
  record: SendCallsBundleRecord,
  hooks: SmartStepHooks,
  gate: SendGate,
): Promise<void> {
  hooks.onProgress?.({
    phase: "confirming",
    chainId: record.chainId,
    bundleId: record.id,
    ...(record.callIndex !== undefined && record.callCount !== undefined
      ? { call: { index: record.callIndex, total: record.callCount } }
      : {}),
  });
  await sendCallsBundle(client, {
    txId,
    chainId: record.chainId,
    from: record.account,
    forceAtomic: record.atomic,
    hooks: {
      onBundleSettled: (_id, status, transactionHash) => hooks.persistBundle({ ...record, status, transactionHash }),
    },
    existingBundleId: record.id,
    gate,
  });
}

/** Per-bundle persistence hooks: the record survives BEFORE any waiting. */
function bundleHooks(
  context: SmartSendContext,
  sent: Call[],
  callIndex: number | undefined,
  keys?: string[],
): BundleHooks {
  const base = {
    chainId: context.chainId,
    account: context.execution.smartAddress,
    stepIds: context.stepIds,
    atomic: callIndex === undefined,
    ...(sent.some(movesMoney) ? { isListed: true as const } : { isApproval: true as const }),
    ...(callIndex !== undefined ? { callIndex } : {}),
    ...(callIndex !== undefined && keys ? { callCount: keys.length, callKeys: keys } : {}),
  };
  return {
    onNotSent: () => context.gate.onNotSent?.(),
    onBundleSent: (id) => {
      context.gate.onBundleSent?.({ id });
      context.hooks.persistBundle({ ...base, id, sentAt: Date.now(), status: "sent" });
      context.hooks.onProgress?.({
        phase: "confirming",
        chainId: context.chainId,
        bundleId: id,
        ...(callIndex !== undefined ? { call: { index: callIndex, total: context.calls.length } } : {}),
      });
    },
    onBundleSettled: (id, status, transactionHash) => {
      context.hooks.persistBundle({
        ...base,
        id,
        sentAt: Date.now(),
        status: status === "confirmed" ? "confirmed" : "failed",
        transactionHash,
      });
    },
  };
}

async function sendSequential(context: SmartSendContext, calls: Call[], startIndex: number): Promise<[string, Logs]> {
  const { client, chainId, execution, hooks } = context;
  const keys = callKeys(calls, context.inputs);
  const allLogs: Logs = [];
  let lastHash = "";

  for (let index = startIndex; index < calls.length; index++) {
    hooks.onProgress?.({ phase: "sending", chainId, call: { index, total: calls.length } });
    // Per-iteration scoping: a thrown error carries only THIS sub-bundle's
    // id/hash — an earlier successful call's identity never bleeds into the
    // failure of a later one (preserves the approve-vs-burn reconcile
    // invariant documented in send-calls.ts).
    const [hash, logs] = await sendCallsBundle(client, {
      txId: context.txId,
      chainId,
      from: execution.smartAddress,
      calls: [calls[index]],
      callsAfter: calls.slice(index + 1),
      forceAtomic: false,
      gate: context.gate,
      hooks: bundleHooks(context, [calls[index]], index, keys),
    });
    allLogs.push(...logs);
    lastHash = hash;
  }

  return [lastHash, allLogs];
}

/**
 * Reconciles a persisted bundle record against the wallet (getCallsStatus)
 * with the persisted transaction hash as the chain-verifiable fallback for
 * wallet-scoped ids the current session can't resolve.
 */
async function reconcileBundle(
  context: SmartSendContext,
  record: SendCallsBundleRecord,
  totalCalls: number,
): Promise<ReconcileOutcome> {
  const { client, hooks } = context;
  // The list may be shorter now (an approval that went through isn't built again), so prefer the count from then.
  const isLastPiece = record.callIndex === undefined || record.callIndex >= (record.callCount ?? totalCalls) - 1;

  const settleConfirmed = async (transactionHash: Hex | undefined): Promise<ReconcileOutcome> => {
    const confirmed: SendCallsBundleRecord = { ...record, status: "confirmed", transactionHash };
    hooks.persistBundle(confirmed);
    if (transactionHash) context.gate.onConfirmed?.({ hash: transactionHash, bundleId: record.id });
    if (!isLastPiece) return { kind: "resume", record: confirmed };
    // The whole submission already executed — settle from its receipt logs.
    if (!transactionHash) throw new SendUncertainError(`Call bundle ${record.id} was confirmed without a receipt`);
    const receipt = await retryOnRateLimit(() =>
      getPublicClient(context.chainId).getTransactionReceipt({ hash: transactionHash }),
    );
    noteBlock(transactionHash, receipt);
    const logs = (receipt.logs ?? []) as unknown as { address: Address; data: Hex; topics: Hex[] }[];
    return { kind: "done", result: [transactionHash, [logs]] };
  };

  // Crash-after-confirm: the record already carries the outcome.
  if (record.status === "confirmed") {
    return settleConfirmed(record.transactionHash);
  }

  try {
    const status = await client.getCallsStatus({ id: record.id });
    if (status.status === "pending") {
      // Re-enter the wait on the same id; success falls through the shared
      // bundle path (settle hooks persist), timeout throws recoverable.
      const result = await sendCallsBundle(client, {
        txId: context.txId,
        chainId: context.chainId,
        from: context.execution.smartAddress,
        forceAtomic: record.atomic,
        hooks: {
          onBundleSettled: (_id, settled, transactionHash) =>
            hooks.persistBundle({ ...record, status: settled, transactionHash }),
        },
        existingBundleId: record.id,
        gate: context.gate,
      });
      return isLastPiece ? { kind: "done", result } : { kind: "resume", record: { ...record, status: "confirmed" } };
    }

    const receipts = status.receipts ?? [];
    if (status.status !== "failure" && receipts.every((r) => r.status === "success")) {
      if (status.status !== "success" || receipts.length === 0) {
        throw new SendUncertainError(`Call bundle ${record.id} has no receipt`);
      }
      return settleConfirmed(receipts.at(-1)?.transactionHash as Hex | undefined);
    }
    const failed: SendCallsBundleRecord = { ...record, status: "failed" };
    hooks.persistBundle(failed);
    return { kind: "resume", record: failed };
  } catch (error) {
    if (error instanceof SendUncertainError) throw error;
    // The wallet doesn't know the id (restarted session, different wallet —
    // ids are wallet-scoped). Fall back to the chain-verifiable anchor.
    if (record.transactionHash) {
      try {
        const receipt = await retryOnRateLimit(() =>
          getPublicClient(context.chainId).getTransactionReceipt({ hash: record.transactionHash as Hex }),
        );
        if (receipt.status === "success") return settleConfirmed(record.transactionHash);
        const failed: SendCallsBundleRecord = { ...record, status: "failed" };
        hooks.persistBundle(failed);
        return { kind: "resume", record: failed };
      } catch {
        // Receipt not found either — keep the record, pause recoverably.
      }
    }
    throw new SendCallsError(
      `Cannot verify the previous call bundle ${record.id} — the wallet session changed and no transaction hash is ` +
        `known yet. Check your wallet's activity, then retry (a confirmed bundle will be picked up automatically).`,
      { bundleId: record.id },
    );
  }
}
