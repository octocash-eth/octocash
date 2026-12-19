import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type HttpTransport,
  isAddressEqual,
  type Log,
  toEventSelector,
  type WalletClient,
} from "viem";
import { gnosis } from "viem/chains";
import { accountFor, isSmartAccount, toAccountsMap } from "./accounts";
import { getSafeTx, type SafeServiceTx } from "./api/safe-transaction-service";
import { RunNotSavedError, SendUncertainError } from "./errors";
import { callKey } from "./paid-calls";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import { findSafeExecution, readSafeInfo, type SafeExecution, SafeTxSupersededError, safeExecutionsIn } from "./safe";
import type { AttemptHooks, RetryHints } from "./send-calls";
import type {
  ConsolidationState,
  SafeProposalRecord,
  SafeStepExecution,
  SendAttempt,
  SendCallsBundleRecord,
  TransactionStep,
} from "./types";

/**
 * Finds out what became of a step that may already have been sent. Everything
 * here leans one way: a step runs again only when the chain shows that can't
 * move the money twice, and otherwise the run pauses and asks.
 */

/** What to do with a step of a normal wallet that has a saved attempt. */
export type AttemptOutcome =
  | { kind: "done"; hash: Hex }
  | { kind: "rerun" }
  | { kind: "replace"; retryHints: RetryHints }
  // `unreadable`: the RPC failed, so looking again may still tell.
  | { kind: "uncertain"; unreadable?: true };

/** What became of a Safe proposal or a smart-wallet bundle. */
export type SubmittedOutcome =
  | { kind: "settled"; hash: Hex } // on chain; use its receipt
  | { kind: "open" } // still waiting; go on to the send path, without balance checks
  | { kind: "none" } // nothing submitted, or it verifiably failed
  | { kind: "uncertain" };

/** Where a top-up's deposits go, in the order they are sent: this chain first. Their index is the `item` of an attempt. */
export function depositOrder(step: TransactionStep): NonNullable<TransactionStep["gasTopUpDestinations"]> {
  const destinations = step.gasTopUpDestinations ?? [];
  return [
    ...destinations.filter((destination) => destination.chainId === step.chainId),
    ...destinations.filter((destination) => destination.chainId !== step.chainId),
  ];
}

/** One transaction per destination or claim, so one confirmed hash doesn't mean the step is done. */
function sendsOnePerItem(step: TransactionStep): boolean {
  if (step.type === "gas-topup") return (step.gasTopUpDestinations?.length ?? 0) > 1;
  return step.type === "gnosis-claim" && step.inputTokens.length > 1;
}

/** Whether calls before the last one can move money, instead of only approving it. */
function movesMoneyBeforeLastCall(step: TransactionStep): boolean {
  if (step.type === "swap") return new Set(step.inputTokens.map((input) => input.token.toLowerCase())).size > 1;
  return step.type === "gnosis-bridge" || sendsOnePerItem(step);
}

/**
 * Whether the step is one payment with at most one approval before it:
 * `buildERC20ApprovalCalls` builds one per token, and never resets an allowance to 0 first.
 */
function paysOnceAfterApproval(step: TransactionStep): boolean {
  if (step.type === "gnosis-bridge") return step.chainId !== gnosis.id; // an exit can withdraw first
  return APPROVE_FIRST.has(step.type) && !movesMoneyBeforeLastCall(step);
}

/** Whether a Retry can't just start a step over that an earlier version tried: part of it may be paid. */
export function maySendPartly(step: TransactionStep): boolean {
  return movesMoneyBeforeLastCall(step) && !paysOnceAfterApproval(step) && step.type !== "gnosis-claim";
}

/** Steps whose calls before the last one are approvals. */
const APPROVE_FIRST = new Set<TransactionStep["type"]>(["swap", "bridge", "shield", "route"]);

/** Steps a smart wallet always sends as a single call (claims go through Multicall3). */
const ONE_CALL = new Set<TransactionStep["type"]>(["transfer", "claim", "gnosis-claim", "gas-topup"]);

