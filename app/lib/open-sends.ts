import type { Address, Hex } from "viem";
import { isAddressEqual, keccak256, stringify, stringToHex } from "viem";
import { canReadRecords, findRecord, getSnapshot } from "./consolidation-store";
import type { ConsolidationState, EarlierTry, FoundSend, PaidBefore, StepResult, TransactionStep } from "./types";

/**
 * Remembers every request to a wallet that moves money, until it is certain what became of it. It isn't part of a run:
 * closing one, skipping its step or clearing History forgets nothing, because what was sent can still go through. The
 * rule that judges them is in send-fate.ts, and what a new send does with them in earlier-sends.ts.
 *
 * Each request has one entry, that stays where it is. What it was never gets less; beside that stands what was seen of
 * it and what the person was told. {@link stateOf} works out from those whether it is over, and only {@link isSpent} and
 * `pruneSends` let an entry go.
 */

const STORAGE_KEY = "octocash:sends";

export interface Payment {
  recipient: Address;
  token: Address;
  amount: string;
}

export interface OpenSend {
  id: string;
  runId: string;
  stepIds: string[];
  chainId: number;
  /** The wallet that was asked. */
  wallet: Address;
  /** Whose tokens it spends: that wallet, or a Safe. */
  holder: Address;
  tokens: Address[];
  askedAt: number;
  /** The wallet's number for it: the one asked for, until the chain shows which one it got. */
  nonce?: number;
  isNonceSeen?: true;
  /** The wallet may have given it another one than we asked for, so that this one is used proves nothing. */
  isNonceUnsure?: true;
  /** The network refused it, and named the nonce that we asked for. */
  isNonceRefused?: true;
  hashes: Hex[];
  /** What was bid for it, so that a replacement can bid more. */
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  /** Recognises it on chain under another hash. Absent when it comes from a run of an earlier version. */
  content?: Hex;
  /** Which of several calls of its step it is (see paid-calls.ts). Absent when the step pays with one. */
  part?: string;
  isSmart?: true;
  bundleId?: string;
  /** The request of a Safe that it executes. `isAnyNumber`: it stays valid after that number is used. */
  safe?: { address: Address; number: number; safeTxHash: Hex; isAnyNumber: boolean };
  /**
   * Not something our wallet sent, but a payment that was posted for the other owners of the Safe, who can execute it.
   */
  payment?: Payment;
  /** Whom it pays, and what, when our own wallet sent it. An equal one can come from another wallet. */
  pays?: Payment;
  /** The same for another step of a Safe. */
  isPosted?: true;
  /**
   * The number of such a request was used. If that is undone it can be executed after all, and then it wasn't among the
   * waiting ones that the person saw.
   */
  wasUsed?: true;
  /** Its receipt says that it worked, while its step goes on. With what that receipt was of, as far as it is known. */
  confirmed?: Partial<Mined>;
  /**
   * The transaction that finished its step, in the block where it was then. For one that lost its nonce it is the
   * transaction that took that: when its block is undone, both can go through. `isMissing`: somebody looked, and it
   * wasn't in that block any more. `isFinal`: that block can't be undone any more.
   */
  doneBy?: DoneBy;
  /** Its step was done by `doneBy`, at another nonce, so this one can still go through. */
  isBeside?: true;
  /** For a request of several steps that was posted: those that are done. */
  doneSteps?: string[];
  /** The record of its run is stored as done, or was done when it was deleted. Without that a reload forgets it. */
  isRunDone?: true;
  /**
   * Only for what may have been sent: the transaction that finished its step. When this very wallet sent that one,
   * there never was another.
   */
  unlessSentAs?: Hex;
  /** Nothing shows that it was ever sent: an earlier version kept no trace of some, and this may be one. */
  isGuess?: true;
  /** A run has to ask about this guess, at once or after another question. So it stays until somebody answered. */
  isDue?: true;
  /** It did nothing and never can. What has its hash isn't an equal one's. */
  isOver?: true;
  /** Its step pays more after it. So when this one worked and the step still stopped, that was about the rest. */
  hasMore?: true;
  /**
   * Where the person went on, knowing that this can go through as well: "run:step", or a run in earlier versions. Once
   * it went through, the runs that were told. Anything else asks again.
   */
  acceptedBy?: string[];
  /** When the person saw that it went through. Runs from after that were planned without its money. */
  toldAt?: number;
  /** The block that it was in then. In another one it had been undone meanwhile, and its money was back. */
  toldBlock?: Hex;
  /** The transaction that the person heard of. Two requests can turn out to be the same one. */
  toldHash?: Hex;
  /** It went through in a block that can't be undone. */
  isLanded?: true;
  /** The block that it went through in. */
  landedBlock?: Hex;
}

/** A transaction in its block. Without `block` nobody read it, and without `blockHash` the node didn't say it. */
export interface Mined {
  hash: Hex;
  block?: number;
  blockHash?: Hex;
}

/** `at`: when its step was noted as done. Without a known block, one from clearly later shows that it was mined again. */
type DoneBy = Mined & { isMissing?: true; isFinal?: true; at?: number };

/** Whether both are known, and the same. One that isn't known proves nothing. */
export const isSameBlock = (one: Hex | undefined, other: Hex | undefined): boolean =>
  one !== undefined && one === other;

/** Whether what finished its step is still in the block where it was then. */
export const isInBlockOfStep = ({ doneBy }: OpenSend, blockHash: Hex | undefined): boolean =>
  // If its block was never known and it was missing since, nothing shows that it is the same one now.
  doneBy?.blockHash === undefined ? !doneBy?.isMissing : isSameBlock(doneBy.blockHash, blockHash);

/** Posted for the other owners of a Safe: nothing that our wallet sent. */
export const isPosted = ({ payment, isPosted }: OpenSend): boolean => payment !== undefined || isPosted === true;

/**
 * What shows that something went through. A plain transaction is known by its hash. One that executes requests of a Safe
 * can execute several, so there the request counts, also when another transaction executes it after a block is undone.
 */
export interface Proof {
  chainId: number;
  hash: Hex;
  safeTxHash?: Hex;
  /** All the requests of the Safe that this transaction executed, when that could be read. */
  executed?: Hex[];
  /** Our own wallet was asked for it too, so it can be what that sent. */
  isAsked?: true;
}

/** When a nonce was asked for, and which. */
export interface Asked {
  nonce: number;
  askedAt: number;
}

/** Claims without a chain are from before they said which request it was. `at` is when it was noted. */
type Claim = Pick<Proof, "hash" | "safeTxHash"> & { chainId?: number; owner: string; asked?: Asked; at?: number };

