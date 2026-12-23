import type { Account, Address, Chain, Hex, HttpTransport, WalletClient } from "viem";
import { isAddressEqual } from "viem";
import { buildAttemptHooks } from "./attempt-hooks";
import { getSnapshot } from "./consolidation-store";
import { goOnIncomplete, importOldSends, isWorthAsking, same, spends } from "./earlier-sends";
import { RunNotSavedError, SendsUnreadableError, SendUncertainError } from "./errors";
import { FINAL_TIMEOUT_MS, FINAL_TIMEOUT_READY_MS, NotFinalError, whenFinal } from "./finality";
import {
  afterApproval,
  allSends,
  canReadSends,
  type GoOnAnyway,
  isAllStored,
  isIncomplete,
  isPosted,
  noteApproved,
  type OpenSend,
  observe,
  openSends,
  retireSends,
  updateSends,
  usesOwnNonces,
} from "./open-sends";
import { getPublicClient } from "./public-client";
import { mayBePosted } from "./safe";
import type { AttemptHooks, RetryHints, SentCall } from "./send-calls";
import { lookAtFinished, settleSend } from "./send-fate";
import { issuePermission, type Permission } from "./send-permission";
import { isClaim, maySendPartly, movesMoney } from "./step-sends";
import type { ConsolidationState, SafeProposalRecord, TransactionStep } from "./types";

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

/**
 * Whether something of another step still waits at this nonce, as far as we know. Also what finished a step and was undone
 * since. What gets the nonce now would take its place.
 */
const isTaken = (chainId: number, sender: Address, nonce: number, isOwn: (send: OpenSend) => boolean): boolean =>
  finishedAt(chainId, sender, nonce).some((send) => send.doneBy?.isMissing && !isOwn(send)) ||
  openSends().some(
    (send) =>
      !isOwn(send) &&
      send.chainId === chainId &&
      send.nonce === nonce &&
      same(send.wallet, sender) &&
      !isPosted(send) &&
      !send.isSmart,
  );

/**
 * The wallet's next nonce. Undefined while something of another step waits there: the network may not know that one, and
 * the wallet does, so then the wallet chooses, and this goes out after it.
 */
async function nextFree(
  { chainId, sender, nextNonce }: Pick<Way, "chainId" | "sender" | "nextNonce">,
  isOwn: (send: OpenSend) => boolean = () => false,
) {
  const next = await nextNonce?.();
  if (next === undefined) return undefined;
  let nonce = afterApproval(chainId, sender, next);
  while (await isUsedByFinished(chainId, sender, nonce)) nonce++;
  return isTaken(chainId, sender, nonce, isOwn) ? undefined : nonce;
}

/**
 * Whether `way` may go out now, and at which nonce. Settles what this step itself sent before with the one rule for that
 * ({@link settleSend}): it may not do its work twice. What other steps and runs sent is no reason to stop. The wallet
 * sends one after the other, and what the wallet doesn't have any more can't be sent.
 */
async function decide(who: Who, way: Way): Promise<{ nonce: number | undefined; hints?: RetryHints }> {
  assertMemory(who);
  const { state, members, walletClient, counted = [] } = who;
  const { chainId, sender } = way;
  const [step] = members;
  const isOwn = (send: OpenSend) => send.runId === state.id && members.some(({ id }) => send.stepIds.includes(id));
  const isAnotherPart = (send: OpenSend) => send.part !== undefined && way.part !== undefined && send.part !== way.part;
  const takesNonce = way.how === "transaction" || way.how === "signature";
  const canReplace = takesNonce && !usesOwnNonces(sender);

  // What this step sent itself: the payments before this one are done, and this one can't have gone out yet.
  const own: OpenSend[] = [];
  const replaceable: OpenSend[] = [];
  for (const send of allSends().filter(
    (one) => one.chainId === chainId && isOwn(one) && !isPosted(one) && isWorthAsking(one, state.id),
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

  const mine = canReplace ? replaceable.filter((send) => isAddressEqual(send.wallet, sender)) : [];
  const [first] = mine.sort((a, b) => (a.nonce as number) - (b.nonce as number));
  const takes = way.hints?.nonce ?? first?.nonce;
  // Its nonce looked unused, and something that finished shows that it isn't: the node is behind.
  if (takes !== undefined && way.how !== "calls" && (await isUsedByFinished(chainId, sender, takes))) {
    throw new NotFinalError(chainId);
  }
  const nonce = takes ?? (await nextFree(way, isOwn));

  // Two requests for the same number of a Safe exclude each other.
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
  const replaced = mine.filter((send) => send.nonce === nonce);
  if (nonce === undefined || (takes === undefined && replaced.length === 0)) return { nonce };
  return { nonce, hints: bidOver(nonce, replaced, way.hints) };
}

/** Claiming twice gives nothing twice, but a claim takes a nonce too: not that of something that waits. */
async function decideClaim(way: Pick<Way, "chainId" | "sender" | "hints" | "nextNonce">, who?: Who) {
  assertMemory(who);
  return { nonce: way.hints?.nonce ?? (await nextFree(way)), hints: way.hints };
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
 * can go wrong is that it takes the nonce of something that waits. `answer`: what the person said when a part of the
 * memory was damaged.
 */
export function claimGate(answer?: GoOnAnyway): SendGate {
  if (answer?.isIncomplete) goOnIncomplete();
  const assertClaim = (calls: SentCall[]) => {
    if (!isClaim(calls)) throw new Error("Only a claim can go out without a run, nothing was sent");
  };
  return {
    ask: async ({ chainId, from, call, hints: asked, nextNonce }, price) => {
      assertClaim([call]);
      const { nonce, hints } = await decideClaim({ chainId, sender: from, hints: asked, nextNonce });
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
