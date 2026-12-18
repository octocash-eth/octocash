import type { Account, Address, Call, Chain, Hex, HttpTransport, WalletClient } from "viem";
import { isAddressEqual } from "viem";
import { accountFor, atomicOn, toAccountsMap } from "./accounts";
import { getSafeTx, proposeSafeTx, type SafeServiceTx } from "./api/safe-transaction-service";
import { abortableSleep } from "./cctp";
import { RunNotSavedError, SendUncertainError } from "./errors";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import {
  approvedHashSignature,
  buildSafeTx,
  encodeExecTransaction,
  hashSafeTx,
  isOwnerOf,
  readSafeInfo,
  SafeConfirmationTimeoutError,
  type SafeExecution,
  SafeNotOwnerError,
  type SafeTxData,
  SafeTxSupersededError,
  signSafeTx,
} from "./safe";
import { type AttemptHooks, prepareSendCalls, SendCallsError, type SendCallsFn, switchChain } from "./send-calls";
import { type SmartStepHooks, sendCallsViaSmart } from "./smart-send-calls";
import type {
  ConsolidationState,
  SafeProposalRecord,
  SafeStepExecution,
  SmartStepExecution,
  TokenAmount,
  TransactionStep,
} from "./types";

/** How often the confirmation wait polls the Transaction Service. */
const CONFIRMATION_POLL_INTERVAL_MS = 15_000;
/**
 * In-step wait budget before pausing with a recoverable timeout (mirrors the
 * CCTP attestation window). Multi-day co-signer waits work through the pause:
 * the proposal record persists in the plan state, the signatures live in the
 * Safe queue, and retry/resume re-enters the wait with everything intact.
 */
const CONFIRMATION_WAIT_TIMEOUT_MS = 20 * 60 * 1000;

/** Progress signal for the "awaiting co-signers" UI. */
export interface SafeStepProgress {
  phase: "signing" | "proposed" | "confirmations" | "executing";
  confirmed: number;
  threshold: number;
  safeTxHash?: Hex;
  chainId: number;
}

export interface SafeStepHooks {
  /** Reads the persisted proposal for this step's batch group, if any. */
  getProposal: () => SafeProposalRecord | undefined;
  /**
   * Persists the proposal record immediately (mid-step, survives tab close). Returns false when it couldn't be
   * stored. Before posting or executing one, go through {@link saveBeforeSending}.
   */
  persistProposal: (record: SafeProposalRecord) => unknown;
  /** Takes back a proposal that was never posted or executed. */
  removeProposal?: () => void;
  onProgress?: (event: SafeStepProgress) => void;
  /**
   * Rebuilds the step's calls from fresh quotes. Wired for quote-bearing
   * steps (Delora swaps): when the pending proposal's execTransaction would
   * revert at estimation time (typically its stale `minOutputAmount` floor
   * can no longer be met — the multisig executed hours after quoting), the
   * proposal is superseded by a freshly-quoted replacement at the same Safe
   * nonce. 1/1 Safes execute the replacement immediately; multisigs pause so
   * co-signers can re-confirm.
   */
  rebuildCalls?: () => Promise<Call[]>;
  /**
   * Reads from the chain whether the proposal was executed, once its Safe nonce
   * is used; throws when that can't be read. The executor always provides it:
   * without it a used nonce counts as replaced, also when our own transaction used it.
   */
  findExecution?: (record: SafeProposalRecord) => Promise<SafeExecution>;
}

export interface StepSendHooks {
  safe: SafeStepHooks;
  smart: SmartStepHooks;
  /** Saves each wallet request of this step, whichever account it is for. */
  attempt?: AttemptHooks;
}

/**
 * Wraps {@link prepareSendCalls} with an account-kind router:
 * - `from` is the step's Safe → ONE Safe transaction (MultiSend-batched,
 *   signed by the connected owner, proposed to the Transaction Service when
 *   co-signers are needed);
 * - `from` is an ERC-4337 smart wallet (connected as itself) → EIP-5792
 *   bundles via `wallet_sendCalls` — routed by the ACCOUNT kind, not only by
 *   the step tag, so untagged flows (permissionless claims, gas top-ups) get
 *   the right transport too;
 * - anything else — including the Safe owner EOA's claim transactions — goes
 *   through the untouched EOA path.
 */
