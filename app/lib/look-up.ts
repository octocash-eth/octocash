import { type Address, erc20Abi, type Hex, isAddressEqual, type Log, parseEventLogs, zeroAddress } from "viem";
import { getSnapshot } from "./consolidation-store";
import { isBlockFinal, NotFinalError } from "./finality";
import {
  DROPPED_AFTER_MS,
  type FoundTransfer,
  findNativeTransfers,
  findTokenTransfers,
  isNative,
} from "./find-transfer";
import { GASZIP_DIRECT_DEPOSIT } from "./gas-zip";
import { type Counts, contentOf, everySend, isIncomplete, type OpenSend } from "./open-sends";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import { runOutcome } from "./run-outcome";
import {
  CLOCK_MARGIN_MS,
  countsForAnother,
  ownerOf,
  readReceipt,
  type SendFate,
  type SendWallet,
  settleSend,
} from "./send-fate";
import { bundleKey, depositOrder, maySendPartly, sendsOnePerItem } from "./step-sends";
import type { ConsolidationState, StepAnswer, TransactionStep } from "./types";

/**
 * What became of the steps of an ended run that may have been sent, read from the chain. Only for what the page shows:
 * it sends and asks nothing, and saves no answer. What may be sent is still decided in send-gate.ts, which looks for itself.
 *
 * Who reads "not sent" may pay again. So that takes proof for everything the step ever sent, and proof that can't be
 * undone any more. What isn't proven that way is looked for on the chain (find-transfer.ts): there it is, or it is
 * `waiting`. Throws when the network can't be read: then somebody has to look again.
 */

/** The steps that only the chain can tell about. */
export function stepsToLookUp(state: ConsolidationState): TransactionStep[] {
  if (state.status !== "completed" && state.status !== "partial") return [];
  const { steps } = runOutcome({ ...state, answers: undefined });
  return state.plan.filter(({ id }) => steps.get(id)?.fate === "unsure" && !steps.get(id)?.undone);
}

/** The run as the chain shows it. It is complete when the steps that were skipped turn out to be done. */
export function withAnswers(state: ConsolidationState, answers: Record<string, StepAnswer>): ConsolidationState {
  const answered = { ...state, answers };
  const steps = [...runOutcome(answered).steps.values()];
  return steps.every(({ fate }) => fate === "done") ? { ...answered, status: "completed" } : answered;
}

const lower = (hash: string) => hash.toLowerCase();

/**
 * Whether one confirmed transaction doesn't mean that the whole step is done. A smart wallet can also send one bundle
 * for each payment. A Safe does everything in one transaction.
 */
const paysInParts = (step: TransactionStep): boolean =>
  step.execution?.via !== "safe" && (sendsOnePerItem(step) || maySendPartly(step));

/** Whether the list of sends has everything that this step can have sent, so that all of it being over means "not sent". */
function isAllListed(step: TransactionStep, state: ConsolidationState, own: OpenSend[]): boolean {
  if (own.length === 0 || own.some(({ isGuess }) => isGuess) || isIncomplete()) return false;
  const { attempt, execution } = step;
  const ids = new Set(own.map(({ id }) => id));
  const hashes = new Set(own.flatMap((send) => send.hashes.map(lower)));
  const requests = new Set(own.flatMap(({ safe }) => (safe ? [lower(safe.safeTxHash)] : [])));
  const bundles = new Set(own.flatMap(({ bundleId }) => bundleId ?? []));

  const tries = [...(step.earlierTries ?? []), ...(step.exactAmount ? (state.payment?.earlierTries ?? []) : [])];
  if (!tries.every(({ sends = [] }) => sends.length > 0 && sends.every((id) => ids.has(id)))) return false;

  if (attempt) {
    if (!attempt.isListed || !own.some(({ askedAt }) => askedAt >= attempt.startedAt)) return false;
  } else if (!execution) return false;
  // An approval moves nothing, so it isn't in the list.
  const isPayment = ({ isFinalCall }: { isFinalCall: boolean }) => isFinalCall || maySendPartly(step);
  const sent = [...(attempt?.sent ?? []), ...(attempt?.earlier ?? [])];
  const approvals = new Set(sent.filter((entry) => !isPayment(entry)).map(({ hash }) => lower(hash)));
  const known = [step.transactionHash, state.results[step.id]?.transactionHash, ...sent.map(({ hash }) => hash)];
  if (known.some((hash) => hash && !hashes.has(lower(hash)) && !approvals.has(lower(hash)))) return false;

  if (execution?.via === "safe") {
    const proposal = state.metadata?.safe?.proposals?.[execution.batchId];
    if (!proposal) return false;
    return [proposal.safeTxHash, ...(proposal.replacedTxHashes ?? [])].every((hash) => requests.has(lower(hash)));
  }
  const saved = [...(step.type === "gas-topup" ? depositOrder(step).keys() : [0])].flatMap(
    (item) => state.metadata?.smart?.bundles?.[bundleKey(step, item)]?.id ?? [],
  );
  if (execution?.via === "smart" && saved.length === 0) return false;
  return saved.every((id) => bundles.has(id));
}

