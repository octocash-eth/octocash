import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type HttpTransport,
  isAddressEqual,
  type Log,
  toFunctionSelector,
  type WalletClient,
} from "viem";
import { canReadRecords, getSnapshot, keptSince } from "./consolidation-store";
import { SendUncertainError } from "./errors";
import { assertBlockFinal, assertNonceFinal, finalBlock, NotFinalError } from "./finality";
import {
  type Asked,
  allSends,
  anyCounts,
  askedOf,
  type Counts,
  claimedAs,
  claimProof,
  contentOf,
  isClaimedByOther,
  isDoneWith,
  isInBlockOfStep,
  isPosted,
  isSameAs,
  isSameBlock,
  isUndone,
  type Mined,
  minedAs,
  noteBlock,
  noteOwnNonces,
  type OpenSend,
  openSends,
  type Proof,
  surelyHasNonce,
  updateSends,
  usesOwnNonces,
} from "./open-sends";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import {
  findSafeExecution,
  hasRequest,
  isNumberUsedAt,
  readSafeInfo,
  type SafeExecution,
  safeExecutionsIn,
  versionsOf,
} from "./safe";
import type { ConsolidationState, SafeProposalRecord, TransactionStep } from "./types";

/**
 * What became of one request, as the chain or its wallet shows it. Every conclusion that something can be sent again, or
 * can't go through any more, starts here.
 */

/** The request with the nonce it really has, when a node shows it. Saved, with a note when the wallet chose its own. */
export async function seeNonce(send: OpenSend): Promise<OpenSend> {
  if (send.isNonceSeen || send.isSmart) return send;
  for (const hash of send.hashes) {
    const seen = await readSent(send.chainId, hash);
    if (!seen || (seen.isApproval && send.hashes.length > 1)) continue;
    // With its calls noted, an approval would look like a payment from then on.
    return noteSeen(send, seen.nonce, seen.isApproval ? undefined : seen.content);
  }
  return send;
}

/** A node shows it at `nonce`. `content` is for one of an earlier version, which didn't save what it sent. */
export function noteSeen(send: OpenSend, nonce: number, content = send.content): OpenSend {
  if (send.isNonceSeen && send.nonce === nonce) return send;
  const seen = { nonce, isNonceSeen: true as const, ...(content ? { content: send.content ?? content } : {}) };
  if (send.nonce !== undefined && send.nonce !== nonce) noteOwnNonces(send.wallet);
  updateSends([send.id], (stored) => ({ ...stored, ...seen }));
  return { ...send, ...seen };
}

/** Undefined when the node doesn't have the transaction. */
export const readNonce = async (chainId: number, hash: Hex): Promise<number | undefined> =>
  (await readSent(chainId, hash))?.nonce;

type Sent = { nonce: number; from?: Address; content?: Hex; isApproval?: boolean; isWaiting: boolean };

/** Whether a node shows something that these steps of `runId` sent waiting. Asks nothing when they sent nothing. */
export async function areWaiting(runId: string, stepIds: string[]): Promise<boolean> {
  const own = openSends().filter(
    (send) => send.runId === runId && !isPosted(send) && send.stepIds.some((id) => stepIds.includes(id)),
  );
  for (const { chainId, hashes } of own) {
    for (const hash of hashes) if ((await readSent(chainId, hash))?.isWaiting) return true;
  }
  return false;
}

async function readSent(chainId: number, hash: Hex): Promise<Sent | undefined> {
  try {
    const client = getPublicClient(chainId);
    const { nonce, from, to, value, input, blockNumber } = await retryOnRateLimit(() =>
      client.getTransaction({ hash }),
    );
    if (typeof nonce !== "number") return undefined;
    const isWaiting = blockNumber === null;
    if (input === undefined) return { nonce, from, isWaiting };
    return {
      nonce,
      from,
      isWaiting,
      content: contentOf({ to, value, data: input }),
      isApproval: input.startsWith(APPROVE),
    };
  } catch {
    return undefined;
  }
}

const APPROVE = toFunctionSelector("approve(address,uint256)");