export const prepareStepSendCalls = (
  client: WalletClient<HttpTransport, Chain, Account>,
  step: TransactionStep,
  state: ConsolidationState,
  hooks: StepSendHooks,
): SendCallsFn => {
  const { attempt } = hooks;
  const eoaSend = withAttempt(prepareSendCalls(client), attempt);
  const accounts = toAccountsMap(state.accounts);
  const execution = step.execution;
  return async (txId, chainId, from, calls, mode, retryHints) => {
    if (execution?.via === "safe" && isAddressEqual(from, execution.safeAddress)) {
      if (!calls?.length) return ["", []];
      return sendCallsViaSafe({
        client,
        eoaSend,
        txId,
        chainId,
        execution,
        stepIds: batchStepIds(state, execution),
        calls,
        hooks: hooks.safe,
        retryHints,
        quotedAt: step.quotedAt,
      });
    }

    const fromAccount = accountFor(accounts, from);
    if (fromAccount.kind === "smart") {
      if (!calls?.length) return ["", []];
      // Untagged flows (claims, top-ups) synthesize a singleton execution.
      const smartExecution: SmartStepExecution =
        execution?.via === "smart" && isAddressEqual(from, execution.smartAddress)
          ? execution
          : { via: "smart", smartAddress: from, atomic: atomicOn(fromAccount, chainId), batchId: step.id };
      const groupIds = batchStepIds(state, smartExecution);
      return sendCallsViaSmart({
        client,
        txId,
        chainId,
        execution: smartExecution,
        stepIds: groupIds.length > 0 ? groupIds : [step.id],
        calls,
        inputs: batchInputs(state, step),
        mode,
        hooks: hooks.smart,
        attempt,
      });
    }

    return eoaSend(txId, chainId, from, calls, mode, retryHints);
  };
};

/**
 * Goes on with the Safe proposal a step already has: waits for co-signers,
 * executes it, or settles it. Needs no calls, so nothing is quoted or simulated
 * unless the proposal went stale. Null when a new one has to be built.
 */
export async function resumeProposal(
  client: WalletClient<HttpTransport, Chain, Account>,
  txId: string,
  step: TransactionStep,
  state: ConsolidationState,
  hooks: StepSendHooks,
): Promise<string | null> {
  const { execution } = step;
  const record = hooks.safe.getProposal();
  if (execution?.via !== "safe" || !record || record.status === "superseded") return null;
  const resumed = await reconcileProposal(
    {
      client,
      eoaSend: withAttempt(prepareSendCalls(client), hooks.attempt),
      txId,
      chainId: step.chainId,
      execution,
      stepIds: batchStepIds(state, execution),
      calls: [],
      hooks: hooks.safe,
      retryHints: step.retryHints,
      quotedAt: step.quotedAt,
    },
    record,
  );
  return resumed ? resumed[0] : null;
}

/** Passes the attempt hooks on with every send. */
function withAttempt(send: SendCallsFn, attempt: AttemptHooks | undefined): SendCallsFn {
  if (!attempt) return send;
  return (txId, chainId, from, calls, mode, retryHints) => send(txId, chainId, from, calls, mode, retryHints, attempt);
}

/** All plan steps sharing the step's batch group (order preserved). */
function batchStepIds(state: ConsolidationState, execution: { batchId: string }): string[] {
  const ids = state.plan
    .filter((planStep) => planStep.execution?.batchId === execution.batchId)
    .map((planStep) => planStep.id);
  return ids.length > 0 ? ids : [];
}

/** What the step spends, or every step of its batch. */
function batchInputs(state: ConsolidationState, step: TransactionStep): TokenAmount[] {
  const batchId = step.execution?.batchId;
  const others = state.plan.filter(({ id, execution }) => id !== step.id && batchId && execution?.batchId === batchId);
  return [step, ...others].flatMap((member) => member.inputTokens);
}

/** Reconstructs the SafeTxData persisted on a proposal record. */
function txFromRecord(record: SafeProposalRecord): SafeTxData {
  return {
    to: record.tx.to,
    value: BigInt(record.tx.value),
    data: record.tx.data,
    operation: record.tx.operation,
    safeTxGas: 0n,
    baseGas: 0n,
    gasPrice: 0n,
    gasToken: "0x0000000000000000000000000000000000000000",
    refundReceiver: "0x0000000000000000000000000000000000000000",
    nonce: record.safeNonce,
  };
}