/** What a step gave that went through. Undefined when that can't be read. */
async function outputOf(step: TransactionStep, state: ConsolidationState, hash: Hex): Promise<bigint | undefined> {
  const { outputToken, type } = step;
  if (type !== "swap" && type !== "route") return outputToken.amount; // follows from what went in
  const isAcross = step.chainId !== outputToken.chainId || step.route?.ending?.kind === "burn";
  // In one transaction with other steps, nobody can tell which of them gave what.
  if (isAcross || outputToken.token === zeroAddress || ownerOf(step, state).stepIds.length > 1) return undefined;
  try {
    const receipt = await retryOnRateLimit(() => getPublicClient(step.chainId).getTransactionReceipt({ hash }));
    const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: (receipt.logs ?? []) as Log[] });
    const amount = transfers
      .filter(({ address, args }) => {
        return isAddressEqual(address, outputToken.token) && isAddressEqual(args.to, outputToken.walletAddress);
      })
      .reduce((sum, { args }) => sum + args.value, 0n);
    return amount > 0n ? amount : undefined;
  } catch {
    return undefined;
  }
}

/** `walletFor`: a smart wallet, when it is connected. It can tell sooner that its own calls failed. */
export async function lookUpStep(
  step: TransactionStep,
  state: ConsolidationState,
  walletFor: (address: Address) => Promise<SendWallet | undefined> = async () => undefined,
): Promise<StepAnswer> {
  const sentAs = async (hash: Hex, block: bigint | undefined): Promise<StepAnswer> => {
    const [output, isFinal] = await Promise.all([outputOf(step, state, hash), isBlockFinal(step.chainId, block)]);
    return { kind: "sent", hash, isFinal, ...(output === undefined ? {} : { output }) };
  };
  const own = everySend().filter((send) => send.runId === state.id && send.stepIds.includes(step.id));

  let isOver = true;
  let isPending = own.length > 0;
  for (const send of own) {
    if (send.isOver) continue;
    let fate: SendFate | undefined;
    try {
      fate = await settleSend(send, send.isSmart ? await walletFor(send.wallet) : undefined, true);
    } catch (error) {
      // With NotFinalError it did nothing, and that can still be undone.
      if (!(error instanceof NotFinalError)) console.warn(`[look-up] can't read what became of step ${step.id}`, error);
    }
    if (fate?.kind === "landed" && !paysInParts(step)) return sentAs(fate.hash, fate.blockNumber);
    if (fate?.kind !== "over") isOver = false;
    if (fate?.kind !== "over" && fate?.kind !== "pending") isPending = false;
  }
  const isListed = isAllListed(step, state, own);
  if (isOver && isListed) return { kind: "not-sent" };

  // A claim isn't in the list, because claiming twice moves nothing twice. Nor is what an earlier version sent.
  if (!paysInParts(step) && !step.execution) {
    for (const { hash, isFinalCall } of [...(step.attempt?.sent ?? []), ...(step.attempt?.earlier ?? [])]) {
      const { status, blockNumber } = isFinalCall ? await readReceipt(step.chainId, hash) : {};
      if (status === "confirmed") return sentAs(hash, blockNumber);
    }
  }

  let found: Awaited<ReturnType<typeof findOnChain>>;
  try {
    found = await findOnChain(step, state, own);
  } catch (error) {
    // Its number isn't used yet, so nothing can be there.
    if (isPending && isListed) return { kind: "waiting" };
    throw error;
  }
  const there = found.flatMap(({ transfer }) => transfer ?? []);
  const last = there.at(-1);
  if (!last) return { kind: "waiting" };
  if (there.length < found.length) {
    return { kind: "part", moved: found.flatMap(({ token, amount, transfer }) => (transfer ? { token, amount } : [])) };
  }
  if (found.length === 1) return sentAs(last.hash, last.blockNumber);
  // Each gave something, so what one of them gave isn't all of it.
  return { kind: "sent", hash: last.hash, isFinal: await isBlockFinal(step.chainId, last.blockNumber) };
}

