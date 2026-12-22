import {
  type Address,
  decodeFunctionData,
  type Hex,
  isAddressEqual,
  type Log,
  parseAbi,
  toEventSelector,
  toFunctionSelector,
} from "viem";
import { gnosis } from "viem/chains";
import { accountFor, toAccountsMap } from "./accounts";
import { usesOwnNonces } from "./open-sends";
import type { SentCall } from "./send-calls";
import type { ConsolidationState, SendAttempt, TransactionStep } from "./types";

/**
 * What a step sends, and from where. Nothing here asks the network.
 */

/** Where a top-up's deposits go, in the order they are sent: this chain first. Their index is the `item` of an attempt. */
export function depositOrder(step: TransactionStep): NonNullable<TransactionStep["gasTopUpDestinations"]> {
  const destinations = step.gasTopUpDestinations ?? [];
  return [
    ...destinations.filter((destination) => destination.chainId === step.chainId),
    ...destinations.filter((destination) => destination.chainId !== step.chainId),
  ];
}

/** One transaction per destination or claim, so one confirmed hash doesn't mean the step is done. */
export function sendsOnePerItem(step: TransactionStep): boolean {
  if (step.type === "gas-topup") return (step.gasTopUpDestinations?.length ?? 0) > 1;
  return step.type === "gnosis-claim" && step.inputTokens.length > 1;
}

/** Whether calls before the last one can move money, instead of only approving it. */
export function movesMoneyBeforeLastCall(step: TransactionStep): boolean {
  if (step.type === "swap") return new Set(step.inputTokens.map((input) => input.token.toLowerCase())).size > 1;
  return step.type === "gnosis-bridge" || sendsOnePerItem(step);
}

/**
 * Whether the step is one payment with at most one approval before it:
 * `buildERC20ApprovalCalls` builds one per token, and never resets an allowance to 0 first.
 */
export function paysOnceAfterApproval(step: TransactionStep): boolean {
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
export const ONE_CALL = new Set<TransactionStep["type"]>(["transfer", "claim", "gnosis-claim", "gas-topup"]);

export type SentEntry = SendAttempt["sent"][number];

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

/**
 * Whether a transaction that we know of used the attempt's nonce without moving money: then nothing else can. Not for a
 * wallet that chooses its own: another request of this attempt can have another nonce.
 */
export const isNonceOurs = (attempt: SendAttempt, wallet: Address | undefined): boolean =>
  !(wallet && usesOwnNonces(wallet)) &&
  attempt.sent.some(({ hash, cancelled }) => cancelled || attempt.reverted?.includes(hash));

/** Remembers in the attempt itself that `hash` failed, so every step and copy that shares it knows. */
export function noteReverted(attempt: SendAttempt, hash: Hex): void {
  if (!attempt.reverted?.includes(hash)) attempt.reverted = [...(attempt.reverted ?? []), hash];
}

/** Claiming twice gives nothing twice: these functions can only pay out what is waiting for its receiver. */
const CLAIM_SELECTORS = ["receiveMessage(bytes,bytes)", "executeSignatures(bytes,bytes)"].map((one) =>
  toFunctionSelector(one),
);

const MULTICALL_ABI = parseAbi([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable",
]);

/** Whether these calls only claim, on their own or in one Multicall3 call. */
export function isClaim(calls: SentCall[]): boolean {
  const claims = (data: Hex | undefined) => CLAIM_SELECTORS.some((one) => data?.toLowerCase().startsWith(one));
  const inside = (data: Hex): readonly { callData: Hex }[] => {
    if (!data.startsWith(MULTICALL_SELECTOR)) return [];
    try {
      return decodeFunctionData({ abi: MULTICALL_ABI, data }).args[0];
    } catch {
      return [];
    }
  };
  return (
    calls.length > 0 &&
    calls.every(({ data, value }) => {
      if ((value ?? 0n) > 0n || !data) return false;
      if (claims(data)) return true;
      const inner = inside(data);
      return inner.length > 0 && inner.every(({ callData }) => claims(callData));
    })
  );
}

const MULTICALL_SELECTOR = toFunctionSelector("aggregate3((address,bool,bytes)[])");

const APPROVAL = toEventSelector("Approval(address,address,uint256)");

const TRANSFER = toEventSelector("Transfer(address,address,uint256)");

/** Anything but an approval without value. */
export function movesMoney({ data, value }: SentCall): boolean {
  return (value ?? 0n) > 0n || !data?.toLowerCase().startsWith("0x095ea7b3");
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

/** The wallet that sends what goes out next for a step. For a Safe the person can have chosen another one since. */
export function nextSender(step: TransactionStep, state: ConsolidationState, connected: Address): Address {
  const { execution } = step;
  if (execution?.via === "safe") return execution.executorAddress ?? execution.ownerAddress;
  return attemptSender(step, state, connected);
}

/** The wallet that sent a step's transactions, or will, mirroring how `executeStep` picks it. */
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
