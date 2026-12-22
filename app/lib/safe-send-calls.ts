import type { Account, Address, Call, Chain, Hex, HttpTransport, Log, WalletClient } from "viem";
import { isAddressEqual } from "viem";
import { accountFor, atomicOn, toAccountsMap } from "./accounts";
import { getPendingSafeTxs, getSafeTx, proposeSafeTx, type SafeServiceTx } from "./api/safe-transaction-service";
import { simulateCallLogs } from "./delora";
import { isUserRejection, NotAllowedError, RunNotSavedError, SendUncertainError } from "./errors";
import { NotFinalError } from "./finality";
import type { Proof } from "./open-sends";
import { noteBlock } from "./open-sends";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import {
  approvedHashSignature,
  buildSafeTx,
  callsInSafeTx,
  encodeExecTransaction,
  hashSafeTx,
  isApprovalMark,
  isOwnerOf,
  isValidAtAnyNumber,
  logsOfRequest,
  mayBePosted,
  readSafeInfo,
  SafeConfirmationTimeoutError,
  type SafeExecution,
  SafeNotOwnerError,
  type SafeOnChainInfo,
  SafeQueueBlockedError,
  SafeSignatureRefusedError,
  type SafeTxData,
  SafeTxSupersededError,
  safeExecutionsIn,
  signSafeTx,
  versionsOf,
} from "./safe";
import { prepareSendCalls, SendCallsError, type SendCallsFn, switchChain } from "./send-calls";
import type { SendGate } from "./send-gate";
import { type SmartStepHooks, sendCallsViaSmart } from "./smart-send-calls";
import type {
  ConsolidationState,
  SafeProposalRecord,
  SafeStepExecution,
  SmartStepExecution,
  TokenAmount,
  TransactionStep,
} from "./types";

/** How long a Safe with one signer waits for the queue, which it can do without. */
const QUEUE_CHECK_TIMEOUT_MS = 10_000;

/** The Safe refused the signatures (GS020 to GS026), which says nothing about the calls. */
const SIGNATURES_REFUSED = /\bGS02\d\b/;
/** The wallet's transaction was never sent, or it was mined and did nothing. */
const isSurelyNothing = (error: unknown) =>
  isUserRejection(error) || (error instanceof SendCallsError && /would revert|reverted/i.test(error.message));
/** The calls inside failed, so the signatures were accepted. */
const CALLS_FAILED = /\bGS013\b/;

/** Progress of a Safe transaction while its step runs. */
export interface SafeStepProgress {
  phase: "signing" | "proposed" | "executing";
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
   * co-signers can re-confirm. Throws when the price fell too far, before
   * anything is signed: the person first sees the new amount.
   */
  rebuildCalls?: () => Promise<Call[]>;
  /**
   * Reads from the chain whether the proposal was executed, once its Safe nonce
   * is used; throws when that can't be read. The executor always provides it:
   * without it a used nonce counts as replaced, also when our own transaction used it.
   */
  findExecution?: (record: SafeProposalRecord) => Promise<SafeExecution>;
  /** False when this execution counts for another run or step, so not for this one. Throws when that can't be told. */
  claim?: (proof: Proof) => boolean;
}

export interface StepSendHooks {
  safe: SafeStepHooks;
  smart: SmartStepHooks;
  /** Decides for each request of this step whether it may go out, and saves it, whichever account it is for. */
  gate: SendGate;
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
  const { gate } = hooks;
  const eoaSend = prepareSendCalls(client, gate);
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
        gate,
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
        gate,
      });
    }

    return eoaSend(txId, chainId, from, calls, mode, retryHints);
  };
};

/**
 * Goes on with the Safe proposal a step already has: executes or settles it, or
 * pauses again while signatures are missing. Needs no calls, so nothing is quoted
 * or simulated unless the proposal went stale. Null when a new one has to be built.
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
      eoaSend: prepareSendCalls(client, hooks.gate),
      txId,
      chainId: step.chainId,
      execution,
      stepIds: batchStepIds(state, execution),
      calls: [],
      hooks: hooks.safe,
      gate: hooks.gate,
      retryHints: step.retryHints,
      quotedAt: step.quotedAt,
    },
    record,
  );
  return resumed ? resumed[0] : null;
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
  return isApprovalMark(confirmation.owner, confirmation.signature) && !isAddressEqual(confirmation.owner, executor);
}

/** The signatures the Safe accepts now: one of a former owner makes it refuse all of them. */
function ownerSignatures(record: SafeProposalRecord, info: SafeOnChainInfo): SafeProposalRecord["confirmations"] {
  return record.confirmations.filter(({ owner }) => isOwnerOf(info, owner));
}