/** Earlier versions didn't save which of a step's transactions only approved. Those move nothing. */
async function isApproval({ chainId, hashes }: OpenSend): Promise<boolean> {
  const seen = await Promise.all(hashes.map((hash) => readSent(chainId, hash)));
  return seen.length > 0 && seen.every((one) => one?.isApproval === true);
}

/** `since`: when it can first have sent something. With `isLook` nobody hears the answer, so nothing is noted. */
export type Owner = Pick<OpenSend, "runId" | "stepIds"> & { since: number; isLook?: boolean };

/** A damaged record in History has no steps, or some that can't be read. */
const stepsOf = (state: ConsolidationState): TransactionStep[] =>
  Array.isArray(state?.plan) ? state.plan.filter(Boolean) : [];

/**
 * Whether what looks like ours is another send's. Two equal payments are a normal thing, and what went through once
 * counts for one of them. Neither answer is a safe guess: "yes" can pay again, and "no" can hide a payment that never
 * arrived. So `unsure` has to stop the caller.
 */
export function countsForAnother(proof: Proof, owner: Owner): Counts {
  const inRuns = Object.values(getSnapshot()).flatMap((state) => {
    const steps = stepsOf(state);
    // The steps of one run that don't go out together can only share a transaction of a Safe.
    const others = state?.id === owner.runId ? steps.filter(({ id }) => !owner.stepIds.includes(id)) : steps;
    if (state?.id === owner.runId && !proof.safeTxHash) return [];
    return others.map((step) => {
      const result = state.results?.[step.id];
      const batchId = step.execution?.batchId;
      const record = batchId === undefined ? undefined : state.metadata?.safe?.proposals?.[batchId];
      return isSameAs(proof, {
        chainIds: [step.chainId, result?.chainId ?? step.chainId],
        hashes: [
          result?.transactionHash,
          step.transactionHash,
          ...[...(step.attempt?.sent ?? []), ...(step.attempt?.earlier ?? [])].map((entry) => entry.hash),
        ],
        ...(record ? { requests: versionsOf(record) } : {}),
        isDone: step.status === "success" && !isUndone(step.chainId, result?.transactionHash ?? step.transactionHash),
      });
    });
  });
  return anyCounts([isClaimedByOther(proof, owner, owner.since), ...inRuns]);
}

/**
 * False when it is another's. Otherwise it counts for `owner` from now on. Throws when that can't be told. `asked`: what
 * `owner` sent for it, so that it can be this one.
 */
export function claimFor(proof: Proof, owner: Owner, asked?: Asked): boolean {
  // Known to be another request of ours: then it isn't what this one sent.
  const known = askedFor(proof.chainId, proof.hash);
  const isAsked = asked !== undefined && (known === undefined || known.askedAt === asked.askedAt);
  const counts = countsForAnother(isAsked ? { ...proof, isAsked } : proof, owner);
  if (counts === "unsure") throw new SendUncertainError(`Can't tell for which request ${proof.hash} counts`);
  if (counts === "yes") return false;
  if (!owner.isLook) claimProof(proof, owner, asked);
  return true;
}

/**
 * Whether only `owner` can have sent what is at `nonce` of this wallet there, as far as the runs tell: no other run names
 * `hash`, asked for that nonce, or has a request without an answer, which its wallet can have put anywhere. That takes
 * every run that was there since `since`: none may have gone from History.
 */