/**
 * Merges service-reported confirmations into the local set. On-chain
 * approvals (approveHash) may come back without signature bytes — the
 * approved-hash sentinel encoding is valid for them regardless of who
 * executes, so it's synthesized.
 */
function mergeConfirmations(
  local: { owner: Address; signature: Hex }[],
  service: SafeServiceTx | null,
): { owner: Address; signature: Hex }[] {
  const byOwner = new Map<string, { owner: Address; signature: Hex }>();
  for (const confirmation of local) byOwner.set(confirmation.owner.toLowerCase(), confirmation);
  for (const confirmation of service?.confirmations ?? []) {
    const key = confirmation.owner.toLowerCase();
    if (byOwner.has(key)) continue;
    byOwner.set(key, {
      owner: confirmation.owner,
      signature: confirmation.signature ?? approvedHashSignature(confirmation.owner),
    });
  }
  return [...byOwner.values()];
}

/**
 * An approved-hash sentinel is valid ONLY when its owner is the
 * execTransaction sender; a persisted sentinel is foreign — unusable — when a
 * different account (another owner, or a separate plan-stamped executor)
 * submits now. EIP-712 signatures never match the sentinel shape.
 */
function isForeignApprovedHash(confirmation: { owner: Address; signature: Hex }, executor: Address): boolean {
  return (
    confirmation.signature.toLowerCase().endsWith("01") &&
    confirmation.signature.toLowerCase().includes(confirmation.owner.toLowerCase().slice(2)) &&
    !isAddressEqual(confirmation.owner, executor)
  );
}

async function readSafeNonce(chainId: number, safe: Address): Promise<number> {
  const info = await readSafeInfo(chainId, safe);
  return info.nonce;
}

interface SafeSendContext {
  client: WalletClient<HttpTransport, Chain, Account>;
  eoaSend: SendCallsFn;
  txId: string;
  chainId: number;
  execution: SafeStepExecution;
  stepIds: string[];
  calls: Call[];
  hooks: SafeStepHooks;
  retryHints?: Parameters<SendCallsFn>[5];
  quotedAt?: number;
  /** Set on the one allowed refresh attempt to prevent rebuild loops. */
  isRefreshAttempt?: boolean;
}

/**
 * The Safe submission state machine:
 *
 * RESUME  — a persisted non-terminal proposal reconciles against the service
 *           (executed elsewhere → done; nonce consumed → superseded) or
 *           re-enters AWAIT/EXEC with its stored signatures.
 * BUILD   — on-chain owners/threshold/nonce are the source of truth.
 * SIGN    — 1/1 with the owner submitting: approved-hash sentinel, no popup,
 *           no service round-trip. Otherwise: EIP-712 signTypedData from the
 *           owner — required when a separate executor submits, since the
 *           sentinel only validates for msg.sender.
 * PROPOSE — POST to the Transaction Service; the record persists BEFORE the
 *           POST so a tab close never loses a proposal co-signers can see.
 * AWAIT   — poll confirmations; executed-by-someone-else and nonce
 *           supersession are detected here; 20 min → recoverable pause.
 * EXEC    — optional revalidate (quote staleness), then execTransaction goes
 *           out as ONE plain EOA call through the existing hardened
 *           send-calls machinery (nonce mgmt, fee bump, watchdog), sent from
 *           the plan-stamped executor (owner by default; execTransaction
 *           with threshold signatures is permissionless).
 */
