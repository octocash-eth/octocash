import { type Address, type Hex, isAddressEqual } from "viem";
import { getSafeTx, type SafeServiceTx } from "./api/safe-transaction-service";
import { SendUncertainError } from "./errors";
import { assertBlockFinal, assertNonceFinal, finalBlock, NotFinalError } from "./finality";
import { allSends, claimProof, type OpenSend, surelyHasNonce, usesOwnNonces } from "./open-sends";
import {
  hasRequest,
  isExecutionOf,
  isNumberUsedAt,
  isValidAtAnyNumber,
  mayBePosted,
  readSafeInfo,
  type SafeExecution,
  SafeTxSupersededError,
  versionsOf,
} from "./safe";
import type { RetryHints } from "./send-calls";
import {
  claimFor,
  countsForAnother,
  findOwnExecution,
  hasNearer,
  mayHaveNonce,
  type NonceFacts,
  ownerOf,
  readNonce,
  readReceipt,
  receiptStatus,
  seeNonce,
  useOfNonce,
} from "./send-fate";
import type { SubmittedOutcome } from "./settle-submitted";
import type { ConsolidationState, SafeProposalRecord, SafeStepExecution, TransactionStep } from "./types";

/**
 * What became of a request of a Safe, and of what our own wallet sent for it.
 */

/**
 * Whether what our wallet sent for a Safe's request can still land after the request's number is used, as far as the
 * run knows. {@link settleSafeSend} asks the chain.
 */
export function mayOutliveNumber(
  step: TransactionStep,
  record: SafeProposalRecord,
  state: Pick<ConsolidationState, "prices">,
): boolean {
  if (record.outcome || !isValidAtAnyNumber(record)) return false;
  if (step.attempt || step.retryHints || step.transactionHash) return true;
  // Versions that save prices also save every request to the wallet. An older one saved a record like this only right
  // before it asked the wallet to send it, and kept nothing about what came back.
  return state.prices === undefined && record.sentBefore === undefined && record.status !== "proposed";
}

/** What became of the execTransaction that our own wallet sent for a Safe's request. */
type SafeSend =
  | { kind: "over" } // it did nothing, and can't land any more
  | { kind: "settled"; hash: Hex }
  | { kind: "pending"; retryHints: RetryHints } // it can land, unless another one takes its wallet nonce
  | { kind: "unknown" };

/**
 * Decides whether what our wallet sent for a request can still move money once the request's number is used. This is
 * the only place that does: nothing may be called over, unpaid or replaced without it.
 *
 * With only real signatures the number decides, so it is over. Sent with the sentinel, it stays valid at every later
 * number. Then only the wallet's own nonce ends it: one transaction gets that nonce, so what matters is which.
 */
async function settleSafeSend(
  step: TransactionStep,
  record: SafeProposalRecord,
  state: ConsolidationState,
  owner: ReturnType<typeof ownerOf>,
): Promise<SafeSend> {
  if (!mayOutliveNumber(step, record, state)) return { kind: "over" };
  const { chainId, safeAddress, executor } = record;
  const request = { address: safeAddress, hashes: versionsOf(record) };
  const { attempt } = step;
  // Something else went out before it, at another nonce.
  if (attempt?.earlier?.length || attempt?.unanswered) return { kind: "unknown" };

  const sent: { hash?: Hex; cancelled?: boolean; nonce?: number }[] = attempt
    ? attempt.sent
    : [{ hash: step.transactionHash as Hex | undefined }];
  // These share one nonce, so one that was mined is proof about all of them.
  const nonce = attempt ? attempt.nonce : step.retryHints?.nonce;
  for (const { hash, cancelled, nonce: own = nonce } of sent) {
    const receipt = hash && (await readReceipt(chainId, hash, request));
    if (cancelled && (!receipt || receipt.status === "missing")) {
      if (own === undefined) return { kind: "unknown" };
      await assertNonceFinal(chainId, executor, own);
      return { kind: "over" };
    }
    if (hash && receipt?.status === "confirmed") return { kind: "settled", hash };
    if (receipt?.status === "other") return { kind: "unknown" };
    if (receipt?.status !== "failed") continue;
    if (receipt.blockNumber !== undefined) await assertBlockFinal(chainId, receipt.blockNumber);
    return { kind: "over" };
  }

  if (nonce === undefined) return { kind: "unknown" };
  const facts = await factsOf(step, state, executor, nonce);
  // A wallet that chose its own nonce before may have done it here too.
  if (!mayHaveNonce(facts) || usesOwnNonces(executor)) return { kind: "unknown" };
  try {
    const used = await useOfNonce(chainId, executor, nonce);
    if (used.kind === "unused") {
      const last = attempt?.sent.at(-1) ?? step.retryHints;
      // 0 when no fee was saved: the send path takes the higher of this and the current fee.
      const maxFeePerGas = last?.maxFeePerGas ?? 0n;
      return {
        kind: "pending",
        retryHints: { nonce, maxFeePerGas, maxPriorityFeePerGas: last?.maxPriorityFeePerGas },
      };
    }
    // That can just have shown that this wallet chooses its own.
    if (!mayHaveNonce(facts) || usesOwnNonces(executor)) return { kind: "unknown" };
    // Sped up in the wallet it has another hash, so a used nonce alone proves nothing.
    const over = async (): Promise<SafeSend> => {
      if (!surelyHasNonce(facts)) return { kind: "unknown" };
      await assertNonceFinal(chainId, executor, nonce);
      return { kind: "over" };
    };
    if (!used.to || !isAddressEqual(used.to, safeAddress)) return used.isWrapped ? { kind: "unknown" } : await over();
    const { status, executed } = await readReceipt(chainId, used.hash, request);
    if (status === "failed") return await over();
    if (status !== "confirmed") return { kind: "unknown" };
    // Any version asked for at this nonce can be the one that went through.
    const { sentBefore } = record;
    const versions = [record.tx, ...(sentBefore?.txs ?? [])];
    if (versions.some((tx) => isExecutionOf(tx, used.input))) {
      const isSame = ({ safe }: OpenSend) => safe !== undefined && hasRequest(request.hashes, safe.safeTxHash);
      const own = { ...owner, chainId, wallet: executor, nonce, askedAt: facts.askedAt };
      if (!surelyHasNonce(facts) && hasNearer(own, used.hash, isSame)) return { kind: "unknown" };
      const proof = { chainId, hash: used.hash, safeTxHash: executed?.[0] ?? record.safeTxHash, executed };
      const asked = { nonce, askedAt: facts.askedAt };
      return claimFor(proof, owner, asked) ? { kind: "settled", hash: used.hash } : await over();
    }
    // It can also be a version whose calls aren't saved.
    return !sentBefore || sentBefore.hasUnknown ? { kind: "unknown" } : await over();
  } catch (error) {
    if (error instanceof NotFinalError) throw error;
    console.warn(`[execution] can't read what wallet ${executor} sent at nonce ${nonce}`, error);
    return { kind: "unknown" };
  }
}

