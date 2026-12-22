import type { Address } from "viem";
import { safeAppQueueUrl } from "~/data/safe-contracts";
import { getPendingSafeTxs, getSafeTx, type SafeServiceTx } from "./api/safe-transaction-service";
import {
  findSafeExecution,
  isOwnerOf,
  mayBePosted,
  readSafeInfo,
  type SafeExecution,
  type SafeOnChainInfo,
} from "./safe";
import { mayOutliveNumber } from "./settle-proposal";
import {
  type ConsolidationState,
  ERROR_CODES,
  type SafeProposalRecord,
  type SafeStepExecution,
  type TransactionStep,
} from "./types";

/**
 * Where the saved request of a stopped run stands in its Safe. It only tells the person what to expect: what is sent is
 * decided again by the executor, which reads the chain and the service itself.
 */
export type SafeWait = { link?: string } & (
  | { kind: "checking" }
  | {
      kind: "waiting";
      missing: number;
      owners: { address: Address; signed: boolean; isYou: boolean }[];
      /** It replaced a request that would have failed. */
      isRefreshed?: true;
    }
  /** With `isRefused` the Safe didn't accept these signatures before. */
  | { kind: "ready"; isRefused?: true }
  /**
   * Signed, but not its turn. By an `earlier` transaction, by `numbers` that nothing waits at any more, or by another one
   * with the `same-number`. Without `by` the queue couldn't be read.
   */
  | { kind: "blocked"; by?: "earlier" | "numbers" | "same-number" }
  | { kind: "executed" }
  /** The Safe executed it, but what is inside failed. */
  | { kind: "failed" }
  /** Only when it is certain that another transaction used its number. */
  | { kind: "replaced" }
  /** Its number is used, but nobody can tell by what. */
  | { kind: "unsure" }
  /** Signatures are missing, and the owner of this run was removed from the Safe. */
  | { kind: "not-owner" }
  /**
   * The service doesn't have it, so the other owners can't see it. Continue posts it, unless the owner of this run was
   * removed from the Safe.
   */
  | { kind: "not-in-queue"; isFormerOwner?: true }
  /** `signed`: who had signed when the run was saved. */
  | { kind: "unreachable"; signed: Address[] }
);

/** The request a stopped run has in a Safe, and the first step it is for. */
export interface SafeRequest {
  step: TransactionStep;
  execution: SafeStepExecution;
  record: SafeProposalRecord;
  /** Those of the run: without them an earlier version saved it. */
  prices?: ConsolidationState["prices"];
  /** The code the step stopped with, and when. */
  code?: string;
  stoppedAt?: number;
}

/**
 * The request in a Safe that a run stopped at, when others may have it. Null for one that never left this browser, as
 * when a single signature is enough.
 */
export function safeRequestOf(state: ConsolidationState | null): SafeRequest | null {
  if (!state || state.status === "completed" || state.status === "partial") return null;
  const step =
    state.plan.find(({ status }) => status === "failed") ?? state.plan.find(({ status }) => status === "executing");
  if (step?.execution?.via !== "safe") return null;
  const record = state.metadata?.safe?.proposals?.[step.execution.batchId];
  const { code, timestamp } = state.results[step.id]?.error ?? step.error ?? {};
  // A payment that lacks money has its own ways out, and none of them sends it twice.
  if (!record || !mayBePosted(record) || code === ERROR_CODES.PAYMENT_SHORTFALL) return null;
  return { step, execution: step.execution, record, prices: state.prices, code, stoppedAt: timestamp };
}

/** What the chain and the service say. Who is connected is left out, so that every page can share it. */
export interface SafeFacts {
  /** Missing when the chain didn't answer. */
  info?: SafeOnChainInfo;
  /** Null when the service doesn't have it, missing when it didn't answer. */
  service?: SafeServiceTx | null;
  /** What used its number, once that is used. */
  execution?: SafeExecution | { kind: "unknown" };
  /** What waits in the Safe from its next number on. Only read when that matters, and missing when it can't be. */
  pending?: SafeServiceTx[];
}

const noAnswer = (error: unknown) => {
  console.warn("[safe] can't look up a request", error);
  return undefined;
};

/** Owners who signed, as far as the saved request and the service know. */
function signersOf(record: SafeProposalRecord, service: SafeServiceTx | null | undefined, info: SafeOnChainInfo) {
  const signed = [...record.confirmations, ...(service?.confirmations ?? [])];
  return info.owners.filter((owner) => signed.some((one) => one.owner.toLowerCase() === owner.toLowerCase()));
}