/** Saves signatures collected since the last save, for a stop before sending. Never saves a request that wasn't yet. */
function keepSignatures(hooks: SafeStepHooks, record: SafeProposalRecord): void {
  const saved = hooks.getProposal();
  if (saved?.safeTxHash !== record.safeTxHash) return;
  const isNew = record.confirmations.length > saved.confirmations.length || record.threshold !== saved.threshold;
  if (isNew) hooks.persistProposal(record);
}

/** Whether the request's own calls fail when the Safe makes them now. False when that can't be tried. */
async function callsFail({ chainId, safeAddress, tx }: SafeProposalRecord): Promise<boolean> {
  try {
    const calls = callsInSafeTx({ ...tx, value: BigInt(tx.value) });
    return "revertReason" in (await simulateCallLogs(chainId, safeAddress, calls));
  } catch (error) {
    console.warn(`[safe] can't try the calls of Safe ${safeAddress}`, error);
    return false;
  }
}

/** Stops until more owners have signed, which can take days. The request and its signatures stay saved. */
function pauseForSignatures(hooks: SafeStepHooks, record: SafeProposalRecord, confirmed: number): never {
  if (hooks.getProposal()?.safeTxHash !== record.safeTxHash || !mayBePosted(record)) {
    // The others can't have it, so there is nothing to wait for: a retry signs and posts it.
    throw new Error(`ExternalAPIError: Safe ${record.safeAddress} needs more signatures now, nothing was sent`);
  }
  hooks.persistProposal({ ...record, status: "proposed" });
  throw new SafeConfirmationTimeoutError(record.safeTxHash, confirmed, record.threshold);
}

/** The number for a new request: after everything that waits in the Safe. Throws when the queue can't be read. */
export async function nextSafeNonce(chainId: number, safe: Address, onChainNonce: number): Promise<number> {
  let pending: SafeServiceTx[];
  try {
    pending = await getPendingSafeTxs(chainId, safe, onChainNonce);
  } catch (cause) {
    throw new Error(`ExternalAPIError: Can't read what is waiting in Safe ${safe}`, { cause });
  }
  return pending.reduce((next, { nonce }) => Math.max(next, nonce + 1), onChainNonce);
}

/**
 * Whether a Safe that needs one signature has another transaction waiting at
 * this request's number; its own earlier versions don't count. When the queue
 * can't be read it goes on, because sending doesn't need the service.
 */