/** Something that a step moves. `to`: only when it is a payment or a claim, which nobody can take for something else. */
interface Moved {
  /** Who gets a gas deposit. Its amount is 0 when that wasn't saved. */
  gasFor?: Address;
  token: Address;
  amount: bigint;
  from?: Address;
  to?: Address;
}

/** Everything that a step moves by itself. */
function movedBy(planned: TransactionStep, state: ConsolidationState): Moved[] {
  // What an earlier step gave is only known afterwards.
  const step = runOutcome(state).steps.get(planned.id)?.step ?? planned;
  const { type, chainId, inputTokens, outputToken } = step;
  if (type === "claim")
    return [{ token: outputToken.token, amount: outputToken.amount, to: outputToken.walletAddress }];
  if (type === "gnosis-claim") {
    return inputTokens.map(({ amount }) => ({ token: outputToken.token, amount, to: outputToken.walletAddress }));
  }
  const from = inputTokens[0]?.walletAddress;
  if (type === "gas-topup") {
    return depositOrder(step).map((deposit) => {
      const saved = state.metadata?.gasRefuels?.find(
        (one) =>
          (one.stepId ?? step.id) === step.id &&
          one.toChainId === deposit.chainId &&
          isAddressEqual(one.toAddress, deposit.address),
      );
      const amount = deposit.chainId === chainId ? deposit.amountWei : (saved?.depositWei ?? "0");
      return { token: zeroAddress, amount: BigInt(amount), from, gasFor: deposit.address };
    });
  }
  if (type === "transfer") {
    const amount = step.exactAmount ?? inputTokens.reduce((sum, input) => sum + input.amount, 0n);
    const to = isNative(outputToken.token) ? {} : { to: outputToken.walletAddress };
    return [{ token: outputToken.token, amount, from, ...to }];
  }
  const merged: Moved[] = [];
  for (const { token, amount, walletAddress } of inputTokens) {
    const same = merged.find((one) => isAddressEqual(one.token, token) && one.from === walletAddress);
    if (same) same.amount += amount;
    else merged.push({ token, amount, from: walletAddress });
  }
  return merged.filter(({ amount }) => amount > 0n);
}

const names = (input: Hex, address?: Address) => !!address && input.toLowerCase().includes(lower(address).slice(2));

const isSameMove = (one: Moved, other: Moved) =>
  one.amount === other.amount &&
  isAddressEqual(one.token, other.token) &&
  lower(one.from ?? "") === lower(other.from ?? "") &&
  // Without a receiver it can be anything.
  (!one.to || !other.to || isAddressEqual(one.to, other.to));

const sendsOf = (runId: string, stepId: string) =>
  everySend().filter((send) => send.runId === runId && send.stepIds.includes(stepId));

/** When a step was asked for first. Undefined when it never was, as far as anybody knows. */
function firstAskedAt({ attempt, earlierTries = [] }: TransactionStep, sends: OpenSend[]): number | undefined {
  const starts = [...sends.map(({ askedAt }) => askedAt), ...earlierTries.map(({ at }) => at)];
  if (attempt) starts.push(attempt.startedAt);
  return starts.length > 0 ? Math.min(...starts) : undefined;
}

