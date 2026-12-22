import type { Account, Address, Chain, Hex, HttpTransport, WalletClient } from "viem";
import { isAddressEqual } from "viem";
import { getTransactionCount } from "viem/actions";
import { isSmartAccount, toAccountsMap } from "./accounts";
import { buildAttemptHooks } from "./attempt-hooks";
import { getSnapshot } from "./consolidation-store";
import { goOnIncomplete, importOldSends, isWorthAsking, paymentOf, paysSameAs, same, spends } from "./earlier-sends";
import {
  type EarlierKind,
  EarlierSendLandedError,
  EarlierSendOpenError,
  RunNotSavedError,
  SendsUnreadableError,
  SendUncertainError,
  WouldCancelError,
} from "./errors";
import {
  FINAL_TIMEOUT_MS,
  FINAL_TIMEOUT_READY_MS,
  finalBlock,
  isBlockFinal,
  NotFinalError,
  whenFinal,
} from "./finality";
import {
  afterApproval,
  allSends,
  canReadSends,
  doneTimeOf,
  forgetSends,
  type GoOnAnyway,
  isAllStored,
  isDoneWith,
  isInBlockOfStep,
  isIncomplete,
  isKnownDone,
  isPosted,
  isSameBlock,
  minedAs,
  noteApproved,
  type OpenSend,
  observe,
  openSends,
  paidKey,
  replacingKey,
  retireSends,
  stateOf,
  updateSends,
  usesOwnNonces,
} from "./open-sends";
import { getPublicClient } from "./public-client";
import { mayBePosted, readSafeInfo } from "./safe";
import type { AttemptHooks, RetryHints, SentCall } from "./send-calls";
import { blockTime, CLOCK_MARGIN_MS, lookAtFinished, type SendFate, settleSend } from "./send-fate";
import { issuePermission, type Permission } from "./send-permission";
import { isClaim, maySendPartly, movesMoney } from "./step-sends";
import { getChainName } from "./tokens";
import type { ConsolidationState, FoundSend, SafeProposalRecord, TransactionStep } from "./types";

/**
 * The one place that decides whether something may go out. Every function that asks a wallet or the Safe service needs a
 * permission (send-permission.ts), and only the gates made here give one. So a path that forgets to ask can't pay.
 *
 * What was sent before is in open-sends.ts, and what became of it is judged in send-fate.ts.
 */

type Client = WalletClient<HttpTransport, Chain, Account>;

/** One transaction of a normal wallet. `callsAfter`: what the step sends after it. `hints`: the nonce it has to take. */
export interface TransactionRequest {
  chainId: number;
  from: Address;
  call: SentCall;
  callsAfter?: SentCall[];
  hints?: RetryHints;
  /** The wallet's next nonce, undefined when the node can't tell. */
  nextNonce: () => Promise<number | undefined>;
}

export interface CallsRequest {
  chainId: number;
  from: Address;
  calls: SentCall[];
  callsAfter?: SentCall[];
}

/** `isShared`: the other owners get it, so they can execute it. Otherwise the signature only goes into our own transaction. */
export interface SafeRequest {
  kind: "sign" | "post";
  chainId: number;
  wallet: Address;
  safe: Address;
  number: number;
  safeTxHash: Hex;
  isShared: boolean;
  hints?: RetryHints;
}

export interface Going {
  permission: Permission;
  nonce: number | undefined;
  isReplacement: boolean;
}

export interface SendGate extends AttemptHooks {
  /**
   * Asks for the last moment before the wallet. Throws when it may not go out, and waits when the network isn't sure yet.
   * `price` gets the nonce it replaces, sets the fee, and can throw when the wallet can't afford that.
   */
  ask: (request: TransactionRequest, price?: (hints: RetryHints | undefined) => Promise<void>) => Promise<Going>;
  askCalls: (request: CallsRequest) => Promise<Permission>;
  askSafe: (request: SafeRequest) => Promise<Permission>;
}

/** What is asked for, as far as the decision needs it. */
interface Way {
  /** `transaction` takes a nonce of `sender`, so it can replace something. `signature` will, when it is sent. */
  how: "transaction" | "signature" | "calls" | "shared";
  chainId: number;
  sender: Address;
  hints?: RetryHints;
  nextNonce?: () => Promise<number | undefined>;
  /** Which payment of the step it is, or comes before. */
  part?: string;
  /** The network just refused one of ours because its nonce was used. A node that says it is free is behind. */
  wasRefused?: boolean;
  /** The number of the Safe that it can only be executed at. */
  boundTo?: { address: Address; number: number };
}

/** For whom: the steps that go out together. */
interface Who {
  state: ConsolidationState;
  members: TransactionStep[];
  walletClient: Client;
  /** Hashes of this step that the executor found confirmed, and goes on after. */
  counted?: Hex[];
  /** What the steps sent themselves was looked up already, and so was what is done. Gives what couldn't be read. */
  settled?: { unread: string[] };
  onLanded?: (found: { hash: Hex; nonce?: number; isFinalCall: boolean }) => void;
}

