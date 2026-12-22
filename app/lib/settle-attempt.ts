import { type Address, encodeFunctionData, erc20Abi, type Hex, isAddressEqual, zeroAddress } from "viem";
import { isSmartAccount, toAccountsMap } from "./accounts";
import { SendUncertainError } from "./errors";
import { assertBlockFinal, assertNonceFinal } from "./finality";
import { allSends, claimProof, contentOf, usesOwnNonces } from "./open-sends";
import { callKey } from "./paid-calls";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import type { RetryHints } from "./send-calls";
import { claimFor, isAskedOnlyBy, ownerOf, type ReceiptStatus, readReceipt, settleSend, useOfNonce } from "./send-fate";
import {
  bundleKey,
  depositOrder,
  maySendPartly,
  movesMoneyBeforeLastCall,
  paysOnceAfterApproval,
  type SentEntry,
  sendsOnePerItem,
  surelyNothingPaid,
} from "./step-sends";
import type { ConsolidationState, SendAttempt, TransactionStep } from "./types";

/**
 * What became of a step that a normal wallet sent. Everything here leans one way: a step runs again only when the chain
 * shows that can't move the money twice, and otherwise the run pauses and asks.
 */

/** What to do with a step of a normal wallet that has a saved attempt. */
export type AttemptOutcome =
  | { kind: "done"; hash: Hex }
  | { kind: "rerun" }
  | { kind: "replace"; retryHints: RetryHints }
  // `unreadable`: the RPC failed, so looking again may still tell.
  | { kind: "uncertain"; unreadable?: true };

/**
 * What the saved requests of one step came to, for a step that pays with one call. Undefined when they don't tell:
 * an earlier version sent something, or one of them can still go through.
 */
async function settleListed(
  step: TransactionStep,
  runId: string,
): Promise<{ kind: "done"; hash: Hex } | { kind: "rerun" } | undefined> {
  if (!step.attempt?.isListed || (movesMoneyBeforeLastCall(step) && !paysOnceAfterApproval(step))) return undefined;
  const own = allSends().filter((send) => send.runId === runId && send.stepIds.includes(step.id));
  if (own.length === 0) return undefined;
  let isOver = true;
  for (const send of own) {
    const fate = await settleSend(send);
    if (fate.kind === "landed") return { kind: "done", hash: fate.hash };
    if (fate.kind !== "over") isOver = false;
  }
  return isOver ? { kind: "rerun" } : undefined;
}

/** A cancelled one has no receipt, unless the network undid the cancellation and ours went through instead. */
async function readCancelled(chainId: number, { hash, cancelled }: SentEntry): ReturnType<typeof readReceipt> {
  const read = await readReceipt(chainId, hash);
  return cancelled && read.status === "missing" ? { status: "failed" } : read;
}

async function readEntries<T extends SentEntry>(chainId: number, entries: T[]) {
  return Promise.all(
    entries.map(async (entry) => ({
      ...entry,
      ...(await readCancelled(chainId, entry)),
    })),
  );
}

/** Throws `NotFinalError` while one of these that failed can still come back, so nothing may go out in its place. */
async function assertFailuresFinal(
  chainId: number,
  entries: (SentEntry & { status: ReceiptStatus; blockNumber?: bigint })[],
): Promise<void> {
  const blocks = entries.flatMap(({ status, blockNumber }) =>
    status === "failed" && blockNumber !== undefined ? [blockNumber] : [],
  );
  for (const block of new Set(blocks)) await assertBlockFinal(chainId, block);
}

/**
 * Every hash saved for a step of a normal wallet, with what became of it.
 *
 * A hash without a receipt isn't proof that nothing was paid: sped up in the
 * wallet, the same payment has another hash. So this throws unless the nonce
 * settles it: a saved hash used it, or the next request replaces it. `hints` is
 * what that request goes out with. Reading the nonce here again could give
 * another answer, from a node that is behind.
 */