interface Stored {
  sends: OpenSend[];
  /**
   * Wallets that gave a transaction another nonce than we asked for: there we can't replace anything. That a wallet did
   * use the nonce we asked for shows nothing: one that forgot what waits there picks the same nonce itself.
   */
  ownNonces: string[];
  /** Steps of runs from earlier versions that are in `sends` already. */
  imported: string[];
  /** What turned out to be one of these sends, with its run and step. An equal one can't have it too. */
  claims: Claim[];
  /** A part was damaged, and the person hasn't been asked about that yet. */
  isIncomplete?: true;
  /** When the person went on after that. What was noted before it can be missing. */
  lostAt?: number;
}

const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isList = <T>(value: unknown, isOne: (one: unknown) => one is T): value is T[] =>
  Array.isArray(value) && value.every(isOne);
const isMined = (value: unknown): boolean => {
  const mined = value as Mined | null;
  return isText(mined?.hash) && isMaybe(mined?.block, isNumber) && isMaybe(mined?.blockHash, isText);
};
const isMaybe = (value: unknown, isOne: (one: unknown) => boolean) => value === undefined || isOne(value);

function isSend(value: unknown): value is OpenSend {
  const send = value as OpenSend | null;
  if (typeof send !== "object" || send === null) return false;
  const texts = [send.id, send.runId, send.wallet, send.holder];
  return (
    texts.every(isText) &&
    [send.chainId, send.askedAt].every(isNumber) &&
    [send.stepIds, send.tokens, send.hashes].every((one) => isList(one, isText)) &&
    [send.nonce, send.toldAt].every((one) => isMaybe(one, isNumber)) &&
    [
      send.content,
      send.bundleId,
      send.toldBlock,
      send.toldHash,
      send.landedBlock,
      send.maxFeePerGas,
      send.maxPriorityFeePerGas,
    ].every((one) => isMaybe(one, isText)) &&
    isMaybe(send.doneBy, (one) => isMined(one) && isMaybe((one as DoneBy).at, isNumber)) &&
    isMaybe(send.confirmed, (one) => {
      const { hash, block, blockHash } = (one ?? {}) as Partial<Mined>;
      return isMaybe(hash, isText) && isMaybe(block, isNumber) && isMaybe(blockHash, isText);
    }) &&
    [send.acceptedBy, send.doneSteps].every((one) => isMaybe(one, (list) => isList(list, isText))) &&
    isMaybe(send.safe, (one) => {
      const safe = one as OpenSend["safe"];
      return isText(safe?.address) && isNumber(safe?.number) && isText(safe?.safeTxHash);
    }) &&
    [send.payment, send.pays].every((one) =>
      isMaybe(one, (value) => {
        const payment = value as Payment | null;
        return isText(payment?.recipient) && isText(payment?.token) && isText(payment?.amount);
      }),
    )
  );
}
const isClaim = (value: unknown): value is Claim => {
  const claim = value as Claim | null;
  return isText(claim?.hash) && isText(claim?.owner) && isMaybe(claim?.chainId, isNumber);
};

/** How commits before this one kept the same: what was finished in a list of its own, and what was seen as flags. */
type OldSend = OpenSend & {
  isReopened?: true;
  wasMissing?: true;
  doneAs?: Hex;
  isConfirmed?: true;
  confirmedAs?: Mined;
};
const isOldClaim = (claim: Claim & { isUndone?: true }) => claim.isUndone === true;
/** What was executed was undone since, so it only says that this transaction was its own, and not that request. */
const fromOldClaim = ({ chainId, hash, owner, asked, at }: Claim): Claim => ({ chainId, hash, owner, asked, at });

/** To the safe side: where it can't be told whether a reload would know that the run is done, its record has to say it. */
function fromOld(old: OldSend, isFinished: boolean): OpenSend {
  const { isReopened, wasMissing, doneAs, isConfirmed, confirmedAs, ...send } = old;
  const by: DoneBy | undefined = send.doneBy ?? (doneAs && { hash: doneAs });
  const wasOpen = !isFinished && !isReopened;
  // Told that it is in another block now: it isn't in the one of its step.
  const isMissing = isReopened || wasMissing;
  return {
    ...send,
    ...((isConfirmed || confirmedAs) && !isReopened ? { confirmed: confirmedAs ?? {} } : {}),
    ...(by ? { doneBy: isMissing ? { ...by, isMissing: true as const } : by } : {}),
    ...(by && wasOpen && doneAs ? { isBeside: true as const } : {}),
    ...(isFinished ? { doneSteps: send.stepIds } : {}),
    ...(isFinished || (wasOpen && doneAs) ? { isRunDone: true as const } : {}),
  };
}
const isOld = (send: OldSend) =>
  Boolean(send.isReopened || send.wasMissing || send.doneAs || send.isConfirmed || send.confirmedAs);

/**
 * One request of a Safe can be noted per step: so did an earlier version, and records of runs have it per step. As two
 * entries the first that went through would look like another's to the second.
 */
function mergeSame(sends: OpenSend[]): OpenSend[] {
  const keyOf = (send: OpenSend) =>
    send.safe &&
    [send.runId, send.safe.safeTxHash, send.nonce, send.askedAt, isPosted(send), send.part, ...send.hashes].join();
  const merged = new Map<string | symbol, OpenSend>();
  const union = <T>(...lists: (T[] | undefined)[]) => [...new Set(lists.flatMap((list) => list ?? []))];
  for (const send of sends) {
    const key = keyOf(send) ?? Symbol();
    const first = merged.get(key);
    // Two tries of one step are two entries, unless they are the very same one.
    const isOther = first && first.id !== send.id && first.stepIds.some((id) => send.stepIds.includes(id));
    if (!first || isOther) {
      merged.set(first ? Symbol() : key, send);
      continue;
    }
    const acceptedBy = union(first.acceptedBy, send.acceptedBy);
    merged.set(key, {
      ...send,
      ...first,
      stepIds: union(first.stepIds, send.stepIds),
      tokens: union(first.tokens, send.tokens),
      ...(acceptedBy.length > 0 ? { acceptedBy } : {}),
    });
  }
  return [...merged.values()];
}

/** Whether a run says that what it sent was noted here. A step that is done has no attempt any more. */
const isListedStep = (step: TransactionStep | undefined): boolean =>
  step?.attempt?.isListed === true || (step?.status === "success" && step.isListed === true);
const isListedIn = (state: ConsolidationState): boolean =>
  (Array.isArray(state?.plan) &&
    state.plan.some(
      (step) => isListedStep(step) || (step?.earlierTries ?? []).some((one) => one?.isListed === true),
    )) ||
  Object.values(state?.metadata?.smart?.bundles ?? {}).some((bundle) => bundle?.isListed === true) ||
  (state?.payment?.earlierTries ?? []).some((one) => one?.isListed === true);

const NOTHING: Stored = { sends: [], ownNonces: [], imported: [], claims: [] };

/** Commits before this one noted it per wallet app, as "app|address". */
const withoutApp = (wallet: string) => wallet.slice(wallet.lastIndexOf("|") + 1);