/** Never throws: what didn't answer is missing. */
export async function readSafeFacts(record: SafeProposalRecord): Promise<SafeFacts> {
  const { chainId, safeAddress, safeNonce, safeTxHash } = record;
  const [info, service] = await Promise.all([
    readSafeInfo(chainId, safeAddress).catch(noAnswer),
    getSafeTx(chainId, safeTxHash).catch(noAnswer),
  ]);
  if (!info || service?.isExecuted) return { info, service };
  if (info.nonce > safeNonce) {
    const execution = await findSafeExecution(record).catch((error) => {
      noAnswer(error);
      return { kind: "unknown" as const };
    });
    return { info, service, execution };
  }
  const isSigned = signersOf(record, service, info).length >= info.threshold;
  // As when sending: another one at the same number only matters when nobody else has to agree.
  if (!isSigned || (info.nonce === safeNonce && info.threshold > 1)) return { info, service };
  return { info, service, pending: await getPendingSafeTxs(chainId, safeAddress, info.nonce).catch(noAnswer) };
}

function blockedBy({ record }: SafeRequest, nonce: number, pending: SafeServiceTx[] | undefined) {
  if (!pending) return nonce < record.safeNonce ? ({ kind: "blocked" } as const) : null;
  if (nonce < record.safeNonce) {
    const isEarlier = pending.some((tx) => tx.nonce < record.safeNonce);
    return { kind: "blocked", by: isEarlier ? "earlier" : "numbers" } as const;
  }
  const own = [record.safeTxHash, ...(record.replacedTxHashes ?? [])].map((hash) => hash.toLowerCase());
  const isShared = pending.some((tx) => tx.nonce === record.safeNonce && !own.includes(tx.safeTxHash.toLowerCase()));
  return isShared ? ({ kind: "blocked", by: "same-number" } as const) : null;
}

/** In the order in which the executor looks. Null when there is nothing in the Safe to wait for. */
export function safeWaitFrom(
  request: SafeRequest,
  facts: SafeFacts | undefined,
  connected: readonly Address[],
): SafeWait | null {
  const { record, execution, code } = request;
  const link = safeAppQueueUrl(record.chainId, record.safeAddress);
  if (!facts) return { kind: "checking", link };
  const { info, service } = facts;
  const unreachable: SafeWait = { kind: "unreachable", signed: record.confirmations.map(({ owner }) => owner), link };

  if (service?.isExecuted) {
    if (service.isSuccessful !== false) return { kind: "executed", link };
    return { kind: mayOutliveNumber(request.step, record, request) ? "unsure" : "failed", link };
  }
  if (!info) return unreachable;
  if (info.nonce > record.safeNonce) {
    const kinds = { success: "executed", failure: "failed", none: "replaced", unknown: "unsure" } as const;
    const kind = kinds[facts.execution?.kind ?? "unknown"];
    // Only the executor can tell that what our own wallet sent is over as well.
    return { kind: kind !== "executed" && mayOutliveNumber(request.step, record, request) ? "unsure" : kind, link };
  }
  if (record.status === "superseded") {
    // It was replaced, but this node doesn't show that yet.
    if (code === ERROR_CODES.SAFE_TX_SUPERSEDED) return unreachable;
    // The service refused this one. An earlier version of it can still be with the others.
    return record.replacedTxHashes?.length ? { kind: "not-in-queue", link } : null;
  }

  const signers = signersOf(record, service, info);
  const missing = info.threshold - signers.length;
  if (missing > 0) {
    const isYou = (owner: Address) => connected.some((address) => address.toLowerCase() === owner.toLowerCase());
    if (service === undefined) return { ...unreachable, signed: signers };
    const isFormerOwner = !isOwnerOf(info, execution.ownerAddress);
    if (service === null) return { kind: "not-in-queue", ...(isFormerOwner ? { isFormerOwner } : {}), link };
    if (isFormerOwner && !info.owners.some(isYou)) return { kind: "not-owner", link };
    return {
      kind: "waiting",
      missing,
      owners: info.owners.map((address) => ({ address, signed: signers.includes(address), isYou: isYou(address) })),
      ...(record.refreshed ? { isRefreshed: true } : {}),
      link,
    };
  }
  const blocked = blockedBy(request, info.nonce, facts.pending);
  if (blocked) return { ...blocked, link };
  return { kind: "ready", ...(code === ERROR_CODES.SAFE_SIGNATURE_REFUSED ? { isRefused: true } : {}), link };
}

const LOOK_AGAIN_MS = 15_000;
const LOOK_AGAIN_UNREADABLE_MS = 5 * 60_000;

/** After how long these facts are worth another look. Infinity when nothing changes any more. */
export function lookAgainAfter(request: SafeRequest, facts: SafeFacts | undefined): number {
  if (!facts) return LOOK_AGAIN_MS;
  if (facts.service?.isExecuted) return Number.POSITIVE_INFINITY;
  // Looking for what used its number takes many requests, and a node that can't tell now seldom can a moment later.
  if (facts.execution) return facts.execution.kind === "unknown" ? LOOK_AGAIN_UNREADABLE_MS : Number.POSITIVE_INFINITY;
  // The service refused it, so nobody can sign it.
  return safeWaitFrom(request, facts, []) === null ? Number.POSITIVE_INFINITY : LOOK_AGAIN_MS;
}

/**
 * Whether the Safe used the number of the request, so that the other owners can't execute it any more. With "unsure" it
 * may have been executed, or what our own wallet sent may still go through (`mayOutliveNumber`).
 */