async function sendCallsViaSafe(
  context: SafeSendContext,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> {
  const { client, chainId, execution, hooks } = context;
  const safe = execution.safeAddress;
  const owner = execution.ownerAddress;
  const submitter = execution.executorAddress ?? execution.ownerAddress;

  // RESUME: a prior attempt left a live proposal for this batch.
  const existing = hooks.getProposal();
  if (existing && existing.status !== "superseded") {
    const resumed = await reconcileProposal(context, existing);
    if (resumed) return resumed;
    // reconcileProposal persisted a superseded record — fall through to BUILD.
  }

  // BUILD — verify against the chain, never against a discovery snapshot.
  await switchChain(client, chainId);
  const info = await readSafeInfo(chainId, safe);
  if (!isOwnerOf(info, owner)) {
    throw new SafeNotOwnerError(owner, safe, chainId);
  }
  if (existing && info.nonce > existing.safeNonce) {
    // Its nonce is used, and "superseded" doesn't say by what: earlier versions
    // didn't look, and an earlier read may have come from a node that is behind.
    const executed = await settleIfExecuted(context, existing);
    if (executed) return executed;
  }

  const safeTx = buildSafeTx(context.calls, info.nonce, info.version);
  const safeTxHash = hashSafeTx(chainId, safe, safeTx);
  const record: SafeProposalRecord = {
    chainId,
    safeAddress: safe,
    stepIds: context.stepIds,
    safeTxHash,
    safeNonce: info.nonce,
    ...replacing(existing, info.nonce),
    tx: { to: safeTx.to, value: safeTx.value.toString(), data: safeTx.data, operation: safeTx.operation },
    threshold: info.threshold,
    confirmations: [],
    executor: submitter,
    proposedAt: Date.now(),
    quotedAt: context.quotedAt,
    status: "proposed",
  };

  if (info.threshold === 1) {
    if (isAddressEqual(submitter, owner)) {
      // 1/1 fast path: msg.sender == owner validates the approved-hash
      // sentinel, so no signature popup and no Transaction Service dependency.
      record.confirmations = [{ owner, signature: approvedHashSignature(owner) }];
      return executeSafeTx(context, record);
    }
    // A separate executor submits, so the sentinel can't validate — one
    // EIP-712 signature from the owner, still no service dependency.
    hooks.onProgress?.({ phase: "signing", confirmed: 0, threshold: info.threshold, chainId });
    record.confirmations = [{ owner, signature: await signSafeTx(client, chainId, safe, safeTx, owner) }];
    return executeSafeTx(context, record);
  }

  // SIGN + PROPOSE
  hooks.onProgress?.({ phase: "signing", confirmed: 0, threshold: info.threshold, chainId });
  const signature = await signSafeTx(client, chainId, safe, safeTx, owner);
  record.confirmations = [{ owner, signature }];
  await saveAndPropose(context, record);
  hooks.onProgress?.({ phase: "proposed", confirmed: 1, threshold: info.threshold, safeTxHash, chainId });

  return awaitConfirmationsAndExecute(context, record);
}

/** Keeps the hashes a new transaction replaces at the same Safe nonce: any one of them may win that nonce. */
function replacing(
  earlier: SafeProposalRecord | undefined,
  safeNonce: number,
): Pick<SafeProposalRecord, "replacedTxHashes"> {
  if (earlier?.safeNonce !== safeNonce) return { replacedTxHashes: undefined };
  return { replacedTxHashes: [...(earlier.replacedTxHashes ?? []), earlier.safeTxHash] };
}

/**
 * Saves a proposal that is about to be posted or executed. When it can't be
 * stored, the earlier one is put back and this throws, so nothing goes out.
 */
function saveBeforeSending(hooks: SafeStepHooks, record: SafeProposalRecord): void {
  const earlier = hooks.getProposal();
  if (hooks.persistProposal(record) !== false) return;
  if (earlier) hooks.persistProposal(earlier);
  else hooks.removeProposal?.();
  throw new RunNotSavedError();
}

/**
 * Saves the proposal, then posts it: a co-signer may execute it from the moment
 * the service has it. One the service refuses is superseded, so a retry signs a
 * new one; after any other error a resume posts the same one again.
 */
async function saveAndPropose(context: SafeSendContext, record: SafeProposalRecord): Promise<void> {
  const { hooks, execution } = context;
  const sender = execution.ownerAddress;
  const own = record.confirmations.find((confirmation) => isAddressEqual(confirmation.owner, sender));
  if (!own) throw new SafeNotOwnerError(sender, record.safeAddress, record.chainId);
  saveBeforeSending(hooks, { ...record });
  try {
    await proposeSafeTx(record.chainId, record.safeAddress, {
      ...record.tx,
      safeTxGas: "0",
      baseGas: "0",
      gasPrice: "0",
      gasToken: "0x0000000000000000000000000000000000000000",
      refundReceiver: "0x0000000000000000000000000000000000000000",
      nonce: record.safeNonce,
      contractTransactionHash: record.safeTxHash,
      sender,
      signature: own.signature,
      origin: JSON.stringify({ name: "octo.cash", url: "https://octo.cash" }),
    });
  } catch (error) {
    const refused = error instanceof Error && /^SafeServiceError.*\(4(?!08|29)\d\d\)/.test(error.message);
    if (refused) hooks.persistProposal({ ...record, status: "superseded" });
    throw error;
  }
}

/**
 * The proposal's Safe nonce is used: settles when our transaction used it, and
 * returns null when another one did or ours failed. Throws when the chain can't tell.
 */
async function settleIfExecuted(
  context: SafeSendContext,
  record: SafeProposalRecord,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]] | null> {
  const { hooks, chainId } = context;
  if (!hooks.findExecution) return null;
  let execution: SafeExecution;
  try {
    execution = await hooks.findExecution(record);
  } catch (cause) {
    throw new SendUncertainError(`Can't read whether Safe transaction ${record.safeTxHash} was executed`, { cause });
  }
  if (execution.kind !== "success") return null;
  const { hash } = execution;
  const receipt = await retryOnRateLimit(() => getPublicClient(chainId).getTransactionReceipt({ hash }));
  hooks.persistProposal({ ...record, status: "executed", executedTxHash: hash });
  return [hash, [(receipt.logs ?? []) as { address: Address; data: Hex; topics: Hex[] }[]]];
}