/** What is stored. Nothing there isn't the same as something that can't be read: then a part of it is missing. */
function readStored(): Stored {
  let value: unknown;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    // Gone while History isn't: then all of it is missing.
    if (raw === null) {
      return Object.values(getSnapshot()).some(isListedIn) ? { ...NOTHING, isIncomplete: true } : NOTHING;
    }
    value = JSON.parse(raw);
  } catch (error) {
    console.warn("[sends] what was sent before can't be read", error);
    return { ...NOTHING, isIncomplete: true };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ...NOTHING, isIncomplete: true };
  const stored = value as Partial<Stored> & { finished?: unknown };
  let isWhole = stored.isIncomplete === undefined;
  const list = <T>(found: unknown, isOne: (one: unknown) => one is T): T[] => {
    if (found === undefined) return []; // from before there was such a list
    const good = Array.isArray(found) ? found.filter(isOne) : [];
    if (!Array.isArray(found) || good.length < found.length) isWhole = false;
    return good;
  };
  const read = {
    sends: [
      ...mergeSame(list(stored.sends, isSend).map((send) => (isOld(send) ? fromOld(send, false) : send))),
      ...list(stored.finished, isSend).map((send) => fromOld(send, true)),
    ],
    ownNonces: list(stored.ownNonces, isText).map(withoutApp),
    imported: list(stored.imported, isText),
    claims: list(stored.claims, isClaim).map((claim) => (isOldClaim(claim) ? fromOldClaim(claim) : claim)),
    ...(isNumber(stored.lostAt) ? { lostAt: stored.lostAt } : {}),
  };
  return isWhole ? read : { ...read, isIncomplete: true };
}

type Change = (stored: Stored) => Stored;
/** Changes that couldn't be stored. They count in this tab, and nothing goes out before they are (see `isAllStored`). */
let unsaved: Change[] = [];

/** What is stored, or will be with the next change that fits. */
const read = (): Stored => unsaved.reduce((stored, update) => update(stored), readStored());

/** Whether it went through, or lost its nonce to what did. `isRunDone` says whether all its steps are done. */
const isFinished = (send: OpenSend): boolean => send.doneBy !== undefined && !send.isBeside;

const hasDone = (state: ConsolidationState | undefined, stepIds: string[]) =>
  state !== undefined && stepIds.every((id) => state.results?.[id]?.status === "success");
/**
 * Whether who opens the page now sees that its step is done. When that couldn't be stored, only this tab does. Another
 * tab can have stored since that it isn't, such as when it was skipped there: then the page says that.
 */
export const isKnownDone = ({ isRunDone, runId, stepIds }: OpenSend): boolean => {
  const record = findRecord(getSnapshot(), runId);
  const saysNot = record !== undefined && !stepIds.some((id) => hasDone(record, [id]));
  return hasDone(record, stepIds) || (isRunDone === true && !saysNot);
};

/**
 * - `over`: it did nothing and never can
 * - `done`: it finished its step, or lost its nonce to what did. Its block can still be undone (see send-gate.ts).
 * - `open`: it can still go through, or somebody has to hear that it did
 */
export function stateOf(send: OpenSend): "over" | "done" | "open" {
  if (send.isOver) return "over";
  if (!isFinished(send) || send.doneBy?.isMissing) return "open";
  return isKnownDone(send) ? "done" : "open";
}

/** Nothing can happen to it any more. */
const isSettled = (send: OpenSend): boolean =>
  send.isOver === true ||
  (isFinished(send) &&
    !send.doneBy?.isMissing &&
    send.doneBy?.isFinal === true &&
    send.isRunDone === true &&
    isKnownDone(send));

/**
 * It finished its step, that was undone, and now it never comes back. Its run and the claims still name it as what did
 * it, and only this says that it didn't.
 */
const isLost = (send: OpenSend): boolean => send.isOver === true && isFinished(send) && send.doneBy?.isMissing === true;

/**
 * Whether it certainly has the nonce that we asked for, so that something else there means that it is over. That takes
 * proof: a wallet can have used another one, for something of its own that no node showed.
 */
export const surelyHasNonce = ({ isNonceSeen, isNonceRefused }: Partial<OpenSend>): boolean =>
  isNonceSeen === true || isNonceRefused === true;

/**
 * Whether the network undid what finished this step, as far as somebody looked. `open`: it can still go through.
 * `lost`: something else took its place. Undefined when it is done.
 */
export function undoneIn(runId: string, stepId: string): "open" | "lost" | undefined {
  // Read for every step that is shown, and there is hardly ever one.
  if (unsaved.length === 0 && !rawNow()?.includes('"isMissing":true')) return undefined;
  const stored = read();
  const own = stored.sends.filter((send) => send.runId === runId && send.stepIds.includes(stepId));
  const isBack = (send: OpenSend) =>
    !send.isOver && ((isFinished(send) && !send.doneBy?.isMissing) || send.toldHash !== undefined);
  // Another one of ours is in a block at its nonce.
  const isTaken = (send: OpenSend) =>
    !isPosted(send) &&
    surelyHasNonce(send) &&
    stored.sends.some(
      (one) =>
        one.id !== send.id &&
        one.chainId === send.chainId &&
        one.nonce !== undefined &&
        one.nonce === send.nonce &&
        isAddressEqual(one.wallet, send.wallet) &&
        surelyHasNonce(one) &&
        isBack(one) &&
        !one.isBeside,
    );
  const parts = [...new Set(own.map(({ part }) => part))].map((part) => {
    const same = own.filter((send) => send.part === part);
    if (same.some(isBack) || !same.some((send) => isFinished(send) && send.doneBy?.isMissing)) return undefined;
    return same.every((send) => send.isOver || isTaken(send)) ? ("lost" as const) : ("open" as const);
  });
  if (parts.length > 0 && parts.every((part) => part === "lost")) return "lost";
  return parts.some((part) => part !== undefined) ? "open" : undefined;
}

/**
 * How long everything is kept at least. Far longer than a node can be behind, or a plan can stay open in a tab without
 * being saved: both could make something look newer than it is.
 */
const KEEP_MS = 30 * 86_400_000;

/** Longer than any network takes before a block counts for good. */
export const RECENT_MS = 86_400_000;

/** One that may never have been sent is asked about once. When no run had to for a day, it is forgotten. */
export const isGuessOver = ({ isGuess, isDue, askedAt, acceptedBy = [] }: OpenSend): boolean =>
  isGuess === true && (acceptedBy.length > 0 || (!isDue && askedAt < Date.now() - RECENT_MS));

/**
 * The only reason to let an entry go, beside those of `pruneSends`. What went through for good stays for a month, and as
 * long as something open is from before it: an equal request has to hear that it wasn't its own.
 */