/** Before anything is concluded from the memory: the question about damage comes first. */
export function assertWhole(step: TransactionStep): void {
  if (!spends(step)) return;
  // Going on can't help then: nothing can be stored.
  if (!canReadSends()) throw new RunNotSavedError();
  if (isIncomplete()) throw new SendsUnreadableError();
}

/** The memory has to be whole and stored: what isn't known can't be looked up. */
function assertMemory(who?: Who): void {
  const records = { ...getSnapshot(), ...(who ? { [who.state.id]: who.state } : {}) };
  const isRunning = who?.members.map(({ id }) => `${who.state.id}:${id}`);
  if (!canReadSends() || !isAllStored() || !importOldSends(Object.values(records), undefined, isRunning))
    throw new RunNotSavedError();
  if (isIncomplete()) throw new SendsUnreadableError();
}

/** An earlier step of this run, that is done: its next steps go on. */
const isDoneIn = (send: OpenSend, { id, plan }: ConsolidationState): boolean =>
  send.runId === id &&
  send.doneBy !== undefined &&
  !send.isBeside &&
  send.stepIds.every((stepId) => plan.some((one) => one.id === stepId && one.status === "success"));

/** The person was asked about this very send, for this very step. */
const isAccepted = (send: OpenSend, { state, members }: Who): boolean =>
  members.some(({ id }) => send.acceptedBy?.includes(`${state.id}:${id}`)) ||
  // For what went through, and as earlier versions noted it. That the same payment did has to be said in so many words.
  send.acceptedBy?.includes(paysSameAs(send, members[0]) ? paidKey(state.id) : state.id) === true;

/** Or whether this step may take its place. */
const isReplaceable = (send: OpenSend, who: Who): boolean =>
  isAccepted(send, who) ||
  who.members.some(({ id }) => send.acceptedBy?.includes(replacingKey(who.state.id, id)) === true);

/**
 * They were asked the other way round: that run posted its request beside one of this step, and they went on there.
 * `isInstead`: whether the new one takes the place of that one. Beside it, it would be one more than they agreed to.
 */
const isAcceptedThere = (send: OpenSend, { state, members }: Who, isInstead: (own: OpenSend) => boolean): boolean => {
  const own = allSends().filter(
    ({ runId, stepIds }) => runId === state.id && members.some(({ id }) => stepIds.includes(id)),
  );
  const isAgreed = ({ acceptedBy = [] }: OpenSend) =>
    send.stepIds.some((id) => acceptedBy.includes(`${send.runId}:${id}`));
  return isPosted(send) && own.some((one) => isAgreed(one) && isInstead(one));
};

/** Whether the person just chose to send this step again beside `send`. */
const isOwnAccepted = (send: OpenSend, { members }: Who): boolean =>
  members.some(({ sendAgain }) => sendAgain?.includes(send.id));

/** Takes the higher of both fees. 0 when none was saved: the send path takes the higher of this and the current fee. */
function bidOver(nonce: number, sends: OpenSend[], hints?: RetryHints): RetryHints {
  const highest = (fee: "maxFeePerGas" | "maxPriorityFeePerGas") =>
    sends.reduce((most, send) => (BigInt(send[fee] ?? 0) > most ? BigInt(send[fee] ?? 0) : most), hints?.[fee] ?? 0n);
  return { nonce, maxFeePerGas: highest("maxFeePerGas"), maxPriorityFeePerGas: highest("maxPriorityFeePerGas") };
}

const asMissing = (send: OpenSend): OpenSend =>
  send.doneBy ? { ...send, doneBy: { ...send.doneBy, isMissing: true } } : send;

/**
 * Looks whether what finished a step of another run is still there, when it spent the same tokens: the network can undo
 * its last blocks, and then it is open again. That takes its receipt and the last final block, and after that it is
 * forgotten. Nothing is asked about other tokens, or for the next steps of its own run. Gives the ids of those that
 * nobody could tell about: they count as open for this decision.
 */