export function isAskedOnlyBy(
  owner: Owner,
  chainId: number,
  wallet: Address,
  nonce: number,
  hash: Hex,
  since: number,
): boolean {
  const kept = keptSince();
  if (kept === undefined || kept > since || !canReadRecords()) return false;
  return !Object.values(getSnapshot()).some((state) =>
    stepsOf(state).some((step) => {
      if (state.id === owner.runId && owner.stepIds.includes(step.id)) return false;
      if (step.chainId !== chainId) return false;
      const { attempt, retryHints, transactionHash, earlierTries = [] } = step;
      const sent = [...(attempt?.sent ?? []), ...(attempt?.earlier ?? [])];
      const hashes = [transactionHash, state.results?.[step.id]?.transactionHash, ...sent.map((one) => one.hash)];
      if (hashes.some((one) => one !== undefined && one.toLowerCase() === hash.toLowerCase())) return true;
      const tries = [...earlierTries, ...(state.payment?.earlierTries ?? [])];
      const nonces = [
        attempt?.nonce,
        retryHints?.nonce,
        ...sent.map((one) => one.nonce),
        ...tries.map((one) => one.nonce),
      ];
      const from = step.inputTokens[0]?.walletAddress;
      const isThisWallet = from === undefined || isAddressEqual(from, wallet) || step.execution !== undefined;
      const isUnanswered = attempt !== undefined && (attempt.sent.length === 0 || attempt.open === true);
      return isThisWallet && (nonces.includes(nonce) || isUnanswered || attempt?.mayMiss === true);
    }),
  );
}

/** The steps that go out together with `step`, as the owner of what they send. */
export const ownerOf = (step: TransactionStep, state: ConsolidationState) => {
  const batchId = step.execution?.batchId;
  const members = state.plan.filter(
    (one) => one.id === step.id || (batchId !== undefined && one.execution?.batchId === batchId),
  );
  return { runId: state.id, stepIds: members.map(({ id }) => id), since: state.createdAt };
};

/** As `findSafeExecution`, for one send: an equal one of another run can be the very same request. */
export async function findOwnExecution(
  record: Parameters<typeof findSafeExecution>[0],
  owner: Owner,
  asked?: Asked,
): Promise<SafeExecution> {
  const found = await findSafeExecution(record);
  if (found.kind !== "success") return found;
  const { hash, safeTxHash = record.safeTxHash, executed } = found;
  return claimFor({ chainId: record.chainId, hash, safeTxHash, executed }, owner, asked) ? found : { kind: "none" };
}

/** For the hooks of a step that a Safe executes. */
export const safeExecutionHooks = (step: TransactionStep, state: ConsolidationState) => ({
  findExecution: (record: SafeProposalRecord) =>
    findOwnExecution(record, ownerOf(step, state)).catch((error): SafeExecution => {
      // Whose it is can't be told, and the person chose to send it again whatever became of this one.
      const isSetAside =
        record.status === "superseded" && step.sendAgain !== undefined && step.exactAmount === undefined;
      if (isSetAside && error instanceof SendUncertainError) return { kind: "none" };
      throw error;
    }),
  claim: (proof: Proof) => claimFor(proof, ownerOf(step, state)),
});

/** What a transaction of the wallet at `nonce` was, once one is mined: `unused` before that. */
type NonceUse =
  | { kind: "unused" }
  | {
      kind: "used";
      hash: Hex;
      to: Address | null;
      input: Hex;
      value?: bigint;
      isWrapped: boolean;
      /** One that this app sent, and when it asked for this nonce. */
      asked?: Asked;
    };

/** What this app asked for when it sent `hash`. Undefined when it didn't, or doesn't know any more. */
function askedFor(chainId: number, hash: Hex): Asked | undefined {
  const listed = allSends().find((send) => send.chainId === chainId && send.hashes.includes(hash));
  if (listed && listed.nonce !== undefined) return askedOf(listed);
  // One that seemed to be over isn't in the list any more, but its run can have it.
  for (const state of Object.values(getSnapshot())) {
    for (const { attempt, chainId: chain } of stepsOf(state)) {
      const sent = [...(attempt?.sent ?? []), ...(attempt?.earlier ?? [])].find((entry) => entry.hash === hash);
      const nonce = sent?.nonce ?? attempt?.nonce;
      if (chain === chainId && sent && attempt && nonce !== undefined) return { nonce, askedAt: attempt.startedAt };
    }
  }
  return claimedAs(chainId, hash);
}