/**
 * As {@link settleIfExecuted}, but otherwise marks the proposal superseded and
 * throws. A superseded proposal is built again on retry, so when the chain
 * can't tell, the record stays as it is.
 */
async function settleUsedNonce(
  context: SafeSendContext,
  record: SafeProposalRecord,
  reason: string,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> {
  const { hooks } = context;
  const executed = await settleIfExecuted(context, record);
  if (executed) return executed;
  hooks.persistProposal({ ...record, status: "superseded" });
  throw new SafeTxSupersededError(record.safeTxHash, reason);
}

/**
 * Reconciles a persisted proposal against the service + chain. Returns the
 * final result when the transaction was already executed, null when the
 * record was superseded (caller rebuilds fresh), or continues into
 * AWAIT/EXEC.
 */
async function reconcileProposal(
  context: SafeSendContext,
  record: SafeProposalRecord,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]] | null> {
  const { chainId, execution, hooks } = context;
  const submitter = execution.executorAddress ?? execution.ownerAddress;

  let service: SafeServiceTx | null = null;
  let unknownToService = false;
  try {
    service = await getSafeTx(chainId, record.safeTxHash);
    unknownToService = service === null;
  } catch {
    // Service unreachable — the on-chain nonce probe below still decides.
  }

  if (service?.isExecuted) {
    return settleExecutedElsewhere(context, record, service);
  }

  let onChainNonce: number;
  try {
    onChainNonce = await readSafeNonce(chainId, execution.safeAddress);
  } catch {
    // Can't read the chain — keep waiting on the existing record; the next
    // poll (or resume) probes again.
    onChainNonce = record.safeNonce;
  }
  if (onChainNonce > record.safeNonce) {
    // Either ours was executed and the service doesn't know yet, or an
    // on-chain rejection or a competing queued transaction won the slot.
    return settleUsedNonce(context, record, "its Safe nonce was consumed by another transaction");
  }

  // A 1/1 record whose approved-hash sentinel belongs to an owner other than
  // the current submitter can't be executed by us — rebuild. (EIP-712
  // signatures never match the sentinel shape and always survive.)
  const usable = record.confirmations.filter((confirmation) => !isForeignApprovedHash(confirmation, submitter));
  if (usable.length === 0 && record.confirmations.length > 0 && record.threshold === 1) {
    hooks.persistProposal({ ...record, status: "superseded" });
    return null;
  }

  // Saved but never posted (the tab closed or the POST failed): co-signers can't see it yet.
  const signedByOwner = usable.some((confirmation) => isAddressEqual(confirmation.owner, execution.ownerAddress));
  if (unknownToService && record.status === "proposed" && usable.length < record.threshold && signedByOwner) {
    await saveAndPropose(context, record);
  }

  return awaitConfirmationsAndExecute(context, { ...record, confirmations: usable, executor: submitter });
}