async function lookAgain({ state, members }: Who, chainId: number, sender: Address): Promise<string[]> {
  const holder = members[0].inputTokens[0]?.walletAddress ?? sender;
  const tokens = members.flatMap((member) => member.inputTokens.map(({ token }) => token));
  const isAbout = (send: OpenSend) =>
    send.runId !== state.id &&
    ((send.chainId === chainId &&
      same(send.holder, holder) &&
      send.tokens.some((token) => tokens.some((other) => same(token, other)))) ||
      paysSameAs(send, members[0]));
  // One that was said to be in another block since is looked up with everything else that is open.
  const canChange = (send: OpenSend) =>
    (stateOf(send) === "done" || (send.doneBy?.isMissing && !send.isBeside && !send.toldHash)) && !send.doneBy?.isFinal;
  const all = allSends().filter((send) => isAbout(send) && canChange(send));
  const final = new Map<number, Promise<bigint>>();
  const readFinal = (network: number) => {
    const known = final.get(network) ?? finalBlock(network);
    final.set(network, known);
    return known;
  };
  const unread: string[] = [];
  const looked: OpenSend[] = [];
  for (const send of all) {
    if (looked.some((one) => isDoneWith(one, send))) continue;
    looked.push(send);
    const { state: found, by } = await lookAtFinished(send, () => readFinal(send.chainId));
    if (found === "unreadable") {
      unread.push(send.id, ...all.filter((one) => isDoneWith(send, one)).map(({ id }) => id));
    } else observe(send, by ? { ...by, isFinal: found === "final" } : "missing");
  }
  return unread;
}

/** Whether a look shows that what did its step was undone. */
const isGone = (send: OpenSend): Promise<boolean> =>
  lookAtFinished(send, async () => 0n).then(
    ({ state }) => state === "gone",
    () => false, // the node is behind
  );

/** A smart wallet can go by what it saw before the network undid that, so the network has to have it too. */
async function isOutdated(send: OpenSend, fate: Extract<SendFate, { kind: "landed" }>): Promise<boolean> {
  if (!send.isSmart || !send.doneBy || send.isBeside) return false;
  // When the wallet says no block, it only has to be there.
  const { state } = await lookAtFinished({ ...send, doneBy: minedAs(fate.hash, fate) }, async () => 0n);
  return state === "gone" || state === "unreadable";
}

/** What finished a step with this nonce of the wallet, also when the network undid it since. */
const finishedAt = (chainId: number, sender: Address, nonce: number): OpenSend[] =>
  allSends().filter(
    (send) =>
      send.chainId === chainId &&
      send.nonce === nonce &&
      same(send.wallet, sender) &&
      !isPosted(send) &&
      !send.isSmart &&
      send.doneBy !== undefined &&
      !send.isBeside,
  );

/**
 * Looks whether what finished a step with this nonce was undone, before anything else gets it. True when it is there:
 * then the node that gave this nonce is behind. Throws `NotFinalError` while a node doesn't have its block or can't be
 * read.
 */
async function isUsedByFinished(chainId: number, sender: Address, nonce: number): Promise<boolean> {
  const looked = new Set<string>();
  for (const send of finishedAt(chainId, sender, nonce)) {
    const { hash, isMissing } = send.doneBy as NonNullable<OpenSend["doneBy"]>;
    if (isMissing || looked.has(hash)) continue;
    looked.add(hash);
    const { state } = await lookAtFinished(send, async () => 0n);
    if (state === "unreadable") throw new NotFinalError(chainId);
    if (state === "gone") {
      observe(send, "missing");
      continue;
    }
    // The wallet can have given it another one than we asked for.
    const found = await getPublicClient(chainId)
      .getTransaction({ hash })
      .catch(() => undefined);
    if (found?.nonce === nonce) return true;
  }
  return false;
}

/** Finished a step, was undone since, and would lose its place to what gets this nonce now. */
const undoneAt = (chainId: number, sender: Address, nonce: number | undefined): OpenSend[] =>
  nonce === undefined ? [] : finishedAt(chainId, sender, nonce).filter(({ doneBy }) => doneBy?.isMissing);

/** The wallet's next nonce. */
async function nextFree({ chainId, sender, nextNonce }: Pick<Way, "chainId" | "sender" | "nextNonce">) {
  const next = await nextNonce?.();
  if (next === undefined) return undefined;
  let nonce = afterApproval(chainId, sender, next);
  while (await isUsedByFinished(chainId, sender, nonce)) nonce++;
  return nonce;
}

/**
 * Whether `way` may go out now, and at which nonce. Settles everything that was sent before and matters for it with the
 * one rule for that ({@link settleSend}). Something with the same tokens that can still go through gets replaced: only
 * one of two at the same nonce can be mined. Where that can't be done, the person decides. Without anything open it asks
 * the network nothing but the next nonce.
 */