async function isAnotherWaiting(record: SafeProposalRecord): Promise<boolean> {
  if (record.threshold !== 1) return false;
  const { chainId, safeAddress, safeNonce } = record;
  const own = [record.safeTxHash, ...(record.replacedTxHashes ?? [])].map((hash) => hash.toLowerCase());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const noAnswer = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("no answer")), QUEUE_CHECK_TIMEOUT_MS);
  });
  try {
    const pending = await Promise.race([getPendingSafeTxs(chainId, safeAddress, safeNonce), noAnswer]);
    return pending.some((tx) => tx.nonce === safeNonce && !own.includes(tx.safeTxHash.toLowerCase()));
  } catch (error) {
    console.warn(`[safe] can't read what is waiting in Safe ${safeAddress}`, error);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** With one signature needed: stops before asking for it when the request couldn't be sent now. */
async function assertTurnBeforeSigning(record: SafeProposalRecord, onChainNonce: number): Promise<void> {
  if (onChainNonce < record.safeNonce || (await isAnotherWaiting(record))) {
    throw new SafeQueueBlockedError(record.chainId, record.safeAddress);
  }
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
  gate: SendGate;
  retryHints?: Parameters<SendCallsFn>[5];
  quotedAt?: number;
  /** Set on the one allowed refresh attempt to prevent rebuild loops. */
  isRefreshAttempt?: boolean;
}

/** Asks `owner` to sign `tx`. `isShared`: the other owners get it. */
async function signRequest(
  { client, chainId, execution, gate, retryHints: hints }: SafeSendContext,
  tx: SafeTxData,
  owner: Address,
  isShared: boolean,
): Promise<Hex> {
  const safe = execution.safeAddress;
  const safeTxHash = hashSafeTx(chainId, safe, tx);
  const request = { chainId, wallet: owner, safe, number: tx.nonce, safeTxHash, isShared, hints };
  return signSafeTx(client, chainId, safe, tx, owner, await gate.askSafe({ kind: "sign", ...request }));
}

/**
 * The Safe submission state machine:
 *
 * RESUME  — a persisted non-terminal proposal reconciles against the service
 *           (executed elsewhere → done; nonce consumed → superseded) or
 *           goes on to CHECK with its stored signatures.
 * BUILD   — on-chain owners/threshold/nonce are the source of truth. A request
 *           that replaces an earlier one keeps its number until the Safe used
 *           it: at two numbers both could be executed, and pay twice. A new
 *           one goes after what is waiting, or with one signature needed at
 *           the on-chain number, unless another transaction waits there.
 * SIGN    — 1/1 with the owner submitting: approved-hash sentinel, no popup,
 *           and no need for the service. Otherwise: EIP-712 signTypedData from the
 *           owner — required when a separate executor submits, since the
 *           sentinel only validates for msg.sender, and when it replaces one
 *           that can still be executed, since the sentinel fits every number.
 * PROPOSE — POST to the Transaction Service; the record persists BEFORE the
 *           POST so a tab close never loses a proposal co-signers can see.
 * CHECK   — one look at the service for signatures, or an execution by someone
 *           else. The chain decides whether they are enough: its owners and
 *           threshold, not the service's. Too few → the run pauses, and the
 *           person continues it later. Nothing waits inside the run.
 * EXEC    — only when the fresh on-chain nonce is ours: higher means it was
 *           used, lower that others go first. Then execTransaction goes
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

  if (existing?.outcome && info.nonce <= existing.safeNonce) {
    // Its number is known to be used, so this node is behind.
    throw new Error(`ExternalAPIError: The nonce of Safe ${safe} was out of date, nothing was sent`);
  }

  let safeNonce: number;
  if (existing && info.nonce <= existing.safeNonce) safeNonce = existing.safeNonce;
  else safeNonce = info.threshold === 1 ? info.nonce : await nextSafeNonce(chainId, safe, info.nonce);

  const safeTx = buildSafeTx(context.calls, safeNonce, info.version);
  const safeTxHash = hashSafeTx(chainId, safe, safeTx);
  const record: SafeProposalRecord = {
    chainId,
    safeAddress: safe,
    stepIds: context.stepIds,
    safeTxHash,
    safeNonce,
    ...replacing(existing, safeNonce),
    tx: { to: safeTx.to, value: safeTx.value.toString(), data: safeTx.data, operation: safeTx.operation },
    threshold: info.threshold,
    confirmations: [],
    executor: submitter,
    proposedAt: Date.now(),
    quotedAt: context.quotedAt,
    status: "proposed",
  };

  if (info.threshold === 1) {
    if (canUseSentinel(existing, record, owner)) {
      // 1/1 fast path: msg.sender == owner validates the approved-hash
      // sentinel, so no signature popup.
      record.confirmations = [{ owner, signature: approvedHashSignature(owner) }];
      return executeSafeTx(context, record);
    }
    // A separate executor submits, so the sentinel can't validate, or an
    // earlier one can still be executed — one EIP-712 signature from the owner.
    await assertTurnBeforeSigning(record, info.nonce);
    hooks.onProgress?.({ phase: "signing", confirmed: 0, threshold: info.threshold, chainId });
    record.confirmations = [{ owner, signature: await signRequest(context, safeTx, owner, false) }];
    return executeSafeTx(context, record);
  }

  // SIGN + PROPOSE
  hooks.onProgress?.({ phase: "signing", confirmed: 0, threshold: info.threshold, chainId });
  const signature = await signRequest(context, safeTx, owner, true);
  record.confirmations = [{ owner, signature }];
  const posted = await saveAndPropose(context, record);
  hooks.onProgress?.({ phase: "proposed", confirmed: 1, threshold: info.threshold, safeTxHash, chainId });

  return checkAndExecute(context, posted);
}

/**
 * Keeps the hashes a new transaction replaces at the same Safe nonce, and whether they may be posted: any one of them
 * may win that nonce.
 */
function replacing(
  earlier: SafeProposalRecord | undefined,
  safeNonce: number,
): Pick<SafeProposalRecord, "replacedTxHashes" | "posted"> {
  if (earlier?.safeNonce !== safeNonce) return { replacedTxHashes: undefined, posted: false };
  return {
    replacedTxHashes: [...(earlier.replacedTxHashes ?? []), earlier.safeTxHash],
    posted: mayBePosted(earlier),
  };
}

/**
 * What our wallet was asked to send before `tx` and can still go through. The hints say that something can: the new one
 * then takes the same nonce of the wallet. Without them it starts at a nonce of its own.
 */
function sentBefore(context: SafeSendContext, tx: SafeProposalRecord["tx"]): SafeProposalRecord["sentBefore"] {
  if (!context.retryHints) return { txs: [] };
  const saved = context.hooks.getProposal();
  if (!saved) return { txs: [], hasUnknown: true };
  const isSame = (one: SafeProposalRecord["tx"], other: SafeProposalRecord["tx"]) =>
    one.to === other.to && one.value === other.value && one.data === other.data && one.operation === other.operation;
  const earlier = saved.sentBefore;
  const txs = [...(earlier?.txs ?? []), saved.tx].filter(
    (one, index, all) => !isSame(one, tx) && all.findIndex((other) => isSame(one, other)) === index,
  );
  return {
    txs,
    ...(!earlier || earlier.hasUnknown ? { hasUnknown: true as const } : {}),
    ...(isValidAtAnyNumber(saved) ? { isAnyNumber: true as const } : {}),
  };
}

/**
 * Whether the owner who sends can leave out a real signature. The Safe then accepts the transaction at any number, so
 * not when the one it replaces at this number can still be executed: both would go through, one after the other.
 */
function canUseSentinel(earlier: SafeProposalRecord | undefined, record: SafeProposalRecord, owner: Address): boolean {
  if (!isAddressEqual(record.executor, owner)) return false;
  if (earlier?.safeNonce !== record.safeNonce) return true;
  return !mayBePosted(earlier) && isValidAtAnyNumber(earlier);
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
 * new one; after any other error a resume posts the same one again. Returns
 * the record marked as posted, to go on with: later saves keep the mark.
 */
async function saveAndPropose(context: SafeSendContext, unposted: SafeProposalRecord): Promise<SafeProposalRecord> {
  const { hooks, execution } = context;
  // Before the post, since one that fails or times out may have arrived.
  const record: SafeProposalRecord = { ...unposted, posted: true, status: "proposed" };
  const sender = execution.ownerAddress;
  const own = record.confirmations.find((confirmation) => isAddressEqual(confirmation.owner, sender));
  if (!own) throw new SafeNotOwnerError(sender, record.safeAddress, record.chainId);
  const { chainId, safeAddress: safe, safeNonce: number, safeTxHash } = record;
  const { retryHints: hints, gate } = context;
  const request = { chainId, wallet: sender, safe, number, safeTxHash, isShared: true, hints };
  const permission = await gate.askSafe({ kind: "post", ...request });
  saveBeforeSending(hooks, record);
  const payload = {
    ...record.tx,
    safeTxGas: "0",
    baseGas: "0",
    gasPrice: "0",
    gasToken: "0x0000000000000000000000000000000000000000" as Address,
    refundReceiver: "0x0000000000000000000000000000000000000000" as Address,
    nonce: number,
    contractTransactionHash: safeTxHash,
    sender,
    signature: own.signature,
    origin: JSON.stringify({ name: "octo.cash", url: "https://octo.cash" }),
  };
  try {
    await proposeSafeTx(chainId, safe, payload, permission);
  } catch (error) {
    const refused = error instanceof Error && /^SafeServiceError.*\(4(?!08|29)\d\d\)/.test(error.message);
    if (refused) hooks.persistProposal({ ...record, status: "superseded" });
    throw error;
  }
  return record;
}

/**
 * Posts a saved request that the service doesn't have, so the other owners
 * can't see it. One made when a single signature was enough has no real one
 * yet: that is asked for now, for the same transaction.
 */
async function postSaved(
  context: SafeSendContext,
  record: SafeProposalRecord,
  info: SafeOnChainInfo | undefined,
): Promise<SafeProposalRecord> {
  const { client, chainId, execution, hooks } = context;
  const { safeAddress: safe, ownerAddress: owner } = execution;
  const isOwn = (confirmation: { owner: Address }) => isAddressEqual(confirmation.owner, owner);
  const own = record.confirmations.find(isOwn);
  if (own && own.signature.toLowerCase() !== approvedHashSignature(owner).toLowerCase()) {
    return saveAndPropose(context, record);
  }
  if (!info) return record;
  if (!isOwnerOf(info, owner)) throw new SafeNotOwnerError(owner, safe, chainId);
  const others = record.confirmations.filter((confirmation) => !isOwn(confirmation));
  await switchChain(client, chainId);
  hooks.onProgress?.({ phase: "signing", confirmed: others.length, threshold: info.threshold, chainId });
  const signature = await signRequest(context, txFromRecord(record), owner, true);
  return saveAndPropose(context, {
    ...record,
    threshold: info.threshold,
    confirmations: [...others, { owner, signature }],
  });
}

type SentLogs = { address: Address; data: Hex; topics: Hex[] }[];
const ownLogs = (record: SafeProposalRecord, logs: unknown) =>
  logsOfRequest((logs ?? []) as SentLogs, record.safeAddress, versionsOf(record));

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
  noteBlock(hash, receipt);
  hooks.persistProposal({ ...record, status: "executed", executedTxHash: hash });
  return [hash, [ownLogs(record, receipt.logs)]];
}

/**
 * As {@link settleIfExecuted}, but otherwise marks the proposal superseded and
 * throws. A superseded proposal is built again on retry, so when the chain
 * can't tell, the record stays as it is. So it does when something we sent may
 * still land at a later number; the retry settles that first.
 */
async function settleUsedNonce(
  context: SafeSendContext,
  record: SafeProposalRecord,
  reason: string,
  mayBeSent = context.retryHints !== undefined,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> {
  const { hooks } = context;
  const executed = await settleIfExecuted(context, record);
  if (executed) return executed;
  if (mayBeSent && isValidAtAnyNumber(record)) {
    throw new SendUncertainError(`Safe transaction ${record.safeTxHash} lost its number, but can still land`);
  }
  hooks.persistProposal({ ...record, status: "superseded" });
  throw new SafeTxSupersededError(record.safeTxHash, reason);
}

/**
 * Reconciles a persisted proposal against the service + chain. Returns the
 * final result when the transaction was already executed, null when the
 * record was superseded (caller rebuilds fresh), or goes on to CHECK.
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

  // Without an answer nothing is replaced here, and nothing is sent: EXEC needs one.
  const info = await readSafeInfo(chainId, execution.safeAddress).catch(() => undefined);
  if (info && info.nonce > record.safeNonce) {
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

  // Saved but never posted (the tab closed, the POST failed, or one signature was enough then).
  const current: SafeProposalRecord = { ...record, confirmations: usable, executor: submitter };
  const isEnough = info ? ownerSignatures(current, info).length >= info.threshold : usable.length >= record.threshold;
  if (unknownToService && !isEnough) return checkAndExecute(context, await postSaved(context, current, info));
  return checkAndExecute(context, current, service);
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
    // The service is still indexing it, so the chain may already show it.
    if (hooks.findExecution) {
      try {
        return await settleUsedNonce(context, record, "its Safe nonce was used by another transaction");
      } catch (error) {
        if (error instanceof SafeTxSupersededError) throw error;
        console.warn(`[safe] can't read yet how Safe transaction ${record.safeTxHash} was executed`, error);
      }
    }
    // Continue settles it later. Sending it now could only fail.
    keepSignatures(hooks, { ...record, confirmations: mergeConfirmations(record.confirmations, service) });
    throw new Error(`ExternalAPIError: Can't read yet how Safe transaction ${record.safeTxHash} was executed`);
  }
  const receipt = await retryOnRateLimit(() => getPublicClient(chainId).getTransactionReceipt({ hash: executedHash }));
  if (receipt.status !== "success") {
    hooks.persistProposal({ ...record, status: "superseded", executedTxHash: executedHash });
    throw new SendCallsError(`Safe transaction ${record.safeTxHash} execution reverted on-chain`, {
      transactionHash: executedHash,
    });
  }
  const { safeTxHash, safeAddress } = record;
  const executed = safeExecutionsIn((receipt.logs ?? []) as Log[], safeAddress).map((one) => one.safeTxHash);
  if (hooks.claim?.({ chainId, hash: executedHash as Hex, safeTxHash, executed }) === false) {
    hooks.persistProposal({ ...record, status: "superseded" });
    throw new SafeTxSupersededError(safeTxHash, "it was executed for an equal request of another run");
  }
  noteBlock(executedHash as Hex, receipt);
  hooks.persistProposal({ ...record, status: "executed", executedTxHash: executedHash });
  return [executedHash, [ownLogs(record, receipt.logs)]];
}

/** CHECK: adds the signatures the service has (`seen`, when it was just read), then EXEC, which needs enough of them. */
async function checkAndExecute(
  context: SafeSendContext,
  record: SafeProposalRecord,
  seen?: SafeServiceTx | null,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> {
  // Without the service the signatures we have may be enough.
  const service = seen ?? (await getSafeTx(context.chainId, record.safeTxHash).catch(() => null));
  if (service?.isExecuted) return settleExecutedElsewhere(context, record, service);
  return executeSafeTx(context, { ...record, confirmations: mergeConfirmations(record.confirmations, service) });
}

/**
 * EXEC: submit execTransaction from the plan-stamped executor (owner by default).
 * One fresh read of the chain decides first whether that can be done now.
 */
async function executeSafeTx(
  context: SafeSendContext,
  unchecked: SafeProposalRecord,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> {
  const { eoaSend, txId, chainId, execution, hooks } = context;
  const executor = execution.executorAddress ?? execution.ownerAddress;

  const info = await readSafeInfo(chainId, execution.safeAddress).catch((cause) => {
    const { confirmations, threshold } = unchecked;
    if (confirmations.length < threshold) pauseForSignatures(hooks, unchecked, confirmations.length);
    keepSignatures(hooks, unchecked);
    throw new Error(`ExternalAPIError: Can't read Safe ${execution.safeAddress}, nothing was sent`, { cause });
  });
  const record: SafeProposalRecord = {
    ...unchecked,
    threshold: info.threshold,
    sentBefore: sentBefore(context, unchecked.tx),
  };
  if (info.nonce > record.safeNonce) {
    // Built from a node that was behind. Never saved and replacing nothing, so there is nothing to look for.
    if (hooks.getProposal()?.safeTxHash !== record.safeTxHash && !record.replacedTxHashes?.length) {
      throw new Error(`ExternalAPIError: The nonce of Safe ${execution.safeAddress} was out of date, nothing was sent`);
    }
    return settleUsedNonce(context, record, "its Safe nonce was used before our execution");
  }
  let signatures = ownerSignatures(record, info);
  if (signatures.length < info.threshold) pauseForSignatures(hooks, record, signatures.length);
  if (info.nonce < record.safeNonce || (await isAnotherWaiting(record))) {
    keepSignatures(hooks, record);
    throw new SafeQueueBlockedError(chainId, execution.safeAddress);
  }

  // The mark of whoever sends is valid at every number. When others can execute this request too, ours could then go
  // through after theirs, as soon as the Safe needs one signature. So it goes out with signatures for this number only.
  if (info.threshold > 1 || mayBePosted(record)) {
    const isMark = (one: { owner: Address; signature: Hex }) =>
      isAddressEqual(one.owner, executor) && isApprovalMark(one.owner, one.signature);
    if (signatures.some(isMark)) {
      const others = signatures.filter((one) => !isMark(one));
      if (others.length < info.threshold) {
        await switchChain(context.client, chainId);
        const signature = await signRequest(context, txFromRecord(record), executor, false);
        others.push({ owner: executor, signature });
      }
      signatures = others;
      record.confirmations = others;
    }
  }

  const execCall: Call = {
    to: execution.safeAddress,
    data: encodeExecTransaction(txFromRecord(record), signatures),
  };

  saveBeforeSending(hooks, { ...record, status: "executing", executor });
  hooks.onProgress?.({
    phase: "executing",
    confirmed: signatures.length,
    threshold: record.threshold,
    safeTxHash: record.safeTxHash,
    chainId,
  });

  try {
    const [hash, logs] = await eoaSend(txId, chainId, executor, [execCall], "atomic-steps", context.retryHints);
    hooks.persistProposal({ ...record, status: "executed", executor, executedTxHash: hash as Hex });
    return [hash, logs];
  } catch (error) {
    if ([RunNotSavedError, NotAllowedError, NotFinalError].some((one) => error instanceof one)) throw error; // nothing was sent
    // A revert here means the exact proposal can no longer execute. Probe the
    // nonce first: an advanced nonce means a competing/rejection tx won the
    // slot, or this one landed after all. Otherwise, for quote-bearing steps,
    // the usual culprit is a stale `minOutputAmount` floor after a long
    // co-signer wait — refresh the proposal with fresh quotes at the same nonce.
    let now: SafeOnChainInfo | undefined;
    try {
      now = await readSafeInfo(chainId, execution.safeAddress);
      if (now.nonce > record.safeNonce) {
        const mayBeSent = context.retryHints !== undefined || !isSurelyNothing(error);
        const reason = "its Safe nonce advanced before our execution landed";
        return await settleUsedNonce(context, { ...record, executor }, reason, mayBeSent);
      }
    } catch (probeError) {
      if (probeError instanceof SafeTxSupersededError || probeError instanceof SendUncertainError) throw probeError;
    }

    const isEstimateRevert = error instanceof SendCallsError && /would revert/i.test(error.message);
    if (isEstimateRevert) {
      // The owners, threshold or nonce we read were out of date. The request itself is fine, so it isn't replaced.
      const valid = now ? ownerSignatures(record, now).length : 0;
      if (now && valid < now.threshold) {
        pauseForSignatures(hooks, { ...record, threshold: now.threshold }, valid);
      }
      if (now && now.nonce < record.safeNonce) throw new SafeQueueBlockedError(chainId, execution.safeAddress);
      const kept = (why: string) =>
        new Error(`ExternalAPIError: Safe ${execution.safeAddress} ${why}, nothing was sent`, { cause: error });
      if (SIGNATURES_REFUSED.test(error.message)) {
        // Without the request in Safe, there is nothing the owners can do there.
        if (!mayBePosted(record)) throw kept("refused the signature");
        throw new SafeSignatureRefusedError(record.safeTxHash, execution.safeAddress, { cause: error });
      }
      if (hooks.rebuildCalls && !context.isRefreshAttempt) {
        // Only its own calls failing is a reason to ask everyone again.
        const isStale = CALLS_FAILED.test(error.message) || (now !== undefined && (await callsFail(record)));
        if (!isStale) throw kept("would revert for a reason we don't know");
        return refreshProposal(context, record);
      }
    }
    throw error;
  }
}

/**
 * Supersedes a proposal whose execTransaction would revert (stale quote
 * floor) with a freshly-built replacement at the same Safe nonce, also when the
 * node that answers is behind — proposing at the same nonce IS the cancellation
 * mechanism.
 * The rebuild checks the price first, and throws when it fell too far. The
 * request then stays, and only the next retry replaces it.
 * 1/1 Safes execute the replacement immediately; multisigs post it and pause
 * so co-signers re-confirm.
 */
async function refreshProposal(
  context: SafeSendContext,
  staleRecord: SafeProposalRecord,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> {
  const { chainId, execution, hooks } = context;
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
  const { safeNonce } = staleRecord;
  const safeTx = buildSafeTx(calls, safeNonce, info.version);
  const safeTxHash = hashSafeTx(chainId, safe, safeTx);
  const record: SafeProposalRecord = {
    ...staleRecord,
    safeTxHash,
    ...replacing(staleRecord, safeNonce),
    tx: { to: safeTx.to, value: safeTx.value.toString(), data: safeTx.data, operation: safeTx.operation },
    threshold: info.threshold,
    executor: submitter,
    proposedAt: Date.now(),
    quotedAt: Date.now(),
    status: "proposed",
  };

  if (info.threshold === 1) {
    if (canUseSentinel(staleRecord, record, owner)) {
      record.confirmations = [{ owner, signature: approvedHashSignature(owner) }];
    } else {
      await assertTurnBeforeSigning(record, info.nonce);
      record.confirmations = [{ owner, signature: await signRequest(context, safeTx, owner, false) }];
    }
    return executeSafeTx({ ...context, isRefreshAttempt: true }, record);
  }

  const signature = await signRequest(context, safeTx, owner, true);
  record.confirmations = [{ owner, signature }];
  const posted = await saveAndPropose(context, { ...record, refreshed: true });
  return pauseForSignatures(hooks, posted, 1);
}

/** True when `wallet` is a Safe in the plan's account snapshot. */
export function isSafeWallet(state: ConsolidationState, wallet: Address): boolean {
  const account = toAccountsMap(state.accounts).get(wallet.toLowerCase());
  return account?.kind === "safe";
}