/** What a step moves, each with its transaction when the chain has it. */
async function findOnChain(
  step: TransactionStep,
  state: ConsolidationState,
  own: OpenSend[],
): Promise<(Moved & { transfer?: FoundTransfer })[]> {
  const { chainId } = step;
  const askedAt = firstAskedAt(step, own) ?? state.createdAt;
  const { stepIds } = ownerOf(step, state);
  const isWallet = step.execution === undefined;
  // Exactly what the wallet was asked for, when all of that was noted.
  const contents = own.flatMap(({ content, isOver }) => (content && !isOver ? content : []));
  const isKnown = isWallet && own.length > 0 && !isIncomplete() && own.every((send) => send.content !== undefined);

  const found: (Moved & { transfer?: FoundTransfer })[] = [];
  const taken = new Set<string>();
  for (const move of movedBy(step, state)) {
    const { token, amount, from, gasFor } = move;
    if ((amount === 0n && !gasFor) || (isNative(token) && !from)) {
      found.push(move);
      continue;
    }
    const keyOf = ({ hash }: FoundTransfer) =>
      isNative(token) && isWallet ? hash : `${hash}:${lower(token)}:${amount}`;
    const rivals = rivalsOf(step, state, move, askedAt, contents);
    // Theirs has to be among the ones that are counted.
    const since = Math.min(askedAt, ...rivals) - CLOCK_MARGIN_MS;
    const all = isNative(token)
      ? await findNativeTransfers(
          { chainId, amount: amount || undefined, from: from as Address, since },
          !isWallet,
          (tx) => {
            if (contents.includes(contentOf({ to: tx.to, value: tx.value, data: tx.input }))) return true;
            if (amount > 0n) return !isKnown;
            return tx.to !== null && isAddressEqual(tx.to, GASZIP_DIRECT_DEPOSIT) && names(tx.input, gasFor);
          },
        )
      : await findTokenTransfers({ ...move, chainId, since });
    const free: FoundTransfer[] = [];
    const doubtful: FoundTransfer[] = [];
    for (const transfer of all) {
      // A native payment is a transaction of its own, whatever it was for. A token can leave together with others.
      const key = keyOf(transfer);
      const isOthers = isUsedByOther(step, state, stepIds, transfer.hash, since);
      if (taken.has(key) || isOthers === "yes") continue;
      if (isKnown && from && !isNative(token) && !(await canBeOurs(chainId, from, transfer.hash, contents))) continue;
      (isOthers === "no" ? free : doubtful).push(transfer);
    }
    // Equal ones that nobody can tell apart go to those who asked for them, in that order.
    // What may be of a run that nobody remembers comes last.
    const transfer = [...free, ...doubtful][rivals.length];
    if (transfer) taken.add(keyOf(transfer));
    found.push({ ...move, ...(transfer ? { transfer } : {}) });
  }
  return found;
}

/** Whether a transaction is what this wallet was asked for. Not when it sent something else of the same amount. */
async function canBeOurs(chainId: number, wallet: Address, hash: Hex, contents: Hex[]): Promise<boolean> {
  const { from, to, value, input } = await retryOnRateLimit(() => getPublicClient(chainId).getTransaction({ hash }));
  // A call to the wallet itself, or from somebody else for it, can hold ours.
  if (!isAddressEqual(from, wallet) || (to && isAddressEqual(to, wallet))) return true;
  return contents.includes(contentOf({ to, value, data: input }));
}

/** Whether it did something else already. */
function isUsedByOther(
  { chainId }: TransactionStep,
  { id: runId, plan, results }: ConsolidationState,
  stepIds: string[],
  hash: Hex,
  since: number,
): Counts {
  const isInRun = plan.some(
    ({ id, transactionHash }) =>
      !stepIds.includes(id) &&
      [transactionHash, results[id]?.transactionHash].some((one) => one && lower(one) === lower(hash)),
  );
  return isInRun ? "yes" : countsForAnother({ chainId, hash }, { runId, stepIds, since, isLook: true });
}

/** When others were asked for the same before this one, without anybody knowing what became of them. */
function rivalsOf(
  step: TransactionStep,
  state: ConsolidationState,
  move: Moved,
  askedAt: number,
  contents: Hex[],
): number[] {
  const rivals: number[] = [];
  const add = (at: number | undefined) => {
    if (at !== undefined && at < askedAt && at > askedAt - DROPPED_AFTER_MS) rivals.push(at);
  };
  for (const run of Object.values(getSnapshot())) {
    for (const other of Array.isArray(run?.plan) ? run.plan : []) {
      if ((run.id === state.id && other.id === step.id) || other.chainId !== step.chainId) continue;
      if (other.status === "success") continue;
      const sends = sendsOf(run.id, other.id);
      if (sends.length > 0 && sends.every(({ isOver }) => isOver)) continue;
      const theirs = sends.flatMap(({ content }) => content ?? []);
      // Both were noted, and they are something else.
      if (contents.length > 0 && theirs.length > 0 && !theirs.some((one) => contents.includes(one))) continue;
      if (movedBy(other, run).some((one) => isSameMove(one, move))) add(firstAskedAt(other, sends));
    }
  }
  // Of a run that was deleted only its requests are left.
  const deleted = everySend().filter(
    ({ runId, content, isOver, doneBy }) =>
      !isOver && !doneBy && content !== undefined && contents.includes(content) && getSnapshot()[runId] === undefined,
  );
  for (const runId of new Set(deleted.map((send) => send.runId))) {
    add(Math.min(...deleted.filter((send) => send.runId === runId).map((send) => send.askedAt)));
  }
  return rivals;
}