async function decide(who: Who, way: Way): Promise<{ nonce: number | undefined; hints?: RetryHints }> {
  assertMemory(who);
  const { state, members, walletClient, counted = [], settled } = who;
  const { chainId, sender } = way;
  const [step] = members;
  const unread = settled?.unread ?? (await lookAgain(who, chainId, sender));
  const holder = step.inputTokens[0]?.walletAddress ?? sender;
  const tokens = members.flatMap((member) => member.inputTokens.map(({ token }) => token));
  const isHere = (send: OpenSend) => send.chainId === chainId;
  const spendsSame = (send: OpenSend) =>
    isHere(send) &&
    same(send.holder, holder) &&
    send.tokens.some((token) => tokens.some((other) => same(token, other)));
  const payment = paymentOf(step);
  // Whichever account pays it, and on whichever network: the person wants it paid once.
  const paysSame = (send: OpenSend) => paysSameAs(send, step);
  // Another swap or bridge of a Safe counts for these by what it spends, and not for a payment.
  const matters = (send: OpenSend) =>
    paysSame(send) || (spendsSame(send) && (!isPosted(send) || (send.isPosted === true && payment === undefined)));
  const isOwn = (send: OpenSend) => send.runId === state.id && members.some(({ id }) => send.stepIds.includes(id));
  // Planned when the person knew that it went through: its money was left out already. That doesn't tell whether they
  // know that it was this very payment, so then it is asked.
  const isPlannedAfter = (send: OpenSend) =>
    !paysSame(send) && send.toldAt !== undefined && state.createdAt > send.toldAt;
  // An earlier step of this run, that worked and went on to its next payment. Where it stopped right after this one,
  // nobody heard that.
  const isSeen = (send: OpenSend) => send.runId === state.id && send.confirmed !== undefined && send.hasMore === true;
  // In another block than the person heard of, it was undone meanwhile. Then its money may have been planned again.
  const isHeard = (send: OpenSend, block: Hex | undefined) =>
    isAccepted(send, who) || ((isPlannedAfter(send) || isSeen(send)) && isSameBlock(send.toldBlock, block));
  const isAnotherPart = (send: OpenSend) => send.part !== undefined && way.part !== undefined && send.part !== way.part;
  const takesNonce = way.how === "transaction" || way.how === "signature";
  const canReplace = takesNonce && !usesOwnNonces(sender);
  const isOpen = (send: OpenSend) => stateOf(send) === "open" || unread.includes(send.id);

  // What this step sent itself: the payments before this one are done, and this one can't have gone out yet.
  const own: OpenSend[] = [];
  const replaceable: OpenSend[] = [];
  for (const send of allSends().filter(
    (one) => !settled && isHere(one) && isOwn(one) && !isPosted(one) && isWorthAsking(one, state.id),
  )) {
    if (send.confirmed && isAnotherPart(send)) continue;
    if (send.hashes.some((hash) => counted.includes(hash))) continue;
    const fate = await settleSend(send, walletClient);
    if (fate.kind === "over") retireSends(({ id }) => id === send.id, fate.hash);
    else if (fate.kind === "landed") {
      // Sped up in the wallet it has another hash than the one that was noted.
      if (isAnotherPart(send) || counted.includes(fate.hash)) continue;
      // Of a step with several payments it isn't always known which one it was. Then the chain tells what is left.
      const isWhole = step.execution !== undefined || send.isSmart || !maySendPartly(step);
      const isFinalCall = send.part === undefined ? isWhole : send.part === "0";
      who.onLanded?.({ hash: fate.hash, nonce: send.nonce, isFinalCall });
      throw new SendUncertainError(`Step ${step.id} went through already, as ${fate.hash}`);
    } else {
      own.push(fate.send);
      if (fate.kind !== "pending") continue;
      if (way.wasRefused) throw new SendUncertainError("The nonce was used, and maybe by this very transaction");
      replaceable.push(fate.send);
      // It waits, so what its receipt said is undone.
      if (send.confirmed || send.doneBy) {
        updateSends([send.id], (stored) => ({ ...asMissing(stored), confirmed: undefined }));
      }
    }
  }

  // An equal payment that another run finished after this one was planned: its money wasn't left out of this run. So it is
  // asked about as one that arrived, also when nobody knows when it was done.
  const isPaidSince = async (send: OpenSend) =>
    send.doneBy !== undefined &&
    paysSame(send) &&
    !isOwn(send) &&
    !isDoneIn(send, state) &&
    !isAccepted(send, who) &&
    ((await doneAt(send)) ?? Number.POSITIVE_INFINITY) >= state.createdAt;
  const paidSince = new Set<string>();
  for (const send of allSends()) {
    if (!isOpen(send) && !send.isBeside && isWorthAsking(send, state.id) && (await isPaidSince(send))) {
      paidSince.add(send.id);
    }
  }
  const relevant = allSends().filter(
    (send) =>
      (isOpen(send) || paidSince.has(send.id)) &&
      isWorthAsking(send, state.id) &&
      !isOwn(send) &&
      !isDoneIn(send, state) &&
      !(send.isLanded && isHeard(send, send.landedBlock ?? send.toldBlock)) &&
      (matters(send) || (isHere(send) && !isPosted(send) && takesNonce && same(send.wallet, sender))),
  );
  const open: OpenSend[] = [];
  const landed: { send: OpenSend; hash: Hex; blockNumber?: bigint; blockHash?: Hex }[] = [];
  let notFinal: NotFinalError | undefined;
  const noteUsed = (send: OpenSend) => {
    if (isPosted(send)) updateSends([send.id], (stored) => ({ ...stored, wasUsed: true }));
  };
  for (const send of relevant) {
    let fate: Awaited<ReturnType<typeof settleSend>>;
    try {
      // What was just looked up again (lookAgain) is still where it did its step.
      fate = paidSince.has(send.id) && !isOpen(send) ? doneAs(send) : await settleSend(send, walletClient);
    } catch (error) {
      // Whether that one comes back makes no difference here.
      if (!(error instanceof NotFinalError)) throw error;
      if (!matters(send)) continue;
      // The others are looked at first: while this waits, what used their number can be undone as well.
      notFinal ??= error;
      noteUsed(send);
      continue;
    }
    if (fate.kind === "landed" && (await isOutdated(send, fate))) fate = { kind: "unknown", send };
    if (fate.kind === "over") retireSends(({ id }) => id === send.id, fate.hash);
    else if (fate.kind === "landed") {
      // Two requests can turn out to be the same transaction. One transaction can also execute several requests of a
      // Safe, and to hear of one of those says nothing about the others.
      const { hash, blockHash } = fate;
      const isSameOne = (one: OpenSend) => one.toldHash === hash && one.safe?.safeTxHash === send.safe?.safeTxHash;
      const isToldToo = allSends().some(
        (one) => isSameOne(one) && (paysSame(one) || !paysSame(send)) && isHeard(one, blockHash),
      );
      const isDoneThen = hash === send.doneBy?.hash && isKnownDone(send) && isInBlockOfStep(send, blockHash);
      const isKnown =
        (isDoneThen && !paidSince.has(send.id) && !(await isPaidSince(send))) || isHeard(send, blockHash) || isToldToo;
      if (matters(send) && !isKnown && !(payment === undefined && (await isFromBefore(send, blockHash, state)))) {
        landed.push({ send, ...fate });
        noteUsed(send);
      } else if (send.toldAt !== undefined && (await isBlockFinal(send.chainId, fate.blockNumber))) {
        updateSends([send.id], (stored) => ({ ...stored, isLanded: true, landedBlock: blockHash }));
      }
    } else {
      // What did its step isn't there any more. That a node can't be read doesn't show that.
      if (send.isBeside && (fate.kind === "pending" || (await isGone(send)))) updateSends([send.id], asMissing);
      open.push(fate.send);
      if (fate.kind === "pending") replaceable.push(fate.send);
    }
  }
  // Another question can come first, and be answered much later.
  const due = open.filter((send) => send.isGuess && !send.isDue && matters(send)).map(({ id }) => id);
  if (due.length > 0) updateSends(due, (stored) => ({ ...stored, isDue: true }));
  if (notFinal) throw notFinal;
  if (landed.length > 0) {
    // Asked in each run that was planned before. It stays in the list: another run may still have to hear it, and until
    // its block is final it can be pending again.
    const found: FoundSend[] = [];
    for (const { send, hash, blockNumber, blockHash } of landed) {
      const isLanded = await isBlockFinal(send.chainId, blockNumber);
      // It isn't in the block where it finished its step any more.
      updateSends([send.id], (stored) => (isInBlockOfStep(stored, blockHash) ? stored : asMissing(stored)));
      const at = paysSame(send) && blockHash ? await blockTime(send.chainId, blockHash) : undefined;
      const entry = { id: send.id, hash, blockHash, isLanded };
      const paid = { ...entry, chainId: send.chainId, from: send.holder, ...(at === undefined ? {} : { at }) };
      found.push(paysSame(send) ? { ...entry, paid } : entry);
    }
    // The page names each that paid the same. It doesn't say what else went through, so that comes after the answer.
    const same = found.filter(({ paid }) => paid);
    throw new EarlierSendLandedError(same.length > 0 ? same : found);
  }

  // Its own nonce first, then that of something with the same tokens. Something with other tokens keeps its nonce.
  const mine = canReplace ? replaceable.filter((send) => isHere(send) && isAddressEqual(send.wallet, sender)) : [];
  const byNonce = (a: OpenSend, b: OpenSend) => (a.nonce as number) - (b.nonce as number);
  const [first] = [
    ...mine.filter(isOwn).sort(byNonce),
    ...mine.filter((send) => !isOwn(send) && spendsSame(send)).sort(byNonce),
  ];
  const takes = way.hints?.nonce ?? first?.nonce;
  // Its nonce looked unused, and something that finished shows that it isn't: the node is behind.
  if (takes !== undefined && way.how !== "calls" && (await isUsedByFinished(chainId, sender, takes))) {
    throw new NotFinalError(chainId);
  }
  const nonce = takes ?? (await nextFree(way));
  const isReplaced = (send: OpenSend) => mine.includes(send) && send.nonce === nonce;

  const isBound = ({ safe, chainId: network }: OpenSend) =>
    safe !== undefined &&
    network === chainId &&
    !safe.isAnyNumber &&
    way.boundTo !== undefined &&
    same(safe.address, way.boundTo.address) &&
    safe.number === way.boundTo.number;
  if (own.some((send) => !isBound(send) && !isOwnAccepted(send, who))) {
    throw new SendUncertainError(`What step ${step.id} sent before can still go through`);
  }
  // Two requests for the same number of a Safe exclude each other.
  const unanswered = open.filter(
    (send) =>
      matters(send) &&
      !(isPosted(send) && isBound(send)) &&
      !isAccepted(send, who) &&
      !isAcceptedThere(send, who, isBound),
  );
  // What was really sent comes first. One that only may exist is asked about after that, so that no answer to another
  // question counts for it.
  const sent = unanswered.filter((send) => !send.isGuess);
  const beside = sent.length > 0 ? sent : unanswered;
  if (beside.length > 0) {
    const kindOf = (send: OpenSend): EarlierKind => {
      if (send.isGuess) return "forgotten";
      if (isPosted(send)) return paysSame(send) ? "payment-in-safe" : "request-in-safe";
      return paysSame(send) ? "payment" : isReplaced(send) ? "replacing" : "tokens";
    };
    const networkOf = (send: OpenSend) => (isHere(send) ? {} : { network: getChainName(send.chainId) });
    throw new EarlierSendOpenError(beside.map((send) => ({ ...send, ...networkOf(send), kind: kindOf(send) })));
  }
  const replaced = mine.filter(isReplaced);
  // Also one that only may have this nonce: its wallet can have chosen another.
  const mayBeHere = (send: OpenSend) =>
    isHere(send) &&
    takesNonce &&
    nonce !== undefined &&
    send.nonce === nonce &&
    !send.isSmart &&
    same(send.wallet, sender);
  const cancelled = open.filter(
    (send) => (isReplaced(send) || mayBeHere(send)) && !isOwn(send) && !matters(send) && !isReplaceable(send, who),
  );
  const undone = undoneAt(chainId, sender, nonce).filter((send) => !isOwn(send) && !isReplaceable(send, who));
  if (undone.length > 0 || cancelled.length > 0) {
    const about = new Map([...undone, ...cancelled].map((send) => [send.id, send]));
    throw new WouldCancelError([...about.values()], undone.length > 0);
  }

  if (nonce === undefined || (takes === undefined && replaced.length === 0)) return { nonce };
  return { nonce, hints: bidOver(nonce, replaced, way.hints) };
}