async function readSent(step: TransactionStep, hints: RetryHints | undefined) {
  const { read, paying, unknown } = await lookUpSent(step, hints);
  if (unknown.length > 0) throw new SendUncertainError(`Can't tell what step ${step.id} already sent`);
  const { chainId } = step;
  const wallet = step.inputTokens[0]?.walletAddress;
  await assertFailuresFinal(chainId, paying);
  // A cancelled one, or one that lost its nonce, can come back too, until what used that nonce counts for good.
  const isGone = ({ status, blockNumber, nonce }: (typeof read)[number]) =>
    status === "missing" ? nonce !== hints?.nonce : status === "failed" && blockNumber === undefined;
  for (const nonce of new Set(paying.filter(isGone).map((entry) => entry.nonce))) {
    if (nonce === undefined || !wallet) throw new SendUncertainError(`Can't tell which nonce ${step.id} lost`);
    await assertNonceFinal(chainId, wallet, nonce);
  }
  return read;
}

/** The saved hashes of a step with what became of them. `unknown`: can have paid, or still will, as far as we can tell. */
async function lookUpSent(step: TransactionStep, hints: RetryHints | undefined) {
  const { attempt, chainId } = step;
  const wallet = step.inputTokens[0]?.walletAddress;
  // Such a wallet can have given it another one than we asked for. `entry.nonce` is what the network showed.
  const asked = wallet && usesOwnNonces(wallet) ? undefined : attempt?.nonce;
  const read = await readEntries(chainId, [
    ...(attempt?.earlier ?? []),
    ...(attempt?.sent ?? []).map((entry) => ({ ...entry, nonce: entry.nonce ?? asked })),
  ]);
  // Approving or claiming twice moves nothing twice.
  const claims = step.type === "claim" || step.type === "gnosis-claim";
  const pays = (entry: SentEntry) => !claims && (entry.isFinalCall || maySendPartly(step));
  const paying = read.filter(pays);
  const usedNonces = new Set(
    read.filter(({ status }) => status === "confirmed" || status === "failed").map(({ nonce }) => nonce),
  );
  const unknown = paying.filter(({ status, nonce }) => {
    if (status !== "missing") return status === "unreadable";
    return nonce === undefined || (!usedNonces.has(nonce) && nonce !== hints?.nonce);
  });
  return { read, paying, unknown };
}

/**
 * The attempt without the hashes that nobody can tell about, for when the person chose to send the step again whatever
 * became of those. What was done stays in it, so that no part of the step goes out twice. Undefined when there are none,
 * or when a node didn't answer: then looking again can still tell. `retryHints`: one is at a nonce that is still free, so
 * the new one takes its place.
 */
export async function withoutUnknown(
  step: TransactionStep,
  hints: RetryHints | undefined,
): Promise<
  { attempt?: SendAttempt; sent: { hash: Hex; nonce?: number; item?: number }[]; retryHints?: RetryHints } | undefined
> {
  const { attempt } = step;
  if (!attempt) return undefined;
  const { read, unknown } = await lookUpSent(step, hints);
  if (unknown.length === 0 || read.some(({ status }) => status === "unreadable")) return undefined;
  const retryHints = read.some(({ status, nonce }) => status === "missing" && nonce === hints?.nonce)
    ? hints
    : undefined;
  const isOpen = ({ status }: (typeof read)[number]) => status === "missing";
  const sent = movesMoneyBeforeLastCall(step) ? unknown : read.filter(isOpen);
  const earlier = read
    .filter((entry) => !sent.includes(entry))
    .map(({ status: _, blockNumber: __, blockHash: ___, ...entry }) => entry);
  if (!movesMoneyBeforeLastCall(step)) return { sent, retryHints };
  // Also when nothing is done yet: with the list of its calls it can be told later which of them are left.
  const { startedAt, item, callKeys, reverted, isListed } = attempt;
  const kept = { startedAt, item, callKeys, reverted, isListed };
  return { attempt: { ...kept, sent: [], earlier }, sent, retryHints };
}

/**
 * The confirmed hash of a step that is one payment, for when it turned up since
 * `resolveAttempt` looked. Throws when something the step sent may have paid
 * without us knowing, and won't be replaced by a request with `hints`.
 */