/** Throws when the node can't tell. */
export async function useOfNonce(chainId: number, wallet: Address, nonce: number): Promise<NonceUse> {
  const latest = await retryOnRateLimit(() =>
    getPublicClient(chainId).getTransactionCount({ address: wallet, blockTag: "latest" }),
  );
  if (latest <= nonce) return { kind: "unused" };
  const { hash, to, input, value } = await findByWalletNonce(chainId, wallet, nonce);
  const asked = askedFor(chainId, hash);
  // One of ours that we asked another nonce for: this wallet chooses its own.
  if (asked && asked.nonce !== nonce) noteOwnNonces(wallet);
  // A call to the wallet itself can hold ours.
  return {
    kind: "used",
    hash,
    to,
    input,
    value,
    isWrapped: to !== null && isAddressEqual(to, wallet) && input !== "0x",
    asked,
  };
}

export type NonceFacts = Pick<OpenSend, "wallet" | "askedAt" | "isNonceSeen" | "isNonceRefused" | "isNonceUnsure">;

/** A wallet that was caught choosing its own nonces may have done it here. For the rest that is a matter of proof. */
export const mayHaveNonce = (send: NonceFacts): boolean =>
  surelyHasNonce(send) || !(send.isNonceUnsure || usesOwnNonces(send.wallet));

/**
 * What became of a request, whoever made it and in whichever run:
 * - `over`: it did nothing and never can
 * - `pending`: it can still go through, unless another transaction takes its nonce
 * - `unknown`: it can still go through, and we can't prevent that
 * Throws `NotFinalError` while the proof that it is over can be undone.
 */
export type SendFate =
  | { kind: "over"; hash?: Hex } // `hash`: the one at its nonce that failed, if that wasn't known to be this one
  | { kind: "landed"; hash: Hex; blockNumber?: bigint; blockHash?: Hex }
  | { kind: "pending" | "unknown"; send: OpenSend };

/**
 * Whether what was mined at the nonce we asked for is an equal one of ours, that is known to have it or was asked for it
 * first. Then `send` itself can still wait at the nonce that its wallet chose.
 */
export function hasNearer(
  send: Pick<OpenSend, "chainId" | "wallet" | "runId" | "stepIds" | "nonce" | "askedAt"> & { id?: string },
  hash: Hex,
  isEqual: (other: OpenSend) => boolean,
): boolean {
  const asked = claimedAs(send.chainId, hash);
  if (asked && asked.askedAt !== send.askedAt) return true;
  // For the same step it makes no difference which of its own it was.
  const isOfStep = ({ runId, stepIds }: OpenSend) =>
    runId === send.runId && stepIds.some((id) => send.stepIds.includes(id));
  return allSends().some(
    (other) =>
      (send.id === undefined ? !isOfStep(other) : other.id !== send.id) &&
      other.chainId === send.chainId &&
      other.nonce === send.nonce &&
      isEqual(other) &&
      (other.isNonceSeen ||
        other.isNonceRefused ||
        (other.askedAt < send.askedAt && isAddressEqual(other.wallet, send.wallet) && !isOfStep(other))),
  );
}

/** All that is needed of a smart wallet here, so nothing can be sent with it. */
export type SendWallet = Pick<WalletClient<HttpTransport, Chain, Account>, "getCallsStatus">;