/**
 * When the step that `send` finished was done: as noted with it or by its run, on this clock. Or by its block, with the
 * margin of another clock. Undefined when nothing tells.
 */
async function doneAt(send: OpenSend): Promise<number | undefined> {
  const at = doneTimeOf(send);
  if (at !== undefined) return at;
  const blockHash = send.doneBy?.blockHash;
  const time = blockHash ? await blockTime(send.chainId, blockHash) : undefined;
  return time === undefined ? undefined : time + CLOCK_MARGIN_MS;
}

/** What finished its step, as the fate of a send that went through. */
const doneAs = ({ doneBy }: OpenSend): SendFate => {
  const { hash, block, blockHash } = doneBy as NonNullable<OpenSend["doneBy"]>;
  return { kind: "landed", hash, ...(block === undefined ? {} : { blockNumber: BigInt(block) }), blockHash };
};

/** The owners of a Safe execute in their own time. What they did before this run was planned is out of its balance. */
async function isFromBefore(send: OpenSend, blockHash: Hex | undefined, state: ConsolidationState): Promise<boolean> {
  if (!send.isPosted || !blockHash) return false;
  const time = await blockTime(send.chainId, blockHash);
  return time !== undefined && time + CLOCK_MARGIN_MS < state.createdAt;
}

/** Claiming twice gives nothing twice, but a claim takes a nonce too: not that of something that waits. */
async function decideClaim(
  way: Pick<Way, "chainId" | "sender" | "hints"> & Partial<Pick<Way, "nextNonce">>,
  who?: Who,
  agreed: string[] = [],
): Promise<{ nonce: number | undefined; hints?: RetryHints }> {
  const nonce = way.hints?.nonce ?? (await nextFree(way));
  assertMemory(who);
  if (nonce === undefined) return { nonce };
  const waiting: OpenSend[] = [];
  for (const send of openSends()) {
    const isThere = send.chainId === way.chainId && same(send.wallet, way.sender) && send.nonce === nonce;
    if (!isThere || isPosted(send) || send.isSmart) continue;
    const fate = await settleSend(send).catch((error): SendFate => {
      // What shows that it is over can be undone, and then it can still go through.
      if (error instanceof NotFinalError) return { kind: "unknown", send };
      throw error;
    });
    // Unknown: its app may have given it another nonce. This one is free, so it can just as well wait here.
    if (fate.kind === "pending" || fate.kind === "unknown") waiting.push(fate.send);
  }
  const undone = undoneAt(way.chainId, way.sender, nonce);
  const isAsked = (send: OpenSend) => !agreed.includes(send.id) && !(who && isReplaceable(send, who));
  const about = new Map([...undone, ...waiting].filter(isAsked).map((send) => [send.id, send]));
  if (about.size > 0) throw new WouldCancelError([...about.values()], undone.some(isAsked));
  const hints = waiting.length > 0 || way.hints ? { hints: bidOver(nonce, waiting, way.hints) } : {};
  return { nonce, ...hints };
}