/**
 * Whether nothing that was sent for a step can have moved its money, or still
 * will: these are approvals that come before the only payment, or payments that
 * all failed. `isFailed` is the proof of that, from the chain or a saved receipt.
 */
export function surelyNothingPaid<T extends SentEntry>(
  step: TransactionStep,
  { sent, open, earlier }: Pick<SendAttempt, "open" | "earlier"> & { sent: T[] },
  isFailed: (entry: T) => boolean,
): boolean {
  // `open`: one more request may have gone out. `earlier`: what came before it may have paid.
  if (sent.length === 0 || open || earlier?.length) return false;
  if (movesMoneyBeforeLastCall(step) && !paysOnceAfterApproval(step)) return false;
  const onlyApprovals = APPROVE_FIRST.has(step.type) && sent.every((entry) => !entry.isFinalCall);
  return onlyApprovals || sent.every((entry) => entry.isFinalCall && isFailed(entry));
}

/** Remembers in the attempt itself that `hash` failed, so every step and copy that shares it knows. */
export function noteReverted(attempt: SendAttempt, hash: Hex): void {
  if (!attempt.reverted?.includes(hash)) attempt.reverted = [...(attempt.reverted ?? []), hash];
}

/**
 * Saves each wallet request of a step on the step itself, through `save`. All
 * executing members of a batch get the same attempt, since they share one
 * transaction. The steps in `state.plan` are changed in place: the executor
 * holds on to the same objects, so nothing it builds later has an older copy.
 * `item` is the gas deposit these hooks are for, and `callKeys` gives the whole
 * list of calls the step has now (see paid-calls.ts).
 *
 * `save` returns false when it couldn't store the state. Before a request that
 * takes the attempt back and throws, so the wallet isn't asked; what already
 * happened is kept either way.
 */
export function buildAttemptHooks(
  step: TransactionStep,
  state: ConsolidationState,
  save: () => unknown,
  item?: number,
  callKeys?: () => string[] | undefined,
): AttemptHooks {
  const batchId = step.execution?.batchId;
  const find = () => state.plan.find((planStep) => planStep.id === step.id)?.attempt;
  const write = (attempt: SendAttempt | undefined) => {
    for (const planStep of state.plan) {
      const inBatch = batchId !== undefined && planStep.execution?.batchId === batchId;
      if (planStep.id === step.id || (inBatch && planStep.status === "executing")) planStep.attempt = attempt;
    }
    return save() !== false;
  };

  let before: SendAttempt | undefined;
  let asked: SendAttempt | undefined;

  return {
    onBeforeSend: ({ nonce }) => {
      const current = find();
      // Asked again at the next nonce because this one was too low: a rejection then takes back both requests.
      if (current === undefined || current !== asked) before = current;
      // Without a nonce there is no telling whether two requests exclude each other, so that is never "the same".
      const kept = current !== undefined && nonce !== undefined && current.nonce === nonce ? current : undefined;
      let earlier = kept?.earlier;
      if (!kept && current && movesMoneyBeforeLastCall(step)) {
        earlier = [
          ...(current.earlier ?? []),
          ...current.sent.map((entry) => (current.nonce === undefined ? entry : { ...entry, nonce: current.nonce })),
        ];
      }
      const keys = callKeys?.();
      // At the same nonce the new request replaces it.
      const hadNoAnswer = current?.reported && (current.open || current.sent.length === 0);
      const isPastUnanswered = current?.unanswered || (hadNoAnswer && !kept);
      asked = {
        ...(nonce === undefined ? {} : { nonce }),
        startedAt: kept?.startedAt ?? Date.now(),
        sent: kept?.sent ?? [],
        ...(item === undefined ? {} : { item }),
        ...(kept && kept.sent.length > 0 ? { open: true } : {}),
        ...(earlier && earlier.length > 0 ? { earlier } : {}),
        ...(keys && movesMoneyBeforeLastCall(step) ? { callKeys: keys } : {}),
        ...(current?.reverted ? { reverted: current.reverted } : {}),
        ...(isPastUnanswered ? { unanswered: true } : {}),
      };
      if (write(asked)) return;
      // `before` also leaves out a request at a nonce that was too low: the network refused that one.
      write(before);
      throw new RunNotSavedError();
    },
    onSent: (sent) => {
      const { open: _, ...attempt } = find() ?? { startedAt: Date.now(), sent: [] };
      write({ ...attempt, sent: [...attempt.sent, { ...sent, ...(item === undefined ? {} : { item }) }] });
    },
    onNotSent: () => {
      write(before);
    },
    onReplaced: ({ hash, mined }) => {
      const attempt = find();
      if (!attempt) return;
      const sent = attempt.sent.map((entry) => {
        if (entry.hash !== hash) return entry;
        return mined ? { ...entry, hash: mined } : { ...entry, cancelled: true };
      });
      write({ ...attempt, sent });
    },
    onReverted: ({ hash }) => {
      const attempt = find();
      if (!attempt) return;
      const noted = { ...attempt };
      noteReverted(noted, hash);
      try {
        write(noted);
      } catch (error) {
        // The step fails right after this and is saved again then.
        console.warn(`[execution] couldn't save that ${hash} failed`, error);
      }
    },
  };
}