export async function confirmedPayment(step: TransactionStep, hints: RetryHints | undefined): Promise<Hex | undefined> {
  const sent = await readSent(step, hints);
  if (sendsOnePerItem(step)) return undefined;
  return sent.find((entry) => entry.isFinalCall && entry.status === "confirmed")?.hash;
}

/**
 * The confirmed deposits of a gas top-up, by their index in {@link depositOrder}.
 * These are never sent again. A smart wallet's are read from its bundles.
 */
export async function paidDeposits(
  step: TransactionStep,
  state: ConsolidationState,
  hints: RetryHints | undefined,
): Promise<Map<number, Hex | undefined>> {
  const paid = new Map<number, Hex | undefined>();
  if (isSmartAccount(toAccountsMap(state.accounts), step.inputTokens[0].walletAddress)) {
    for (const item of depositOrder(step).keys()) {
      const bundle = state.metadata?.smart?.bundles?.[bundleKey(step, item)];
      if (bundle?.status === "confirmed") paid.set(item, bundle.transactionHash);
      if (bundle?.status === "sent") throw new SendUncertainError(`Deposit ${item} of step ${step.id} has no outcome`);
    }
    return paid;
  }
  for (const { status, item, hash } of await readSent(step, hints)) {
    if (status !== "confirmed") continue;
    if (item === undefined) throw new SendUncertainError(`Can't tell which deposit of step ${step.id} is confirmed`);
    paid.set(item, hash);
  }
  return paid;
}

/**
 * The confirmed calls of a normal wallet's step that can pay before its last
 * call, with their keys for `indexAfterPaid`.
 */
export async function confirmedCalls(
  step: TransactionStep,
  hints: RetryHints | undefined,
): Promise<{ key: string; hash: Hex }[]> {
  // Deposits have their own list, and a claim leaves out what was already claimed when it is built.
  if (sendsOnePerItem(step) || !movesMoneyBeforeLastCall(step)) return [];
  const sent = await readSent(step, hints);
  const confirmed = sent.filter((entry) => entry.status === "confirmed");
  return Promise.all(
    confirmed.map(async ({ hash }) => {
      const { to, input } = await retryOnRateLimit(() => getPublicClient(step.chainId).getTransaction({ hash }));
      return { key: callKey({ to, data: input }), hash };
    }),
  );
}

/** Nonce and fees for replacing the attempt, or undefined when its nonce is used or unknown. Throws when the RPC fails. */
export async function unusedNonceHints(step: TransactionStep, sender: Address): Promise<RetryHints | undefined> {
  const nonce = step.attempt?.nonce;
  if (nonce === undefined) return undefined;
  const latest = await retryOnRateLimit(() =>
    getPublicClient(step.chainId).getTransactionCount({ address: sender, blockTag: "latest" }),
  );
  if (latest > nonce) return undefined;
  const last = step.attempt?.sent.at(-1);
  // 0 when no fee was saved: the send path takes the higher of this and the current fee.
  return { nonce, maxFeePerGas: last?.maxFeePerGas ?? 0n, maxPriorityFeePerGas: last?.maxPriorityFeePerGas };
}

/**
 * Looks up the saved attempt of a step sent by a normal wallet. `sender` is the
 * wallet that really sends, which for a Safe or a claim isn't the holder.
 * `hints` is what `unusedNonceHints` gave, or null when it failed. With `runId` it also looks what used the nonce.
 */
export async function resolveAttempt(
  step: TransactionStep,
  sender: Address,
  hints: Promise<RetryHints | undefined | null> = unusedNonceHints(step, sender).catch(() => null),
  runId?: string,
): Promise<AttemptOutcome> {
  const outcome = await resolveSaved(step, hints);
  const { attempt } = step;
  // Its wallet can give the new one another nonce, and then both go through.
  if (outcome.kind === "replace" && usesOwnNonces(sender)) return { kind: "uncertain" };
  if (outcome.kind === "rerun" && attempt) {
    // A cancelled one has no receipt of its own, but the cancellation used its nonce.
    for (const { cancelled, nonce = attempt.nonce } of attempt.sent) {
      if (!cancelled) continue;
      if (nonce === undefined) return { kind: "uncertain" };
      await assertNonceFinal(step.chainId, sender, nonce);
    }
  }
  if (outcome.kind !== "uncertain" || runId === undefined) return outcome;
  return (await settleListed(step, runId)) ?? outcome;
}