/** The other owners can still execute a request at another number, unless the chain showed that it is over. */
function assertRequestOver(earlier: SafeProposalRecord | undefined, number: number, step: TransactionStep): void {
  if (!earlier || earlier.safeNonce === number || earlier.outcome || !mayBePosted(earlier)) return;
  if (step.sendAgain) return;
  throw new SendUncertainError(`Safe transaction ${earlier.safeTxHash} may still be executed`);
}

export interface StepGateOptions {
  walletClient: Client;
  save: () => unknown;
  /** The gas deposit it is for. */
  item?: number;
  callKeys?: () => string[] | undefined;
  counted?: () => Hex[];
  onWait?: (chainId: number) => void;
  /** Looks at what can change while the gate waits, such as a quote that expires. A throw sends and saves nothing. */
  assertReady?: () => void;
}

/**
 * The gate for what one step sends, or the batch it is in. Besides giving permission it saves every request before it
 * goes out, and what comes back after that (see `buildAttemptHooks`).
 */
export function stepGate(step: TransactionStep, state: ConsolidationState, options: StepGateOptions): SendGate {
  const { walletClient, save, item, callKeys, onWait = () => {} } = options;
  const { onBeforeSend, ...hooks } = buildAttemptHooks(step, state, save, item, callKeys);
  const batchId = step.execution?.batchId;
  const getRecord = () => (batchId === undefined ? undefined : state.metadata?.safe?.proposals?.[batchId]);
  const requestBefore = step.execution?.via === "safe" ? getRecord() : undefined;
  const who = (): Who => {
    const members = state.plan.filter(
      (one) => one.id !== step.id && batchId !== undefined && one.execution?.batchId === batchId,
    );
    return {
      state,
      members: [step, ...members.filter(({ status }) => status === "executing")],
      walletClient,
      counted: options.counted?.(),
      onLanded: hooks.onFound,
    };
  };
  const partOf = (calls: SentCall[]) => {
    if (item !== undefined) return String(item);
    const count = calls.filter(movesMoney).length;
    return count === 0 ? undefined : String(count - 1);
  };

  /** The last one was an approval that took the nonce of something else, so what comes next waits until that counts. */
  let hasReplaced = false;
  let isRefused = false;
  let approval: Parameters<typeof noteApproved> | undefined;
  const wait = async <T>(look: () => Promise<T>): Promise<T> => {
    try {
      return await whenFinal(look, onWait, hasReplaced ? FINAL_TIMEOUT_MS : FINAL_TIMEOUT_READY_MS);
    } catch (error) {
      // Asking again would be at another nonce, and the first one may be what used this one.
      if (isRefused && error instanceof NotFinalError) {
        throw new SendUncertainError("The nonce was used, and maybe by this transaction");
      }
      throw error;
    }
  };

  return {
    ...hooks,
    onRefused: (refusal) => {
      isRefused = true;
      hooks.onRefused?.(refusal);
    },
    onConfirmed: (confirmed) => {
      if (approval) noteApproved(...approval);
      hooks.onConfirmed?.(confirmed);
    },
    ask: async ({ chainId, from, call, callsAfter = [], hints: asked, nextNonce }, price) => {
      const part = partOf([call, ...callsAfter]);
      const record = getRecord();
      const isExecution = record !== undefined && isAddressEqual(call.to ?? from, record.safeAddress);
      if (isExecution) assertRequestOver(requestBefore, record.safeNonce, step);
      const way: Way = {
        how: "transaction",
        chainId,
        sender: from,
        hints: asked,
        nextNonce,
        part,
        wasRefused: isRefused,
      };
      const { nonce, hints } = await wait(() => (isClaim([call]) ? decideClaim(way, who()) : decide(who(), way)));
      await price?.(hints);
      const isReplacement = hints !== undefined;
      options.assertReady?.();
      onBeforeSend({ nonce, from, calls: [call], part, isReplacement });
      isRefused = false;
      hasReplaced = isReplacement && !movesMoney(call);
      approval = movesMoney(call) || nonce === undefined ? undefined : [chainId, from, nonce];
      return {
        permission: issuePermission({ kind: "transaction", chainId, wallet: from, nonce, calls: [call] }),
        nonce,
        isReplacement,
      };
    },
    askCalls: async ({ chainId, from, calls, callsAfter = [] }) => {
      const part = partOf([...calls, ...callsAfter]);
      if (isClaim(calls)) assertMemory(who());
      else await wait(() => decide(who(), { how: "calls", chainId, sender: from, part }));
      options.assertReady?.();
      onBeforeSend({ from, calls, part });
      return issuePermission({ kind: "calls", chainId, wallet: from, calls });
    },
    askSafe: async ({ kind, chainId, wallet, safe, number, safeTxHash, isShared, hints }) => {
      assertRequestOver(requestBefore, number, step);
      const { execution } = step;
      const sender = (execution?.via === "safe" && execution.executorAddress) || wallet;
      const how = isShared ? "shared" : "signature";
      await wait(() => decide(who(), { how, chainId, sender, hints, boundTo: { address: safe, number } }));
      return issuePermission({ kind, chainId, wallet, safe, number, safeTxHash });
    },
  };
}