const APPROVAL = toEventSelector("Approval(address,address,uint256)");
const TRANSFER = toEventSelector("Transfer(address,address,uint256)");

type ReceiptStatus = "confirmed" | "failed" | "missing" | "unreadable";

async function receiptStatus(chainId: number, hash: Hex, safe?: Address): Promise<ReceiptStatus> {
  try {
    const receipt = await retryOnRateLimit(() => getPublicClient(chainId).getTransactionReceipt({ hash }));
    if (receipt.status !== "success") return "failed";
    // A Safe can use up its nonce while the calls inside fail.
    const failedInside = safe && safeExecutionsIn((receipt.logs ?? []) as Log[], safe).some((e) => !e.success);
    return failedInside ? "failed" : "confirmed";
  } catch (error) {
    const { name } = (error ?? {}) as { name?: string };
    return name === "TransactionReceiptNotFoundError" ? "missing" : "unreadable";
  }
}

type SentEntry = SendAttempt["sent"][number];

async function readEntries<T extends SentEntry>(chainId: number, entries: T[]) {
  return Promise.all(
    entries.map(async (entry) => ({
      ...entry,
      status: entry.cancelled ? ("failed" as const) : await receiptStatus(chainId, entry.hash),
    })),
  );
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
  const { attempt } = step;
  const read = await readEntries(step.chainId, [
    ...(attempt?.earlier ?? []),
    ...(attempt?.sent ?? []).map((entry) => ({ ...entry, nonce: attempt?.nonce })),
  ]);
  // Approving or claiming twice moves nothing twice.
  const claims = step.type === "claim" || step.type === "gnosis-claim";
  const pays = (entry: SentEntry) => !claims && (entry.isFinalCall || maySendPartly(step));
  const paying = read.filter(pays);
  const usedNonces = new Set(
    read.filter(({ status }) => status === "confirmed" || status === "failed").map(({ nonce }) => nonce),
  );
  const unknown = paying.some(({ status, nonce }) => {
    if (status !== "missing") return status === "unreadable";
    return nonce === undefined || (!usedNonces.has(nonce) && nonce !== hints?.nonce);
  });
  if (unknown) throw new SendUncertainError(`Can't tell what step ${step.id} already sent`);
  return read;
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
 * Where a smart wallet's bundle for a step is saved. Each gas deposit has its
 * own; the first keeps the plain key, which is where earlier versions saved it.
 */
export function bundleKey(step: TransactionStep, item = 0): string {
  const key = step.execution?.batchId ?? step.id;
  return item === 0 ? key : `${key}:${item}`;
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
 * call, as keys for `indexAfterPaid`.
 */
export async function confirmedCalls(step: TransactionStep, hints: RetryHints | undefined): Promise<string[]> {
  // Deposits have their own list, and a claim leaves out what was already claimed when it is built.
  if (sendsOnePerItem(step) || !movesMoneyBeforeLastCall(step)) return [];
  const sent = await readSent(step, hints);
  const confirmed = sent.filter((entry) => entry.status === "confirmed");
  return Promise.all(
    confirmed.map(async ({ hash }) => {
      const { to, input } = await retryOnRateLimit(() => getPublicClient(step.chainId).getTransaction({ hash }));
      return callKey({ to, data: input });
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
 * `hints` is what `unusedNonceHints` gave, or null when it failed.
 */
export async function resolveAttempt(
  step: TransactionStep,
  sender: Address,
  hints: Promise<RetryHints | undefined | null> = unusedNonceHints(step, sender).catch(() => null),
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

  if (sent.some((entry) => entry.isFinalCall && entry.status === "failed")) return { kind: "rerun" };
  const isUnpaid = surelyNothingPaid(step, { ...attempt, sent }, (entry) => entry.status === "failed");
  if (isUnpaid && sent.at(-1)?.status !== "missing") return { kind: "rerun" };
  if (sent.some((entry) => entry.status !== "missing")) return { kind: "uncertain" };

  const retryHints = await hints;
  if (retryHints === null) return { kind: "uncertain", unreadable: true };
  return retryHints ? { kind: "replace", retryHints } : { kind: "uncertain" };
}

/**
 * Looks up the Safe proposal or smart-wallet bundle of a step. Runs before any
 * balance check or quote: once it is executed the step's input is gone.
 * `walletClient` resolves bundle ids, which only the wallet itself knows.
 *
 * Saves what it finds on the record in `state`. Throws `SafeTxSupersededError`
 * when another transaction took the proposal's place in the Safe.
 */
export async function settleSubmitted(
  step: TransactionStep,
  state: ConsolidationState,
  walletClient?: WalletClient<HttpTransport, Chain, Account>,
): Promise<SubmittedOutcome> {
  return step.execution?.via === "safe"
    ? settleProposal(step, step.execution, state)
    : settleBundle(step, state, walletClient);
}

async function settleProposal(
  step: TransactionStep,
  execution: SafeStepExecution,
  state: ConsolidationState,
): Promise<SubmittedOutcome> {
  const { batchId, safeAddress, threshold } = execution;
  const save = (record: SafeProposalRecord) => {
    state.metadata = {
      ...state.metadata,
      safe: { proposals: { ...state.metadata?.safe?.proposals, [batchId]: record } },
    };
  };
  // Records from before proposals were saved ahead of posting them: co-signers may have one we don't know.
  const mayBePosted: SubmittedOutcome =
    step.status === "executing" && threshold > 1 ? { kind: "uncertain" } : { kind: "none" };

  const record = state.metadata?.safe?.proposals?.[batchId];
  // Records with prices come from a version that saves a proposal before posting it: without one, none was posted.
  if (!record) return state.prices ? { kind: "none" } : mayBePosted;
  const { chainId, safeTxHash } = record;
  const superseded = record.status === "superseded";
  const settled = (hash: Hex): SubmittedOutcome => {
    save({ ...record, status: "executed", executedTxHash: hash });
    return { kind: "settled", hash };
  };

  const hashes = [step.attempt?.sent.map((entry) => entry.hash), record.executedTxHash, step.transactionHash].flat();
  for (const hash of new Set(hashes)) {
    if (hash && (await receiptStatus(chainId, hash as Hex, safeAddress)) === "confirmed") return settled(hash as Hex);
  }

  let service: SafeServiceTx | null = null;
  try {
    service = await getSafeTx(chainId, safeTxHash);
  } catch {
    // Service unreachable: the chain decides.
  }
  if (service?.isExecuted && service.isSuccessful !== false && service.transactionHash) {
    return settled(service.transactionHash);
  }

  let safeNonce: number;
  try {
    safeNonce = (await readSafeInfo(chainId, safeAddress)).nonce;
  } catch {
    // The same proposal can't execute twice, so waiting for it or submitting it
    // again is safe. A superseded one would be built again, next to ours if that was executed.
    return superseded ? { kind: "uncertain" } : { kind: "open" };
  }
  // If this node is behind, the send path sees the newer nonce and looks for our execution then.
  if (safeNonce <= record.safeNonce) return superseded ? mayBePosted : { kind: "open" };

  // Also for a superseded record: earlier versions marked one without looking at the events.
  let found: SafeExecution;
  try {
    found = await findSafeExecution(record);
  } catch (error) {
    console.warn(`[execution] can't read whether Safe transaction ${safeTxHash} was executed`, error);
    return { kind: "uncertain" };
  }
  if (found.kind === "success") return settled(found.hash);
  save({ ...record, status: "superseded" });
  if (found.kind === "failure") return { kind: "none" };
  if (superseded) return mayBePosted;
  throw new SafeTxSupersededError(safeTxHash, "its Safe nonce was consumed by another transaction");
}

async function settleBundle(
  step: TransactionStep,
  state: ConsolidationState,
  walletClient?: WalletClient<HttpTransport, Chain, Account>,
): Promise<SubmittedOutcome> {
  const interrupted = step.status === "executing";
  // The user was told and chose Retry.
  const accepted = !interrupted && step.attempt?.reported === true;
  // The wallet was asked, and neither an id nor a rejection came back.
  if (step.attempt && !accepted) return { kind: "uncertain" };

  if (step.type === "gas-topup" && sendsOnePerItem(step)) return settleDeposits(step, state, walletClient);

  const batchId = bundleKey(step);
  const bundle = state.metadata?.smart?.bundles?.[batchId];
  // A payment's attempt is saved before the wallet is asked and gives way to the bundle: with neither, nothing was asked.
  const neverAsked = step.exactAmount !== undefined && !step.attempt && !step.transactionHash;
  if (!bundle || bundle.chainId !== step.chainId) {
    return interrupted && !neverAsked ? { kind: "uncertain" } : { kind: "none" };
  }

  // Planning makes batches that go out at once, but a wallet can refuse that and send them one by one.
  const batch = bundle.stepIds.length > 1;
  // Earlier versions didn't save the number of calls.
  const callCount = bundle.callCount ?? (ONE_CALL.has(step.type) && !batch ? 1 : undefined);
  const approvalFirst = paysOnceAfterApproval(step) && !batch;

  // Only an approval went through, so a Retry after the pause starts over.
  const startOver = (): SubmittedOutcome => {
    if (!accepted) return { kind: "uncertain" };
    const { [batchId]: _, ...bundles } = state.metadata?.smart?.bundles ?? {};
    state.metadata = { ...state.metadata, smart: { bundles } };
    return { kind: "none" };
  };

  const { status, transactionHash } = await readBundle(batchId, bundle, state, walletClient);
  if (status === "pending") return { kind: "open" };
  if (status === "sent") return { kind: "uncertain" };
  if (status === "failed") {
    // Calls before the failed one went through and may have paid: go on after those.
    if (!bundle.callIndex || approvalFirst) return { kind: "none" };
    return bundle.callKeys ? { kind: "open" } : { kind: "uncertain" };
  }
  if (!transactionHash) return { kind: "uncertain" };

  if (bundle.callIndex !== undefined) {
    if (callCount === undefined) {
      const isPayment = approvalFirst && bundle.callIndex > 0;
      if (!isPayment) {
        const approval = bundle.callIndex === 0 && (await onlyApproved(step, transactionHash, bundle.account));
        return approval ? startOver() : { kind: "uncertain" };
      }
    } else if (bundle.callIndex < callCount - 1) return { kind: "open" };
  }
  return { kind: "settled", hash: transactionHash };
}

/**
 * What the logs show `account` did with the step's input: it left the wallet,
 * or was only approved, with no token leaving at all. Undefined for neither.
 */
export function shownInLogs(step: TransactionStep, logs: Log[], account: Address): "spent" | "approved" | undefined {
  const by = (event: Hex) =>
    logs.filter(({ topics }) => {
      return topics[0] === event && topics[1]?.slice(-40).toLowerCase() === account.slice(2).toLowerCase();
    });
  const ofInput = (log: Log) => step.inputTokens.some(({ token }) => isAddressEqual(token, log.address));
  const transfers = by(TRANSFER);
  if (transfers.some(ofInput)) return "spent";
  return transfers.length === 0 && by(APPROVAL).some(ofInput) ? "approved" : undefined;
}

async function onlyApproved(step: TransactionStep, hash: Hex, account: Address): Promise<boolean> {
  try {
    const receipt = await retryOnRateLimit(() => getPublicClient(step.chainId).getTransactionReceipt({ hash }));
    return receipt.status === "success" && shownInLogs(step, (receipt.logs ?? []) as Log[], account) === "approved";
  } catch {
    return false;
  }
}

/**
 * The bundle as the wallet knows it now, saved when it has an outcome. Stays
 * "sent" when the wallet doesn't know the id, or has no receipt for a success.
 */
async function readBundle(
  key: string,
  saved: SendCallsBundleRecord,
  state: ConsolidationState,
  walletClient?: WalletClient<HttpTransport, Chain, Account>,
): Promise<{ status: SendCallsBundleRecord["status"] | "pending"; transactionHash?: Hex }> {
  const save = (record: SendCallsBundleRecord) => {
    state.metadata = {
      ...state.metadata,
      smart: { bundles: { ...state.metadata?.smart?.bundles, [key]: record } },
    };
    return record;
  };
  // Earlier versions also saved a success without receipts as failed, so ask the wallet again.
  const unproven = saved.status === "failed" && !saved.proven && !saved.transactionHash;
  const bundle = unproven ? save({ ...saved, status: "sent" }) : saved;
  if (bundle.status !== "sent") return bundle;
  if (!walletClient) return { status: "pending" };
  let status: SendCallsBundleRecord["status"] = "sent";
  let transactionHash: Hex | undefined;
  try {
    const found = await walletClient.getCallsStatus({ id: bundle.id });
    if (found.status === "pending") return { status: "pending" };
    const receipts = found.receipts ?? [];
    transactionHash = receipts.at(-1)?.transactionHash;
    if (found.status === "failure") status = "failed";
    else if (found.status === "success" && receipts.length > 0) {
      status = receipts.every((receipt) => receipt.status === "success") ? "confirmed" : "failed";
    }
  } catch (error) {
    console.warn(`[execution] the wallet doesn't know call bundle ${bundle.id}`, error);
  }
  if (status !== "sent") {
    save({ ...bundle, status, transactionHash, ...(status === "failed" ? { proven: true } : {}) });
  }
  return { status, transactionHash };
}

/**
 * Looks up each deposit of a smart wallet's top-up. A deposit without a bundle
 * was never sent: asking for one is saved as an attempt, which pauses first.
 */
async function settleDeposits(
  step: TransactionStep,
  state: ConsolidationState,
  walletClient?: WalletClient<HttpTransport, Chain, Account>,
): Promise<SubmittedOutcome> {
  let sent = false;
  for (const item of depositOrder(step).keys()) {
    const key = bundleKey(step, item);
    const bundle = state.metadata?.smart?.bundles?.[key];
    if (!bundle) continue;
    sent = true;
    const { status } = await readBundle(key, bundle, state, walletClient);
    if (status === "sent") return { kind: "uncertain" };
  }
  // Saved by a version that didn't record attempts, and closed before there was an id.
  if (!sent) return step.status === "executing" && !step.attempt ? { kind: "uncertain" } : { kind: "none" };
  return { kind: "open" };
}

/** The wallet that sends a step's transactions, mirroring how `executeStep` picks it. */
export function attemptSender(step: TransactionStep, state: ConsolidationState, connected: Address): Address {
  if (step.execution?.via === "safe") {
    const proposal = state.metadata?.safe?.proposals?.[step.execution.batchId];
    return proposal?.executor ?? step.execution.executorAddress ?? step.execution.ownerAddress;
  }
  if (step.type === "claim" || step.type === "gnosis-claim") {
    const receiver = step.outputToken.walletAddress;
    // Claims for a Safe are permissionless and go out from the connected wallet.
    return accountFor(toAccountsMap(state.accounts), receiver).kind === "safe" ? connected : receiver;
  }
  // Attestations and claims of the first version were saved without inputs.
  return (step.inputTokens[0] ?? step.outputToken).walletAddress;
}