const isSpent = (send: OpenSend, sends: OpenSend[]): boolean => {
  if (!isSettled(send) || isLost(send)) return false;
  if (send.isOver && send.hashes.length === 0) return true;
  if (!(send.askedAt < Date.now() - KEEP_MS) || sends.some((other) => canTake(send, other))) return false;
  return !isPayment(send) || !isAwaited(send);
};

/**
 * A payment also stays while a run that was planned before it was done can go on: there it has to be asked about.
 * Without a time, for every run that can go on. A run that can't be read may be one.
 */
function isAwaited(send: OpenSend): boolean {
  if (!canReadRecords()) return true;
  const at = doneTimeOf(send) ?? Number.POSITIVE_INFINITY;
  return Object.entries(getSnapshot()).some(
    ([id, state]) =>
      id !== send.runId &&
      state?.status !== "completed" &&
      state?.status !== "partial" &&
      !((state?.createdAt ?? 0) > at),
  );
}

/** Whom it pays, as it says or as its run says. */
const isPayment = ({ payment, pays, runId, stepIds }: OpenSend): boolean =>
  (payment ?? pays) !== undefined ||
  findRecord(getSnapshot(), runId)?.plan.some(
    (step) => step && stepIds.includes(step.id) && step.exactAmount !== undefined,
  ) === true;

/** When its step was done, on this clock: as noted with it, or by its run. Undefined when neither tells. */
export const doneTimeOf = ({ doneBy, runId, stepIds }: OpenSend): number | undefined => {
  if (doneBy?.at !== undefined) return doneBy.at;
  const plan = findRecord(getSnapshot(), runId)?.plan ?? [];
  const times = stepIds
    .map((id) => plan.find((step) => step?.id === id))
    .map((step) => (step?.status === "success" ? step.executedAt : undefined));
  return times.length > 0 && times.every((at) => at !== undefined) ? Math.max(...(times as number[])) : undefined;
};

/** Whether `other` is still open, and could take what `send` did for its own when `send` isn't there to tell. */
const canTake = (send: OpenSend, other: OpenSend) =>
  !isSettled(other) && (isEqual(send, other) || !(other.askedAt > send.askedAt));

const tidy = (stored: Stored): Stored => ({
  ...stored,
  sends: stored.sends.filter((send) => !isSpent(send, stored.sends)),
});

function store(value: Stored): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(tidy(value)));
    unsaved = [];
    return true;
  } catch (error) {
    console.warn("[sends] couldn't save what is being sent", error);
    return false;
  }
}

/** False when it couldn't be stored. Then this tab keeps it, and stores it with the next change that fits. */
function change(update: Change): boolean {
  const before = read();
  if (stringify(update(before)) === stringify(before)) return isAllStored();
  if (store(update(read()))) return true;
  unsaved.push(update);
  return false;
}

/** Gives what puts all of this back as it is now. */
export function backUpSends(): () => void {
  const raw = localStorage.getItem(STORAGE_KEY);
  const kept = [...unsaved];
  const before = readStored();
  return () => {
    unsaved = kept;
    try {
      if (raw === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, raw);
    } catch (error) {
      // Another tab took the room. Then this tab keeps it, and sends nothing until it is stored.
      console.warn("[sends] couldn't put back what was sent before", error);
      unsaved = [() => before, ...kept];
    }
  };
}

/** Tries once more to store what couldn't be. While that fails nothing may go out: a reload would forget it. */
export const isAllStored = (): boolean => unsaved.length === 0 || store(read());

/** Whether what these runs sent is stored, whatever still waits for room. */
export function isStoredFor(runIds: string[]): boolean {
  const isOf = (send: OpenSend) => runIds.includes(send.runId);
  const own = ({ sends, claims }: Stored) =>
    stringify([sends.filter(isOf), claims.filter(({ owner }) => runIds.some((id) => owner.startsWith(`${id}:`)))]);
  return isAllStored() || own(readStored()) === own(read());
}

/** For tests: another tab, or this one after a reload. */
export const forgetUnsavedSends = () => {
  unsaved = [];
  seenBlocks.clear();
  approvedAt.clear();
};

/** For tests: the other tab. Puts aside what only this one knows, and gives what brings it back. */
export const leaveTab = () => {
  const [kept, blocks] = [unsaved, [...seenBlocks]];
  forgetUnsavedSends();
  return () => {
    unsaved = kept;
    seenBlocks.clear();
    for (const [hash, mined] of blocks) seenBlocks.set(hash, mined);
  };
};

/** Everything that is known, also what is over. */
export const everySend = (): OpenSend[] => read().sends;
/** Everything that went through or still can. */
export const allSends = (): OpenSend[] => everySend().filter((send) => !send.isOver);
export const openSends = (): OpenSend[] => allSends().filter((send) => stateOf(send) === "open");