/**
 * For claiming from History: only for calls that can't do anything but claim. So nothing has to be saved, and all that
 * can go wrong is that it takes the nonce of something that waits. `answer`: what the person said to the question about
 * that, for this claim only.
 */
export function claimGate(answer?: GoOnAnyway): SendGate {
  if (answer?.forget) forgetSends(answer.sends);
  if (answer?.isIncomplete) goOnIncomplete();
  const assertClaim = (calls: SentCall[]) => {
    if (!isClaim(calls)) throw new Error("Only a claim can go out without a run, nothing was sent");
  };
  return {
    ask: async ({ chainId, from, call, hints: asked, nextNonce }, price) => {
      assertClaim([call]);
      const { nonce, hints } = await decideClaim(
        { chainId, sender: from, hints: asked, nextNonce },
        undefined,
        answer?.sends,
      );
      await price?.(hints);
      return {
        permission: issuePermission({ kind: "transaction", chainId, wallet: from, nonce, calls: [call] }),
        nonce,
        isReplacement: hints !== undefined,
      };
    },
    askCalls: async ({ chainId, from, calls }) => {
      assertClaim(calls);
      return issuePermission({ kind: "calls", chainId, wallet: from, calls });
    },
    askSafe: async () => {
      throw new Error("A claim needs no request of a Safe, nothing was sent");
    },
  };
}