export function isOver(wait: SafeWait): boolean {
  return wait.kind === "replaced" || wait.kind === "failed" || wait.kind === "unsure";
}

/** What is going on, as a title. */
export function waitTitle(wait: SafeWait): string {
  switch (wait.kind) {
    case "checking":
      return "Checking who has signed";
    case "waiting":
      return `Waiting for ${wait.missing} more ${wait.missing === 1 ? "signature" : "signatures"}`;
    case "ready":
      return wait.isRefused ? "The Safe didn't accept a signature" : "Enough owners have signed";
    case "blocked":
      return "Waiting for an earlier transaction";
    case "executed":
      return "This request was executed in the Safe";
    case "failed":
      return "This request failed in the Safe";
    case "replaced":
      return "This request was replaced in the Safe";
    case "unsure":
      return "We can't tell what happened to this request";
    case "not-owner":
      return "You can no longer sign for this Safe";
    case "not-in-queue":
      return "This request isn't in the Safe's queue";
    case "unreachable":
      return "We can't check the signatures right now";
  }
}

/** The state of the step that is held up, in a few words. */
export function waitLabel(wait: SafeWait): string {
  switch (wait.kind) {
    case "ready":
      return wait.isRefused ? "Signature not accepted" : "Ready to continue";
    case "executed":
      return "Ready to continue";
    case "blocked":
      return "Waiting for an earlier transaction";
    case "failed":
      return "Failed in the Safe";
    case "replaced":
      return "Replaced in the Safe";
    case "unsure":
      return "Not sure what happened";
    case "not-in-queue":
      return "Not in the Safe's queue";
    default:
      return "Waiting for signatures";
  }
}

/** These stop a request before it is sent, so for one that was executed they are from before that. */
const BEFORE_SENDING = new Set<string>([
  ERROR_CODES.USER_REJECTED,
  ERROR_CODES.SAFE_QUEUE_BLOCKED,
  ERROR_CODES.INSUFFICIENT_GAS,
  ERROR_CODES.INSUFFICIENT_INPUT_BALANCE,
  ERROR_CODES.SLIPPAGE_EXCEEDED,
  ERROR_CODES.SWAP_ROUTE_FAILED,
  ERROR_CODES.TX_NOT_BROADCAST,
]);

/** Something didn't answer, or not enough. */
const NO_ANSWER = new Set<string>([
  ERROR_CODES.EXTERNAL_API_ERROR,
  ERROR_CODES.RPC_ERROR,
  ERROR_CODES.TIMEOUT,
  ERROR_CODES.SAFE_SERVICE_ERROR,
  ERROR_CODES.SEND_UNCERTAIN,
  ERROR_CODES.PAYMENT_UNCERTAIN,
]);

/**
 * Why the last try stopped, worded for where the request stands now. The one place that decides this: after a click the
 * page shows either another state or a reason. Null when the state on screen says it, or when only others can go on.
 * "own-text" when the error's own text fits.
 */
export function lastTryText(wait: SafeWait, code: string | undefined): string | "own-text" | null {
  const { kind } = wait;
  if (!code || kind === "checking" || kind === "waiting" || kind === "blocked" || kind === "not-owner") return null;
  // How every wait starts.
  if (code === ERROR_CODES.SAFE_CONFIRMATION_TIMEOUT) return null;
  if (code === ERROR_CODES.SAFE_SIGNATURE_REFUSED) {
    return kind === "ready" && !wait.isRefused ? "The Safe didn't accept a signature." : null;
  }

  if (kind === "executed") {
    if (BEFORE_SENDING.has(code)) return null;
    if (code === ERROR_CODES.RUN_NOT_SAVED) return "own-text";
    return "We couldn't confirm it on the chain yet. Wait a moment, then continue again.";
  }
  if (code === ERROR_CODES.USER_REJECTED) return "You cancelled the wallet request.";
  if (code === ERROR_CODES.SAFE_QUEUE_BLOCKED) return "Another transaction in this Safe had to go first.";

  if (kind === "replaced" || kind === "failed") {
    if (code === ERROR_CODES.SAFE_TX_SUPERSEDED) return null;
    if (code === ERROR_CODES.SLIPPAGE_EXCEEDED) {
      return "The price changed too much, so no new request was made. Check the new amounts, then ask again.";
    }
    if (NO_ANSWER.has(code)) {
      return "We couldn't look up everything we need, so no new request was made. Wait a moment, then ask again.";
    }
    return "own-text";
  }
  if (code === ERROR_CODES.SAFE_TX_SUPERSEDED) return "Another transaction seems to have used its number.";
  if (kind === "unsure" && NO_ANSWER.has(code)) return "We still couldn't read it from the chain.";
  if (code === ERROR_CODES.SEND_UNCERTAIN || code === ERROR_CODES.PAYMENT_UNCERTAIN) {
    return "We couldn't read from the chain whether it was executed. Continue looks again.";
  }
  return "own-text";
}