/** Whether a part of this memory was damaged, and nobody was asked yet what may be missing. */
export const isIncomplete = (): boolean => read().isIncomplete === true;
/** Stores that, for when nothing else shows it any more. Storage that can't be read keeps nothing, and loses nothing. */
export const keepIncomplete = (): boolean => !canReadSends() || store({ ...read(), isIncomplete: true });
/** False when the browser doesn't let this site read what it stored. Then nothing can be stored either. */
export function canReadSends(): boolean {
  try {
    localStorage.getItem(STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
const rawNow = (): string | null => {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null; // storage that can't be read
  }
};
/**
 * The person knows, and goes on. That is about what is damaged now: while it can't be stored this tab keeps it, and
 * something else can be damaged after that.
 */
export function acceptIncomplete(): boolean {
  const damaged = rawNow();
  return change((stored) => {
    if (stored.isIncomplete && rawNow() !== damaged) return stored;
    const { isIncomplete: _, ...whole } = stored;
    return { ...whole, lostAt: Date.now() };
  });
}

/** Before a run says that what it sends is noted here: from then on it counts as damage when this is gone. */
export const startList = (): boolean => rawNow() !== null || store(read());

let count = 0;
/** Saves a request before the wallet gets it. Null when that failed: then it must not be asked. */
export function addSend(send: Omit<OpenSend, "id">): string | null {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${count++}`;
  const stored = read();
  return store({ ...stored, sends: [...stored.sends, { ...send, id }] }) ? id : null;
}

export function updateSends(ids: string[], update: (send: OpenSend) => OpenSend): boolean {
  return change((stored) => ({
    ...stored,
    sends: stored.sends.map((send) => (ids.includes(send.id) ? update(send) : send)),
  }));
}

/** The same calls, or the same request of a Safe: what one of them did can look like the other's. */
const isEqual = (one: OpenSend, other: OpenSend) =>
  one.id !== other.id &&
  ((one.content !== undefined && one.content === other.content) ||
    (one.safe !== undefined && one.safe.safeTxHash === other.safe?.safeTxHash));

/**
 * These did nothing and never can. `hash`: the transaction that showed it. An equal one that is still open keeps hearing
 * that those transactions weren't its own.
 */
export function retireSends(isOver: (send: OpenSend) => boolean, hash?: Hex): void {
  const ids = allSends().flatMap((send) => (isOver(send) ? [send.id] : []));
  if (ids.length === 0) return;
  updateSends(ids, (send) => ({
    ...send,
    isOver: true,
    hashes: [...new Set([...send.hashes, ...(hash ? [hash] : [])])],
  }));
}

/** `sends` are the ones that the question named. `forget`: they aren't in the wallet, so nobody has to ask again. */
export interface GoOnAnyway {
  sends: string[];
  forget?: boolean;
  /** The question was whether this one may take their place, not whether both may go through. */
  isReplacing?: boolean;
  /** The question was about a damaged memory. */
  isIncomplete?: boolean;
  /** The question said that these paid the same already. */
  paidBefore?: PaidBefore[];
  /** The question said that these went through after all. */
  landed?: FoundSend[];
  /** What the step itself sent before, when the person chose to send it again whatever becomes of those. */
  sendAgain?: string[];
}

/** In `acceptedBy`: the person knows that this step takes its place. That isn't knowing that both can go through. */
export const replacingKey = (runId: string, stepId: string) => `${runId}:${stepId}:replaces`;

/** In `acceptedBy`: the page of this run named it as the same payment, and the person went on from that. */
const PAID = ":paid";
export const paidKey = (runId: string) => `${runId}${PAID}`;
/** The same, and they closed the run. That is no yes to paying: without room the closed run can be gone after a reload. */
const closedKey = (runId: string) => `${runId}:closed${PAID}`;

/** The person goes on with `stepId`, knowing that these can go through too, or with `isReplacing` that they won't. */
export function acceptSends(
  ids: string[],
  runId: string,
  stepId: string | undefined,
  isReplacing: boolean | undefined = false,
): void {
  if (ids.length === 0 || stepId === undefined) return;
  const owner = isReplacing ? replacingKey(runId, stepId) : `${runId}:${stepId}`;
  updateSends(ids, (send) => ({ ...send, acceptedBy: [...(send.acceptedBy ?? []), owner] }));
}

/** The person says that these aren't in the wallet. Only what never got a hash or an id: the rest can be looked up. */
export function forgetSends(ids: string[]): void {
  const isUntraceable = (send: OpenSend) => send.hashes.length === 0 && send.bundleId === undefined && !isPosted(send);
  retireSends((send) => ids.includes(send.id) && isUntraceable(send));
}

/**
 * The person was told, in this run, that these went through. The run itself only goes on after they chose that
 * (`isAnswered`). Runs that are planned after they saw it were made without that money, so those needn't say it again.
 * Not for the same payment: before the answer only what their own runs say about them follows from it, and the answer
 * counts in this run only. Any other run that would pay the same asks again, whatever this one said about it.
 */
export function noteHeard(runId: string, found: FoundSend[], isAnswered = false, isClosed = false): void {
  const answers = (isPaid: boolean) => (isClosed ? [closedKey(runId)] : [runId, ...(isPaid ? [paidKey(runId)] : [])]);
  for (const { id, hash, blockHash, isLanded, paid } of found) {
    if (paid && !isAnswered) {
      updateSends([id], (send) => ({ ...send, toldHash: hash, ...(blockHash ? { toldBlock: blockHash } : {}) }));
      continue;
    }
    updateSends([id], (send) => ({
      ...send,
      toldAt: send.toldAt !== undefined && isSameBlock(send.toldBlock, blockHash) ? send.toldAt : Date.now(),
      toldBlock: blockHash,
      toldHash: hash,
      ...(isAnswered ? { acceptedBy: [...new Set([...(send.acceptedBy ?? []), ...answers(paid !== undefined)])] } : {}),
      ...(isLanded ? { isLanded: true as const, landedBlock: blockHash } : {}),
    }));
  }
}

/** What these steps sent that can still go through, as far as anybody knows. */
export const openOf = (runId: string, stepIds: string[]): OpenSend[] =>
  openSends().filter((send) => send.runId === runId && send.stepIds.some((id) => stepIds.includes(id)));

/** Whether one of these can still go through, as far as was seen. One that isn't known here any more counts as such. */
export const mayTryLand = (tries: EarlierTry[] = []): boolean =>
  tries.some(
    ({ sends = [] }) => sends.length === 0 || sends.some((id) => !everySend().find((send) => send.id === id)?.isOver),
  );

/** Whether a wallet was asked anything for these steps from then on. What came from a record is older, and has its name. */
export const wasAskedSince = (runId: string, stepIds: string[], at: number): boolean =>
  everySend().some(
    (send) =>
      send.runId === runId &&
      send.askedAt >= at &&
      !(send.id.startsWith(`${runId}:`) && !isPosted(send)) &&
      send.stepIds.some((id) => stepIds.includes(id)),
  );

type Owner = Pick<OpenSend, "runId" | "stepIds">;
const isOwnerOf = ({ runId, stepIds }: Owner, owner: string) => stepIds.some((id) => owner === `${runId}:${id}`);

/** Whether the thing that a proof shows is this one's, another's, or can't be told apart. */
export type Counts = "no" | "yes" | "unsure";
export const anyCounts = (all: Counts[]): Counts =>
  all.includes("yes") ? "yes" : all.includes("unsure") ? "unsure" : "no";

const sameHash = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

/**
 * Whether `proof` is what something else names as its own: with these hashes, and for a Safe these versions of its
 * request. `isDone` when that went through, and isn't only what it was sent with.
 */
export function isSameAs(
  proof: Proof,
  other: { chainIds: (number | undefined)[]; hashes: (string | undefined)[]; requests?: Hex[]; isDone?: boolean },
): Counts {
  const { chainId, hash, safeTxHash, executed } = proof;
  if (!other.chainIds.some((one) => one === undefined || one === chainId)) return "no";
  const isRequest = (one: Hex) => (other.requests ?? []).some((request) => sameHash(request, one));
  const isNamed = other.hashes.some((one) => sameHash(one, hash));
  // A request is executed once, so another transaction means that theirs is gone. It can be what we sent.
  if (safeTxHash && other.isDone && isRequest(safeTxHash)) return !isNamed && proof.isAsked ? "unsure" : "yes";
  if (!isNamed) return "no";
  // A plain transaction, or one that executed nothing else: then its hash says it all.
  if (!safeTxHash || executed?.length === 1 || isRequest(safeTxHash)) return "yes";
  // Theirs was executed beside ours. Otherwise it isn't known which one they had.
  return executed?.some(isRequest) ? "no" : "unsure";
}

/** Whether what finished a step is gone again. Asked of the transaction, whatever steps or requests it was for. */
export const isUndone = (chainId: number | undefined, hash: string | undefined): boolean => {
  const by = everySend().filter(
    (send) => isFinished(send) && send.chainId === chainId && sameHash(send.doneBy?.hash, hash ?? ""),
  );
  // Once the person heard that it went through again, it did.
  return by.length > 0 && by.every(({ doneBy, toldHash }) => doneBy?.isMissing && !sameHash(toldHash, hash ?? ""));
};

/** Whether `proof` already counts for another send. Not known for something from before the claims were lost. */
export const isClaimedByOther = (proof: Proof, owner: Owner, since: number): Counts => {
  const { sends, claims, lostAt, isIncomplete: isLost } = read();
  const ofOthers = claims.filter((claim) => !isOwnerOf(owner, claim.owner));
  const isOther = ({ runId, stepIds }: OpenSend) => !stepIds.some((id) => isOwnerOf(owner, `${runId}:${id}`));
  const requestOf = (safeTxHash: Hex | undefined) => (safeTxHash ? { requests: [safeTxHash] } : {});
  return anyCounts([
    isLost || (lostAt !== undefined && since <= lostAt) ? "unsure" : "no",
    ...ofOthers.map(({ chainId, hash, safeTxHash }) =>
      isSameAs(proof, {
        chainIds: [chainId],
        hashes: [hash],
        isDone: !isUndone(chainId, hash),
        ...requestOf(safeTxHash),
      }),
    ),
    ...sends.filter(isOther).map(({ chainId, hashes, safe, doneBy, isBeside, isOver }) =>
      isSameAs(proof, {
        chainIds: [chainId],
        hashes: isBeside ? hashes : [...hashes, doneBy?.hash],
        isDone: doneBy !== undefined && !isBeside && !doneBy.isMissing,
        // What is over executed nothing.
        ...(isOver ? {} : requestOf(safe?.safeTxHash)),
      }),
    ),
  ]);
};

export function claimProof(
  { chainId, hash, safeTxHash }: Proof,
  { runId, stepIds: [stepId] }: Owner,
  asked?: Asked,
): boolean {
  if (stepId === undefined) return true;
  const owner = `${runId}:${stepId}`;
  const isThere = (one: Claim) =>
    one.chainId === chainId && one.hash === hash && one.safeTxHash === safeTxHash && one.owner === owner;
  if (read().claims.some(isThere)) return true;
  const claim: Claim = {
    chainId,
    hash,
    ...(safeTxHash ? { safeTxHash } : {}),
    owner,
    ...(asked ? { asked } : {}),
    at: Date.now(),
  };
  return change((stored) => ({ ...stored, claims: [...stored.claims, claim] }));
}

/** What was asked for when one of ours with this hash was sent, as far as anything here tells. */
export const claimedAs = (chainId: number, hash: Hex): Asked | undefined => {
  const isThis = (send: OpenSend) =>
    send.chainId === chainId && send.nonce !== undefined && send.hashes.some((one) => sameHash(one, hash));
  const own = everySend().find(isThis);
  if (own) return askedOf(own);
  return read().claims.find((claim) => claim.asked && claim.chainId === chainId && sameHash(claim.hash, hash))?.asked;
};

export const askedOf = ({ nonce, askedAt }: OpenSend): Asked | undefined =>
  nonce === undefined ? undefined : { nonce, askedAt };

/** The blocks where this tab saw something go through, and when. After an undo it can be in another one. */
const seenBlocks = new Map<string, { mined: Mined; at: number }[]>();

/** Nodes can be a block or two behind the one that gave a receipt. Longer than that, the block can have been undone. */
const LATE_MS = 60_000;
/** The nonces that approvals from this tab had, with when their receipt came. What moves money is in the list. */
const approvedAt = new Map<string, { nonce: number; at: number }>();
const keyOfNonce = (chainId: number, wallet: Address) => `${chainId}:${wallet.toLowerCase()}`;

export const noteApproved = (chainId: number, wallet: Address, nonce: number): void =>
  void approvedAt.set(keyOfNonce(chainId, wallet), { nonce, at: Date.now() });

/** The next nonce, also when the node that gave `nonce` doesn't know the last approval yet. */
export function afterApproval(chainId: number, wallet: Address, nonce: number): number {
  const last = approvedAt.get(keyOfNonce(chainId, wallet));
  return !last || Date.now() - last.at > LATE_MS ? nonce : Math.max(nonce, last.nonce + 1);
}

/** Remembers the block of a transaction that went through, for when its step is done. */
export function noteBlock(hash: Hex, receipt: { blockNumber?: bigint; blockHash?: Hex } | undefined): void {
  if (receipt?.blockNumber === undefined) return;
  const key = hash.toLowerCase();
  const seen = seenBlocks.get(key) ?? [];
  if (isSameBlock(seen.at(-1)?.mined.blockHash, receipt.blockHash)) return;
  seenBlocks.set(key, [...seen, { mined: minedAs(hash, receipt), at: Date.now() }]);
}
export const minedAs = (
  hash: Hex,
  { blockNumber, blockHash }: { blockNumber?: bigint; blockHash?: Hex } = {},
): Mined => ({
  hash,
  ...(blockNumber === undefined ? {} : { block: Number(blockNumber) }),
  ...(blockHash ? { blockHash } : {}),
});

/** Says that a step is done, so that the record of its run isn't taken for one of an earlier version. */
const doneKey = (runId: string, stepId: string) => `${runId}:${stepId}:done`;

/**
 * A step is done by `hash`. That closes what it sent, except what can still go through at another nonce of the wallet.
 * For a Safe `safeTxHash` was executed, which happens once. With `isAnyNumber` our wallet can have sent the same calls
 * for a later number too, so then only the posted request is over. `isStored`: the run is stored as done. `isLate`: this
 * comes from such a record, so what was seen of its block since then stands. `at`: when its step was noted as done.
 */
export function closeSends(
  runId: string,
  stepId: string,
  hash: string | undefined,
  safeTxHash?: Hex,
  isAnyNumber = false,
  isStored = true,
  isLate = false,
  at?: number,
): void {
  // Only needed while its block isn't known.
  const dated = (mined: Mined): DoneBy => (mined.blockHash || at === undefined ? mined : { ...mined, at });
  change((stored) => {
    const key = doneKey(runId, stepId);
    const own = stored.sends.filter((send) => send.runId === runId && send.stepIds.includes(stepId) && !send.isOver);
    const doneBy = closing(stored, own, hash, safeTxHash, isAnyNumber, at);
    const by = hash === undefined ? undefined : minedNow(hash as Hex, at);
    const close = (send: OpenSend): OpenSend => {
      if (!own.includes(send)) return send;
      const doneSteps = [...new Set([...(send.doneSteps ?? []), stepId])];
      const hasAll = !isPosted(send) || send.stepIds.every((id) => doneSteps.includes(id));
      const noted = {
        ...send,
        ...(isPosted(send) ? { doneSteps } : {}),
        ...(isStored && hasAll ? { isRunDone: true as const } : {}),
      };
      if (send.doneBy && isLate) return noted;
      const winner = doneBy.get(send.id);
      const isSame =
        !send.isBeside && send.doneBy && !send.doneBy.isMissing && sameHash(winner?.hash, send.doneBy.hash);
      if (isSame && (send.doneBy?.blockHash || !winner?.blockHash)) return noted;
      if (winner) return { ...noted, isBeside: undefined, doneBy: dated(winner) };
      if (!by || (send.doneBy && !send.isBeside)) return noted;
      return { ...noted, isBeside: true, doneBy: dated(by) };
    };
    return {
      ...stored,
      sends: stored.sends.map(close),
      // With nothing here to close, an import still has to add it: an earlier version sent it.
      imported: stored.imported.includes(key) || own.length === 0 ? stored.imported : [...stored.imported, key],
    };
  });
}

/** With the block that it was seen in by `until`. A later one isn't what did a step that was done by then. */
const minedNow = (hash: Hex, until = Number.POSITIVE_INFINITY): Mined =>
  (seenBlocks.get(hash.toLowerCase()) ?? []).filter(({ at }) => at <= until).at(-1)?.mined ?? minedAs(hash);

/** The blocks of what this step sent and of `hash`, as far as they are known. */
export function blocksOf(runId: string, stepId: string, hash: string | undefined): StepResult["minedIn"] {
  const own = allSends().filter((send) => send.runId === runId && send.stepIds.includes(stepId));
  const hashes = [hash, ...own.flatMap((send) => [...send.hashes, send.confirmed?.hash])];
  const found = [
    ...own.map(({ confirmed }) => confirmed),
    ...hashes.map((one) => (one ? minedNow(one as Hex) : undefined)),
  ];
  const blocks = new Map<string, NonNullable<StepResult["minedIn"]>[number]>();
  // What was seen last counts.
  for (const one of found) {
    if (!one?.hash || !one.blockHash) continue;
    const { hash: mined, block, blockHash } = one;
    blocks.set(mined.toLowerCase(), { hash: mined, ...(block === undefined ? {} : { block }), blockHash });
  }
  return blocks.size > 0 ? [...blocks.values()] : undefined;
}

/** What a step sent (`own`) that is over now that it is done, each with the transaction that shows it. */
function closing(
  now: Stored,
  own: OpenSend[],
  hash: string | undefined,
  safeTxHash: Hex | undefined,
  isAnyNumber: boolean,
  at: number | undefined,
): Map<string, Mined> {
  // With its sender's mark it is good at a later number too, also when another owner signs and executes the request now.
  const mayGoLater = (send: OpenSend) => (isAnyNumber || send.safe?.isAnyNumber === true) && !isPosted(send);
  const done = own.filter(
    (send) =>
      (send.confirmed && !send.doneBy?.isMissing) ||
      send.hashes.some((one) => one === hash) ||
      (safeTxHash !== undefined && send.safe?.safeTxHash === safeTxHash && !mayGoLater(send)),
  );
  // Only one of two at the same nonce can land. That takes proof that this one is there: its wallet can have put it
  // elsewhere, and then it can go through too.
  const mayBeThere = ({ wallet, isNonceUnsure }: OpenSend) => !isNonceUnsure && !isChoosing(now, wallet);
  /** The one that went through, for itself and for what lost its nonce to it. */
  const winnerOf = (send: OpenSend) =>
    done.find(({ id }) => id === send.id) ??
    done.find(
      (one) =>
        one.nonce !== undefined &&
        one.nonce === send.nonce &&
        isAddressEqual(one.wallet, send.wallet) && // two owners of a Safe each have a nonce 5
        surelyHasNonce(send) &&
        (surelyHasNonce(one) || mayBeThere(one)),
    );
  return new Map(
    own.flatMap((send): [string, Mined][] => {
      const winner = winnerOf(send);
      if (!winner) return [];
      const { confirmed, hashes } = winner;
      const mined = confirmed?.hash ?? hashes.find((one) => one === hash) ?? (hash as Hex | undefined);
      if (mined === undefined) return [];
      return [[send.id, confirmed?.blockHash ? { ...confirmed, hash: mined } : minedNow(mined, at)]];
    }),
  );
}

/**
 * Whether what shows that one is still done shows it for the other too: the same transaction finished both. One
 * transaction can execute several requests of a Safe, and leave one of them out when it is mined again, so there it also
 * has to be the same request. The requests of one step count as one, because only one of them can have finished it.
 */
export const isDoneWith = (one: OpenSend, other: OpenSend): boolean => {
  if (one.chainId !== other.chainId || !one.doneBy || !sameHash(one.doneBy.hash, other.doneBy?.hash ?? ""))
    return false;
  if (!one.safe || !other.safe) return !one.safe && !other.safe;
  const isSameStep = one.runId === other.runId && one.stepIds.some((id) => other.stepIds.includes(id));
  return sameHash(one.safe.safeTxHash, other.safe.safeTxHash) || isSameStep;
};

/**
 * What a look at the transaction that finished `looked` showed. `missing`: it isn't in the block where it was then, or
 * it didn't execute this request there, so this can go through again. Otherwise it is there, and `isFinal` when that
 * can't change.
 */
export function observe(looked: OpenSend, seen: "missing" | (Mined & { isFinal?: boolean })): void {
  const hash = looked.doneBy?.hash;
  if (!hash) return;
  const note = (send: OpenSend): OpenSend => {
    const isThis = isFinished(send) && isDoneWith(looked, send);
    // What was said to be in another block since is looked up with everything else that is open.
    if (!isThis || !send.doneBy || send.isOver || (send.doneBy.isMissing && send.toldHash)) return send;
    if (seen === "missing") return { ...send, doneBy: { ...send.doneBy, isMissing: true } };
    if (!isInBlockOfStep(send, seen.blockHash)) return send;
    const { isFinal, block, blockHash } = seen;
    return { ...send, doneBy: { ...minedAs(hash), block, blockHash, ...(isFinal ? { isFinal: true as const } : {}) } };
  };
  change((stored) => ({ ...stored, sends: stored.sends.map(note) }));
}

/**
 * These runs go from History, and this tab shows their steps as done. From then on only this can tell that. False when
 * it couldn't be stored: then nothing is noted, and they have to stay.
 */
export function noteRunsDone(records: ConsolidationState[]): boolean {
  const isDone = (send: OpenSend) =>
    send.doneBy !== undefined && records.some((state) => state.id === send.runId && hasDone(state, send.stepIds));
  const stored = read();
  if (!stored.sends.some((send) => isDone(send) && !send.isRunDone)) return true;
  return store({
    ...stored,
    sends: stored.sends.map((send) => (isDone(send) ? { ...send, isRunDone: true } : send)),
  });
}

/** Adds what finished a step and isn't in the list: somebody else sent it, or an earlier version did. */
export function addFinished(send: OpenSend & { doneBy: DoneBy }, key?: string): boolean {
  const { sends, imported } = read();
  if ((key !== undefined && imported.includes(key)) || sends.some(({ id }) => id === send.id)) return true;
  const { at } = send.doneBy;
  // Its run can have kept the block.
  const by = send.doneBy.blockHash ? send.doneBy : minedNow(send.doneBy.hash, at);
  const doneBy = by.blockHash || at === undefined ? by : { ...by, at };
  const added = { ...send, doneBy, doneSteps: send.stepIds };
  return change((stored) => ({
    ...stored,
    sends: [...stored.sends, added],
    imported: key === undefined ? stored.imported : [...stored.imported, key],
  }));
}

/** Something that the record of a run tells. */
export interface Found {
  /** Says which request it is, whatever its place in the record. */
  key: string;
  /** Other names of the same request. */
  also?: string[];
  send: Omit<OpenSend, "id">;
  /** The key that a part of it was noted with before. */
  replaces?: string;
  /** The entry that has it already, and lacks its hashes. */
  into?: string;
}

function withFound(stored: Stored, found: Found[], isRebuild: boolean): Stored {
  const before = isRebuild ? stored.sends.map(({ id }) => id) : stored.imported;
  const fresh = found.filter(
    ({ key, send, into }, index) =>
      into !== undefined ||
      (!before.includes(key) &&
        // The steps of a batch each have the same request in their record.
        !found.slice(0, index).some((one) => one.key === key && stringify(one.send) === stringify(send))),
  );
  if (fresh.length === 0) return stored;
  const isReplaced = ({ id }: OpenSend) => fresh.some(({ replaces }) => replaces === id);
  // What was seen of the part holds for the whole. Who heard of it hears it once more: that was about less.
  const seenOf = (key: string | undefined) => {
    const { wasUsed, doneBy, doneSteps } = stored.sends.find(({ id }) => id === key) ?? {};
    return {
      ...(wasUsed ? { wasUsed } : {}),
      ...(doneBy ? { doneBy } : {}),
      ...(doneSteps ? { doneSteps } : {}),
    };
  };
  let sends = stored.sends.filter((send) => !isReplaced(send));
  for (const { key, send, replaces, into } of fresh) {
    if (into !== undefined) {
      const add = (one: OpenSend) => ({ ...one, hashes: [...new Set([...one.hashes, ...send.hashes])] });
      sends = sends.map((one) => (one.id === into ? add(one) : one));
      continue;
    }
    // Two different ones with one key are still two.
    let id = key;
    for (let n = 2; sends.some((one) => one.id === id); n++) id = `${key}#${n}`;
    sends.push({ ...send, id, ...(replaces === undefined ? {} : seenOf(replaces)) });
  }
  const keys = fresh.flatMap(({ key, also = [] }) => [key, ...also]);
  return { ...stored, sends: mergeSame(sends), imported: [...new Set([...stored.imported, ...keys])] };
}

/**
 * Adds what is only in the records of runs, once per key. With `isRebuild` the list was damaged, so that something was
 * noted before doesn't count: only that it is there. False when it couldn't be stored: see `change`.
 */
export function importSends(found: Found[], isRebuild = false): boolean {
  if (stringify(withFound(read(), found, isRebuild)) === stringify(read())) return true;
  return change((stored) => withFound(stored, found, isRebuild));
}

/**
 * Forgets what can't matter any more. `runs` are the saved ones, `isOpen` when they can still go on.
 * - Something that went through for good is kept for runs that were planned before the person heard that.
 * - What finished a step, was undone and never comes back stays while its run does.
 * - What finished a step stays until its block was seen to be final (`isSpent`), or for a month: no network undoes that.
 * - A claim is kept while anything else is open. Also something from after it can take the same transaction for its own:
 *   when the block is undone, the same request can be made again at the same number.
 */
export function pruneSends(runs: { id: string; createdAt: number; isOpen: boolean }[]): void {
  const stored = read();
  const old = Date.now() - KEEP_MS;
  // A payment only counts as heard when a page named it as that. What was said about something else is no answer to it.
  const isNamed = ({ payment, pays, acceptedBy = [] }: OpenSend) =>
    (payment ?? pays) === undefined || acceptedBy.some((one) => one.endsWith(PAID));
  const isHeard = ({ isLanded, landedBlock, toldAt, toldBlock, acceptedBy = [] }: OpenSend) =>
    isLanded === true &&
    isSameBlock(landedBlock, toldBlock) &&
    toldAt !== undefined &&
    toldAt < old &&
    !runs.some(({ id, createdAt, isOpen }) => isOpen && !(createdAt > toldAt) && !acceptedBy.includes(id));
  const isTakeable = (send: OpenSend) => stored.sends.some((other) => other.id !== send.id && canTake(send, other));
  const isGone = (send: OpenSend) =>
    send.askedAt < old &&
    ((isLost(send) && !runs.some(({ id }) => id === send.runId)) ||
      (send.doneBy !== undefined && !runs.some(({ id, isOpen }) => isOpen && id === send.runId)));
  const sends = stored.sends.filter(
    (send) => (!isHeard(send) || !isNamed(send) || isTakeable(send)) && !isGone(send) && !isGuessOver(send),
  );
  const isOld = ({ at, owner }: Claim) =>
    at !== undefined &&
    at < old &&
    !runs.some(({ id, isOpen }) => isOpen && !owner.startsWith(`${id}:`)) &&
    !sends.some((send) => !send.isLanded && !isSettled(send) && !owner.startsWith(`${send.runId}:`));
  const claims = stored.claims.filter((claim) => !isOld(claim));
  const imported = stored.imported.filter(
    (key) => runs.some(({ id }) => key.startsWith(`${id}:`)) || sends.some(({ id }) => id === key),
  );
  const isSame =
    sends.length === stored.sends.length &&
    claims.length === stored.claims.length &&
    imported.length === stored.imported.length;
  if (!isSame) store({ ...stored, sends, claims, imported });
}

const isChoosing = ({ ownNonces }: Stored, wallet: Address): boolean => ownNonces.includes(wallet.toLowerCase());
export const usesOwnNonces = (wallet: Address): boolean => isChoosing(read(), wallet);

export function noteOwnNonces(wallet: Address): void {
  if (usesOwnNonces(wallet)) return;
  change((stored) => ({ ...stored, ownNonces: [...stored.ownNonces, wallet.toLowerCase()] }));
}

/** The same for every transaction with this target, amount and data. */
export function contentOf(call: { to?: Address | null; value?: bigint; data?: Hex }): Hex {
  return keccak256(stringToHex(`${call.to ?? ""}:${call.value ?? 0n}:${call.data ?? "0x"}`.toLowerCase()));
}