/**
 * The same decision before anything is quoted, so that a question or a long wait comes first. It allows nothing: what
 * goes out is decided again by the gate. What the step itself sent is looked up before this (see `settleEarlierSend`).
 */
export async function lookAhead(
  members: TransactionStep[],
  sender: Address,
  state: ConsolidationState,
  walletClient: Client,
  hints: RetryHints | undefined,
): Promise<void> {
  const [step] = members;
  if (!spends(step)) return;
  const who: Who = { state, members, walletClient };
  assertMemory(who);
  const { chainId, execution } = step;
  const isOther = (send: OpenSend) =>
    (send.chainId === chainId || paysSameAs(send, step)) &&
    !(send.runId === state.id && members.some(({ id }) => send.stepIds.includes(id))) &&
    !isDoneIn(send, state);
  const unread = await lookAgain(who, chainId, sender);
  // An equal payment that may have been done after this run was planned is asked about too (see decide).
  const mayBePaidSince = (send: OpenSend) =>
    send.doneBy !== undefined &&
    paysSameAs(send, step) &&
    !((doneTimeOf(send) ?? Number.POSITIVE_INFINITY) < state.createdAt);
  const isAsked = (send: OpenSend) => stateOf(send) === "open" || unread.includes(send.id) || mayBePaidSince(send);
  if (!allSends().some((send) => isOther(send) && isAsked(send))) return;
  // A request that the other owners have to sign first takes no nonce now, and could be executed besides the old one.
  const isShared =
    execution?.via === "safe" &&
    (await readSafeInfo(chainId, execution.safeAddress).then(
      ({ threshold }) => threshold > 1 && !isSigned(step, state, threshold),
      () => true,
    ));
  const isSmart = isSmartAccount(toAccountsMap(state.accounts), sender);
  // The wallet itself can still be on another network.
  const nextNonce = async () => {
    try {
      return await getTransactionCount(getPublicClient(chainId), { address: sender, blockTag: "pending" });
    } catch {
      return undefined;
    }
  };
  const how = isShared ? "shared" : isSmart ? "calls" : "transaction";
  await decide({ ...who, settled: { unread } }, { how, chainId, sender, hints, nextNonce });
}

/** Whether the step's request has enough signatures, so that going on sends it. */
function isSigned(step: TransactionStep, state: ConsolidationState, threshold: number): boolean {
  const record = state.metadata?.safe?.proposals?.[step.execution?.batchId ?? ""];
  return record !== undefined && record.status !== "superseded" && record.confirmations.length >= threshold;
}