/** `isLook`: only to show it, so what it finds doesn't count for `found` from then on. */
export async function settleSend(found: OpenSend, walletClient?: SendWallet, isLook = false): Promise<SendFate> {
  const ownerOfSend = ({ runId, stepIds, askedAt }: OpenSend): Owner => ({ runId, stepIds, since: askedAt, isLook });
  const { chainId, wallet, safe } = found;
  try {
    if (found.isSmart) return await settleSmartSend(found, walletClient);
    const request = safe && { address: safe.address, hashes: [safe.safeTxHash] };
    if (found.unlessSentAs) {
      const by = (await readSent(chainId, found.unlessSentAs))?.from;
      if (by && isAddressEqual(by, wallet)) return { kind: "over" };
    }
    if (!found.content && (await isApproval(found))) return { kind: "over" };
    // First, because one that landed is forgotten, and what it shows about its wallet matters for the others.
    const send = await seeNonce(found);
    for (const hash of found.hashes) {
      const { status, blockNumber, blockHash } = await readReceipt(chainId, hash, request);
      if (status === "confirmed" && !found.content && (await isApproval({ ...found, hashes: [hash] }))) continue;
      if (status === "confirmed") return { kind: "landed", hash, blockNumber, blockHash };
      if (status === "other") return { kind: "unknown", send: found };
      if (status !== "failed") continue;
      if (blockNumber !== undefined) await assertBlockFinal(chainId, blockNumber);
      return { kind: "over" };
    }
    if (safe && !safe.isAnyNumber && (await readSafeInfo(chainId, safe.address)).nonce > safe.number) {
      // Its signatures are for a number that is used, so only an execution of the same request counts.
      const { safeTxHash, number: safeNonce, address: safeAddress } = safe;
      const asked = isPosted(send) ? undefined : askedOf(send); // our own wallet can have executed it
      const executed = await findOwnExecution(
        { chainId, safeAddress, safeNonce, safeTxHash },
        ownerOfSend(send),
        asked,
      );
      if (executed.kind === "success") {
        const { blockNumber, blockHash } = await readReceipt(chainId, executed.hash, request);
        return { kind: "landed", hash: executed.hash, blockNumber, blockHash };
      }
      if (!(await isNumberUsedAt(chainId, safeAddress, safeNonce, await finalBlock(chainId)))) {
        throw new NotFinalError(chainId);
      }
      return { kind: "over" };
    }
    // Such a wallet may have given it any nonce, so the one we asked for says nothing.
    if (send.nonce === undefined) return { kind: "unknown", send };
    const use = await useOfNonce(chainId, wallet, send.nonce);
    if (use.kind === "unused") return { kind: mayHaveNonce(send) ? "pending" : "unknown", send };
    if (use.isWrapped) return { kind: "unknown", send };
    let failed: Hex | undefined;
    const isEqual = send.content && send.content === contentOf({ to: use.to, value: use.value, data: use.input });
    // An earlier version didn't save what it sent, so that can be equal too.
    const isSame = ({ content, isSmart }: OpenSend) => !isSmart && (content === undefined || content === send.content);
    if (isEqual && !surelyHasNonce(send) && hasNearer(send, use.hash, isSame)) {
      return { kind: "unknown", send };
    }
    if (isEqual) {
      const { status, blockNumber, blockHash, executed } = await readReceipt(chainId, use.hash, request);
      const executedHash = executed?.[0] ?? safe?.safeTxHash;
      const proof = { chainId, hash: use.hash, ...(safe ? { safeTxHash: executedHash, executed } : {}) };
      if (status === "confirmed" && claimFor(proof, ownerOfSend(send), askedOf(send))) {
        return { kind: "landed", hash: use.hash, blockNumber, blockHash };
      }
      if (status !== "failed" && status !== "confirmed") return { kind: "unknown", send };
      if (status === "failed") failed = use.hash;
      // Nobody else of ours sent the same, so this is the one, and it failed.
      const isOnlyOne = !use.asked && !allSends().some(({ id, content }) => id !== send.id && content === send.content);
      if (status === "failed" && isOnlyOne && mayHaveNonce(send)) {
        await assertNonceFinal(chainId, wallet, send.nonce);
        return { kind: "over", hash: use.hash };
      }
    }
    // An earlier version didn't save what it sent. Then this can be the same, sped up in the wallet.
    const isNothing = (use.input === "0x" && !use.value) || use.input.startsWith(APPROVE);
    if (!send.content && !use.asked && !isNothing) {
      const { status, blockNumber, blockHash, executed } = await readReceipt(chainId, use.hash, request);
      const isOurs = safe !== undefined && executed?.some((one) => hasRequest([safe.safeTxHash], one));
      const proof = { chainId, hash: use.hash, safeTxHash: safe?.safeTxHash, executed };
      if (isOurs && status === "confirmed" && claimFor(proof, ownerOfSend(send), askedOf(send))) {
        return { kind: "landed", hash: use.hash, blockNumber, blockHash };
      }
      if (status !== "failed") return { kind: "unknown", send };
    }
    // What is there can be an equal one of another run, or something else, while ours waits at another nonce.
    if (!surelyHasNonce(send)) return { kind: "unknown", send };
    await assertNonceFinal(chainId, wallet, send.nonce);
    return { kind: "over", hash: failed };
  } catch (error) {
    if (error instanceof NotFinalError) throw error;
    console.warn(`[execution] can't read what became of a send of ${wallet}`, error);
    return { kind: "unknown", send: found };
  }
}