/** What is known of the nonce of the step's last request: from the list, or from a node that has the transaction. */
async function factsOf(
  step: TransactionStep,
  state: ConsolidationState,
  wallet: Address,
  nonce: number,
): Promise<NonceFacts> {
  const listed = allSends()
    .filter((send) => send.runId === state.id && send.stepIds.includes(step.id) && send.nonce === nonce)
    .filter((send) => isAddressEqual(send.wallet, wallet)) // each owner of a Safe has its own nonces
    .at(-1);
  if (listed) return seeNonce(listed);
  const hash = step.attempt?.sent.at(-1)?.hash ?? (step.transactionHash as Hex | undefined);
  const isNonceSeen = hash !== undefined && (await readNonce(step.chainId, hash)) === nonce;
  return { wallet, askedAt: step.attempt?.startedAt ?? 0, ...(isNonceSeen ? { isNonceSeen } : {}) };
}

export async function settleProposal(
  step: TransactionStep,
  execution: SafeStepExecution,
  state: ConsolidationState,
  askAgain?: Hex,
  isLook = false,
): Promise<SubmittedOutcome> {
  const owner = { ...ownerOf(step, state), isLook };
  const { batchId, safeAddress, threshold } = execution;
  const save = (record: SafeProposalRecord) => {
    state.metadata = {
      ...state.metadata,
      safe: { proposals: { ...state.metadata?.safe?.proposals, [batchId]: record } },
    };
  };
  // Records from before proposals were saved ahead of posting them: co-signers may have one we don't know.
  // Also after the page said so, until the person chooses to make a new one.
  const isUnsure = step.status === "executing" || "error" in step;
  const unlessUnknown: SubmittedOutcome =
    isUnsure && !step.sendAgain && threshold > 1 ? { kind: "uncertain" } : { kind: "none" };

  const record = state.metadata?.safe?.proposals?.[batchId];
  // Records with prices come from a version that saves a proposal before posting it: without one, none was posted.
  if (!record) return state.prices ? { kind: "none" } : unlessUnknown;
  const { chainId, safeTxHash } = record;
  const superseded = record.status === "superseded";
  const isAsked = askAgain === safeTxHash;
  // A payment that is sent again starts without what was sent before, so it doesn't come here with that.
  const isAgain = step.sendAgain !== undefined && step.exactAmount === undefined;
  // A new request needs proof that the old one is over, and going on with the old one isn't what was asked.
  const unproven = (cause?: unknown) =>
    new Error(`ExternalAPIError: Can't read yet what used the number of ${safeTxHash}, nothing was sent`, { cause });
  const settled = (hash: Hex): SubmittedOutcome => {
    save({ ...record, status: "executed", executedTxHash: hash });
    return { kind: "settled", hash };
  };

  const request = { address: safeAddress, hashes: versionsOf(record) };
  const hashes = [step.attempt?.sent.map((entry) => entry.hash), record.executedTxHash, step.transactionHash].flat();
  for (const hash of new Set(hashes)) {
    if (hash && (await receiptStatus(chainId, hash as Hex, request)) === "confirmed") return settled(hash as Hex);
  }

  let service: SafeServiceTx | null = null;
  try {
    service = await getSafeTx(chainId, safeTxHash);
  } catch {
    // Service unreachable: the chain decides.
  }
  const executedHash = service?.isExecuted && service.isSuccessful !== false ? service.transactionHash : undefined;
  if (executedHash) {
    const hash = executedHash as Hex;
    // Our node can be behind the service, so without a receipt the service's word counts.
    const { executed } = await readReceipt(chainId, hash, request);
    const counts = countsForAnother({ chainId, hash, safeTxHash, executed }, owner);
    if (counts === "unsure") return { kind: isAgain ? "beside" : "uncertain" };
    if (counts === "no") {
      if (!isLook) claimProof({ chainId, hash, safeTxHash }, owner);
      return settled(hash);
    }
  }

  const sent = await settleSafeSend(step, record, state, owner);
  if (sent.kind === "settled") return settled(sent.hash);
  const submitter = execution.executorAddress ?? execution.ownerAddress;
  // Only the wallet that sent it can replace it.
  const isStuck = sent.kind === "unknown" || (sent.kind === "pending" && !isAddressEqual(record.executor, submitter));
  if (isStuck && !isAgain) return { kind: "uncertain" };
  const wasSent = mayOutliveNumber(step, record, state);
  const open: SubmittedOutcome =
    sent.kind === "pending"
      ? { kind: "open", retryHints: sent.retryHints }
      : { kind: "open", ...(wasSent ? { isSendOver: true as const } : {}) };

  let safeNonce: number;
  let isBeside = isStuck;
  try {
    const info = await readSafeInfo(chainId, safeAddress);
    isBeside ||= sent.kind === "pending" && info.threshold > 1;
    safeNonce = info.nonce;
    // The other owners would get a request that they can execute besides ours.
    if (sent.kind === "pending" && info.threshold > 1 && !isAgain) return { kind: "uncertain" };
  } catch (cause) {
    if (isStuck) return { kind: "uncertain" };
    if (isAsked || record.outcome) throw unproven(cause);
    // The same proposal can't execute twice at one number, so waiting for it is safe, and submitting it again as
    // `open` says. A superseded one would be built again, next to ours if that was executed.
    return superseded ? { kind: "uncertain" } : open;
  }
  // If this node is behind, the send path sees the newer nonce and looks for our execution then.
  if (safeNonce <= record.safeNonce) {
    if (isBeside) return { kind: "beside" };
    // One that the service refused is made again at the same number, so there is nothing to prove.
    if (record.outcome || (isAsked && !superseded)) throw unproven();
    if (!superseded) return open;
    return unlessUnknown.kind === "none" && sent.kind === "pending"
      ? { kind: "none", retryHints: sent.retryHints }
      : unlessUnknown;
  }

  // Also for a superseded record: earlier versions marked one without looking at the events.
  let found: SafeExecution;
  try {
    const { nonce, startedAt } = step.attempt ?? {};
    const asked = nonce === undefined || startedAt === undefined ? undefined : { nonce, askedAt: startedAt };
    found = await findOwnExecution(record, owner, asked);
  } catch (error) {
    console.warn(`[execution] can't read whether Safe transaction ${safeTxHash} was executed`, error);
    // Executed, for this run or for another one: looking again can't tell either.
    return { kind: isAgain && error instanceof SendUncertainError ? "beside" : "uncertain" };
  }
  if (found.kind === "success") return settled(found.hash);
  // Not `outcome`: that says for good that nothing was sent.
  if (isBeside) return { kind: "beside" };
  // Until the block that used the number stays, the old request can still take it.
  if (!(await isNumberUsedAt(chainId, safeAddress, record.safeNonce, await finalBlock(chainId)))) {
    throw new NotFinalError(chainId);
  }
  const isReplaced = found.kind === "none";
  // An earlier version can have posted another one since, without saving it.
  if (isReplaced && superseded && !record.outcome && unlessUnknown.kind === "uncertain") return unlessUnknown;
  const isShared = mayBePosted(record) && Math.max(threshold, record.threshold) > 1;
  if (sent.kind === "pending") {
    // Ours can still land at a later number, so this isn't over. A payment only goes out again when the person says so.
    if (isShared || (step.exactAmount !== undefined && step.attempt)) return { kind: "uncertain" };
    save({ ...record, status: "superseded" });
    return { kind: "none", retryHints: sent.retryHints };
  }
  const isSentAgain = step.exactAmount !== undefined && (state.payment?.earlierTries?.length ?? 0) > 0;
  if (isSentAgain && !wasSent && !record.outcome && isValidAtAnyNumber(record)) {
    // Nothing is known about the first try, so it only goes out besides that when the person just chose so.
    if (!step.sendAgain) return { kind: "uncertain" };
    save({ ...record, status: "superseded" });
    return { kind: "none" };
  }
  save({ ...record, status: "superseded", outcome: isReplaced ? "replaced" : "failed" });
  if (isAsked || (!isShared && (superseded || !isReplaced))) return { kind: "none", isProven: true };
  throw new SafeTxSupersededError(
    safeTxHash,
    isReplaced ? "its Safe nonce was consumed by another transaction" : "it was executed, but its calls failed",
  );
}