async function resolveSaved(
  step: TransactionStep,
  hints: Promise<RetryHints | undefined | null>,
): Promise<AttemptOutcome> {
  const { attempt } = step;
  if (!attempt || attempt.sent.length === 0) return { kind: "uncertain" };

  const sent = await readEntries(step.chainId, attempt.sent);
  if (sendsOnePerItem(step) && sent.some((entry) => entry.status === "confirmed")) return { kind: "uncertain" };

  const done = sent.find((entry) => entry.isFinalCall && entry.status === "confirmed");
  if (done) return { kind: "done", hash: done.hash };
  if (sent.some((entry) => entry.status === "unreadable")) return { kind: "uncertain", unreadable: true };

  // Sending again would repeat a confirmed payment, or race with a request the wallet may still send.
  if (attempt.open || attempt.earlier?.length) return { kind: "uncertain" };

  await assertFailuresFinal(
    step.chainId,
    sent.filter((entry) => entry.isFinalCall),
  );
  if (sent.some((entry) => entry.isFinalCall && entry.status === "failed")) return { kind: "rerun" };
  const isUnpaid = surelyNothingPaid(step, { ...attempt, sent }, (entry) => entry.status === "failed");
  if (isUnpaid && sent.at(-1)?.status !== "missing") return { kind: "rerun" };
  if (sent.some((entry) => entry.status !== "missing")) return { kind: "uncertain" };

  const retryHints = await hints;
  if (retryHints === null) return { kind: "uncertain", unreadable: true };
  return retryHints ? { kind: "replace", retryHints } : { kind: "uncertain" };
}

/**
 * A payment that a normal wallet was asked for, and that never got a hash: the tab closed after the wallet sent it, and
 * the list that knew it was lost. What used its nonce shows whether it went through, when that is this very payment and
 * no other run's. Undefined when it doesn't show that. Whether it worked is up to its receipt (`settled` in execution.ts).
 */
export async function paidAtNonce(
  step: TransactionStep,
  sender: Address,
  state: ConsolidationState,
): Promise<Hex | undefined> {
  const { attempt, exactAmount, outputToken } = step;
  if (step.type !== "transfer" || exactAmount === undefined || step.execution || attempt?.nonce === undefined) {
    return undefined;
  }
  if (attempt.sent.length > 0) return undefined;
  const { nonce } = attempt;
  const call = isAddressEqual(outputToken.token, zeroAddress)
    ? { to: outputToken.walletAddress, value: exactAmount, data: "0x" as Hex }
    : {
        to: outputToken.token,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: "transfer",
          args: [outputToken.walletAddress, exactAmount],
        }),
      };
  try {
    const use = await useOfNonce(step.chainId, sender, nonce);
    if (use.kind !== "used" || use.isWrapped) return undefined;
    if (contentOf({ to: use.to, value: use.value, data: use.input }) !== contentOf(call)) return undefined;
    const proof = { chainId: step.chainId, hash: use.hash };
    const owner = ownerOf(step, state);
    const asked = { nonce, askedAt: attempt.startedAt };
    // Another run can have sent the same payment at this nonce. Only the runs tell that, and every one has to be there.
    if (!isAskedOnlyBy(owner, step.chainId, sender, nonce, use.hash, attempt.startedAt)) return undefined;
    try {
      return claimFor(proof, owner, asked) ? use.hash : undefined;
    } catch (error) {
      // The list that told whose it is was lost, and the runs tell that it is nobody else's.
      if (!(error instanceof SendUncertainError)) throw error;
      return claimProof(proof, owner, asked) ? use.hash : undefined;
    }
  } catch (error) {
    console.warn(`[execution] can't read what used the nonce of payment ${step.id}`, error);
    return undefined;
  }
}