/** Only the wallet itself knows what became of its calls. */
async function settleSmartSend(send: OpenSend, walletClient?: SendWallet): Promise<SendFate> {
  if (!send.bundleId || !walletClient) return { kind: "unknown", send };
  const { status, receipts = [] } = await walletClient.getCallsStatus({ id: send.bundleId });
  const last = receipts.at(-1);
  const isFailed = status === "failure" || receipts.some((receipt) => receipt.status !== "success");
  if (isFailed) {
    if (last?.blockNumber !== undefined) await assertBlockFinal(send.chainId, last.blockNumber);
    return { kind: "over" };
  }
  return status === "success" && last
    ? { kind: "landed", hash: last.transactionHash, blockNumber: last.blockNumber, blockHash: last.blockHash }
    : { kind: "unknown", send };
}

/** The clock of this computer can be behind or ahead of the network's. */
export const CLOCK_MARGIN_MS = 60_000;

/** When a block was made, in milliseconds. Undefined when the node can't tell. */
export async function blockTime(chainId: number, blockHash: Hex): Promise<number | undefined> {
  try {
    const { timestamp } = await retryOnRateLimit(() => getPublicClient(chainId).getBlock({ blockHash }));
    return Number(timestamp) * 1000;
  } catch {
    return undefined;
  }
}

/**
 * Whether the transaction that finished a step is still in its block: `final` when that can't be undone any more. With
 * `unreadable` nobody can tell, so it has to be looked up like everything else that is open. Throws
 * `NotFinalError` while the node hasn't seen that block yet. `readFinal` gives the last final block.
 */
export async function lookAtFinished(
  send: OpenSend,
  readFinal: () => Promise<bigint>,
): Promise<{
  state: "final" | "there" | "gone" | "unreadable";
  by?: Mined;
}> {
  const { chainId, doneBy } = send;
  if (!doneBy) return { state: "unreadable" };
  const { safe } = send;
  // A step can have asked for several requests, and one of them finished it.
  const hashes = [send, ...allSends().filter((one) => isDoneWith(send, one))].flatMap(
    (one) => one.safe?.safeTxHash ?? [],
  );
  const request = safe ? { address: safe.address, hashes } : undefined;
  const { status, blockNumber, blockHash } = await readReceipt(chainId, doneBy.hash, request);
  if (status === "unreadable") return { state: "unreadable" };
  // Its block was never known. One from clearly after its step was done isn't the one that did it.
  if (status === "confirmed" && !doneBy.blockHash && !doneBy.isMissing && doneBy.at !== undefined && blockHash) {
    const time = await blockTime(chainId, blockHash);
    if (time === undefined) return { state: "unreadable" };
    if (time > doneBy.at + CLOCK_MARGIN_MS) return { state: "gone" };
  }
  if (status === "confirmed" && isInBlockOfStep(send, blockHash)) {
    const by = minedAs(doneBy.hash, { blockNumber, blockHash });
    const isFinal =
      blockNumber !== undefined &&
      (await readFinal().then(
        (final) => final >= blockNumber,
        () => false,
      ));
    return { state: isFinal ? "final" : "there", by };
  }
  if (status !== "missing" || doneBy.block === undefined) return { state: "gone" };
  try {
    const blockNumber = BigInt(doneBy.block);
    // A node can have the block and not its receipts yet.
    const { hash } = await retryOnRateLimit(() => getPublicClient(chainId).getBlock({ blockNumber }));
    return isSameBlock(doneBy.blockHash, hash ?? undefined) ? { state: "there", by: doneBy } : { state: "gone" };
  } catch (error) {
    if ((error as { name?: string } | null)?.name === "BlockNotFoundError") throw new NotFinalError(chainId);
    return { state: "unreadable" };
  }
}