/** Fetches the receipt of a proposal someone else executed and settles from it. */
async function settleExecutedElsewhere(
  context: SafeSendContext,
  record: SafeProposalRecord,
  service: SafeServiceTx,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> {
  const { chainId, hooks } = context;
  const executedHash = service.transactionHash;
  if (service.isSuccessful === false) {
    hooks.persistProposal({ ...record, status: "superseded", executedTxHash: executedHash ?? undefined });
    throw new SendCallsError(`Safe transaction ${record.safeTxHash} was executed but its inner call failed`, {
      transactionHash: executedHash ?? undefined,
    });
  }
  if (!executedHash) {
    // Executed per the service but no hash yet (indexing lag) — treat as
    // still pending; the AWAIT loop will pick it up.
    return awaitConfirmationsAndExecute(context, record);
  }
  const receipt = await retryOnRateLimit(() => getPublicClient(chainId).getTransactionReceipt({ hash: executedHash }));
  if (receipt.status !== "success") {
    hooks.persistProposal({ ...record, status: "superseded", executedTxHash: executedHash });
    throw new SendCallsError(`Safe transaction ${record.safeTxHash} execution reverted on-chain`, {
      transactionHash: executedHash,
    });
  }
  hooks.persistProposal({ ...record, status: "executed", executedTxHash: executedHash });
  const logs = (receipt.logs ?? []) as { address: Address; data: Hex; topics: Hex[] }[];
  return [executedHash, [logs]];
}

/** AWAIT: poll the service until threshold is met, then EXEC. */
async function awaitConfirmationsAndExecute(
  context: SafeSendContext,
  record: SafeProposalRecord,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> {
  const { chainId, execution, hooks } = context;
  let confirmations = record.confirmations;
  let threshold = record.threshold;
  const deadline = Date.now() + CONFIRMATION_WAIT_TIMEOUT_MS;

  while (confirmations.length < threshold) {
    let service: SafeServiceTx | null = null;
    try {
      service = await getSafeTx(chainId, record.safeTxHash);
    } catch {
      // Poll errors are swallowed (like the attestation poll) — keep waiting.
    }

    if (service?.isExecuted) {
      return settleExecutedElsewhere(context, { ...record, confirmations }, service);
    }
    if (service?.confirmationsRequired) threshold = service.confirmationsRequired;

    confirmations = mergeConfirmations(confirmations, service);
    hooks.onProgress?.({
      phase: "confirmations",
      confirmed: confirmations.length,
      threshold,
      safeTxHash: record.safeTxHash,
      chainId,
    });
    if (confirmations.length >= threshold) break;

    try {
      const onChainNonce = await readSafeNonce(chainId, execution.safeAddress);
      if (onChainNonce > record.safeNonce) {
        return await settleUsedNonce(
          context,
          { ...record, confirmations },
          "a co-signer rejected or replaced it in the Safe",
        );
      }
    } catch (error) {
      if (error instanceof SafeTxSupersededError) throw error;
      // Chain probe failed — keep waiting.
    }

    if (Date.now() >= deadline) {
      hooks.persistProposal({ ...record, confirmations });
      throw new SafeConfirmationTimeoutError(record.safeTxHash, confirmations.length, threshold);
    }
    await abortableSleep(CONFIRMATION_POLL_INTERVAL_MS);
  }

  return executeSafeTx(context, { ...record, confirmations, threshold });
}

/** EXEC: submit execTransaction from the plan-stamped executor (owner by default). */
async function executeSafeTx(
  context: SafeSendContext,
  record: SafeProposalRecord,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> {
  const { eoaSend, txId, chainId, execution, hooks } = context;
  const executor = execution.executorAddress ?? execution.ownerAddress;

  const execCall: Call = {
    to: execution.safeAddress,
    data: encodeExecTransaction(txFromRecord(record), record.confirmations),
  };

  saveBeforeSending(hooks, { ...record, status: "executing", executor });
  hooks.onProgress?.({
    phase: "executing",
    confirmed: record.confirmations.length,
    threshold: record.threshold,
    safeTxHash: record.safeTxHash,
    chainId,
  });

  try {
    const [hash, logs] = await eoaSend(txId, chainId, executor, [execCall], "atomic-steps", context.retryHints);
    hooks.persistProposal({ ...record, status: "executed", executor, executedTxHash: hash as Hex });
    return [hash, logs];
  } catch (error) {
    if (error instanceof RunNotSavedError) throw error; // nothing was sent
    // A revert here means the exact proposal can no longer execute. Probe the
    // nonce first: an advanced nonce means a competing/rejection tx won the
    // slot, or this one landed after all. Otherwise, for quote-bearing steps,
    // the usual culprit is a stale `minOutputAmount` floor after a long
    // co-signer wait — refresh the proposal with fresh quotes at the same nonce.
    try {
      const onChainNonce = await readSafeNonce(chainId, execution.safeAddress);
      if (onChainNonce > record.safeNonce) {
        return await settleUsedNonce(context, record, "its Safe nonce advanced before our execution landed");
      }
    } catch (probeError) {
      if (probeError instanceof SafeTxSupersededError || probeError instanceof SendUncertainError) throw probeError;
    }

    const isEstimateRevert = error instanceof SendCallsError && /would revert/i.test(error.message);
    if (isEstimateRevert && hooks.rebuildCalls && !context.isRefreshAttempt) {
      return refreshProposal(context, record);
    }
    throw error;
  }
}

/**
 * Supersedes a proposal whose execTransaction would revert (stale quote
 * floor, invalidated signatures) with a freshly-built replacement at the same
 * Safe nonce — proposing at the same nonce IS the cancellation mechanism.
 * 1/1 Safes execute the replacement immediately (the step's pre-execution
 * quote refresh already got user consent for the new baseline); multisigs
 * persist the replacement and pause so co-signers re-confirm.
 */
async function refreshProposal(
  context: SafeSendContext,
  staleRecord: SafeProposalRecord,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> {
  const { client, chainId, execution, hooks } = context;
  const safe = execution.safeAddress;
  const owner = execution.ownerAddress;
  const submitter = execution.executorAddress ?? execution.ownerAddress;
  // biome-ignore lint/style/noNonNullAssertion: caller gates on hooks.rebuildCalls
  const calls = await hooks.rebuildCalls!();

  const info = await readSafeInfo(chainId, safe);
  if (info.nonce > staleRecord.safeNonce) {
    // Executed or replaced since: a rebuild would go out next to it, not instead of it.
    return settleUsedNonce(context, staleRecord, "its Safe nonce advanced before it could be refreshed");
  }
  const safeTx = buildSafeTx(calls, info.nonce, info.version);
  const safeTxHash = hashSafeTx(chainId, safe, safeTx);
  const record: SafeProposalRecord = {
    ...staleRecord,
    safeTxHash,
    safeNonce: info.nonce,
    ...replacing(staleRecord, info.nonce),
    tx: { to: safeTx.to, value: safeTx.value.toString(), data: safeTx.data, operation: safeTx.operation },
    threshold: info.threshold,
    executor: submitter,
    proposedAt: Date.now(),
    quotedAt: Date.now(),
    status: "proposed",
  };

  if (info.threshold === 1) {
    record.confirmations = isAddressEqual(submitter, owner)
      ? [{ owner, signature: approvedHashSignature(owner) }]
      : [{ owner, signature: await signSafeTx(client, chainId, safe, safeTx, owner) }];
    return executeSafeTx({ ...context, isRefreshAttempt: true }, record);
  }

  const signature = await signSafeTx(client, chainId, safe, safeTx, owner);
  record.confirmations = [{ owner, signature }];
  await saveAndPropose(context, record);
  throw new SafeTxSupersededError(
    staleRecord.safeTxHash,
    "it went stale while waiting for co-signers and was replaced with freshly-quoted calldata at the same nonce — co-signers must confirm the replacement; retry to continue waiting",
  );
}

/** True when `wallet` is a Safe in the plan's account snapshot. */
export function isSafeWallet(state: ConsolidationState, wallet: Address): boolean {
  const account = toAccountsMap(state.accounts).get(wallet.toLowerCase());
  return account?.kind === "safe";
}