/** `other`: it went through, but nothing shows that it executed our request. */
export type ReceiptStatus = "confirmed" | "failed" | "missing" | "unreadable" | "other";

/** The request of a Safe that a transaction should have executed, with its earlier versions. */
type RequestOf = { address: Address; hashes: Hex[] };

export async function receiptStatus(chainId: number, hash: Hex, request?: RequestOf): Promise<ReceiptStatus> {
  return (await readReceipt(chainId, hash, request)).status;
}

export async function readReceipt(
  chainId: number,
  hash: Hex,
  request?: RequestOf,
): Promise<{ status: ReceiptStatus; blockNumber?: bigint; blockHash?: Hex; executed?: Hex[] }> {
  try {
    const receipt = await retryOnRateLimit(() => getPublicClient(chainId).getTransactionReceipt({ hash }));
    const { blockNumber, blockHash } = receipt;
    if (receipt.status !== "success") return { status: "failed", blockNumber };
    noteBlock(hash, receipt);
    if (!request) return { status: "confirmed", blockNumber, blockHash };
    const executions = safeExecutionsIn((receipt.logs ?? []) as Log[], request.address);
    const executed = executions.map(({ safeTxHash }) => safeTxHash);
    // Sent straight to the Safe it executes one request: ours, maybe at another number of the Safe than it was made
    // for. Some nodes leave out the logs.
    const isDirect = !receipt.to || isAddressEqual(receipt.to, request.address);
    const own =
      executions.find(({ safeTxHash }) => hasRequest(request.hashes, safeTxHash)) ??
      (isDirect && executions.length === 1 ? executions[0] : undefined);
    if (!own && !(isDirect && executions.length === 0)) return { status: "other", blockNumber, executed };
    // A Safe can use up its nonce while the calls inside fail.
    return { status: own && !own.success ? "failed" : "confirmed", blockNumber, blockHash, executed };
  } catch (error) {
    const { name } = (error ?? {}) as { name?: string };
    return { status: name === "TransactionReceiptNotFoundError" ? "missing" : "unreadable" };
  }
}

/** First step back when looking for the block that used a wallet's nonce; each next step is four times larger. */
const WALLET_NONCE_SEARCH_START = 1_000n;

/** The transaction that used `nonce` of `wallet`. Throws when the node can't tell, as without state that old. */
async function findByWalletNonce(
  chainId: number,
  wallet: Address,
  nonce: number,
): Promise<{ hash: Hex; to: Address | null; input: Hex; value?: bigint }> {
  const client = getPublicClient(chainId);
  const usedAt = async (blockNumber: bigint) =>
    (await retryOnRateLimit(() => client.getTransactionCount({ address: wallet, blockNumber }))) > nonce;

  let used = await client.getBlockNumber({ cacheTime: 0 });
  if (!(await usedAt(used))) throw new Error(`The node is behind: nonce ${nonce} isn't used yet`);
  let unused = -1n;
  for (let back = WALLET_NONCE_SEARCH_START; used - back > 0n; back *= 4n) {
    const block = used - back;
    if (!(await usedAt(block))) {
      unused = block;
      break;
    }
    used = block;
  }
  while (used - unused > 1n) {
    const middle = (used + unused) / 2n;
    if (await usedAt(middle)) used = middle;
    else unused = middle;
  }
  const { transactions } = await retryOnRateLimit(() =>
    client.getBlock({ blockNumber: used, includeTransactions: true }),
  );
  const found = transactions.find((tx) => tx.nonce === nonce && isAddressEqual(tx.from, wallet));
  if (!found) throw new Error(`Block ${used} has no transaction of the wallet with nonce ${nonce}`);
  return found;
}
