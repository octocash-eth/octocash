import type { Address, Hex } from "viem";
import { ETH, POL, USDC, WBTC, WETH, XDAI } from "~/data/token-contracts";
import { isSmartAccount, toAccountsMap } from "./accounts";
import { backUpRecords, canReadRecords, findRecord, getSnapshot, storedRecord } from "./consolidation-store";
import type { GasRefuelRecord } from "./gas-refuel";
import {
  acceptIncomplete,
  addFinished,
  allSends,
  backUpSends,
  claimProof,
  closeSends,
  everySend,
  type Found,
  importSends,
  isAllStored,
  isGuessOver,
  isIncomplete,
  isPosted,
  isStoredFor,
  keepIncomplete,
  noteRunsDone,
  type OpenSend,
  pruneSends,
  RECENT_MS,
} from "./open-sends";
import { pays } from "./paid-calls";
import { WAIT_STEPS } from "./run-record";
import { isValidAtAnyNumber, mayBePosted } from "./safe";
import { attemptSender, bundleKey, depositOrder, maySendPartly, type SentEntry } from "./step-sends";
import type {
  AlsoSent,
  ConsolidationState,
  SafeProposalRecord,
  SendCallsBundleRecord,
  StepResult,
  TransactionStep,
} from "./types";

/** Claiming twice gives nothing twice, and a wait sends nothing. */
export const spends = ({ type }: TransactionStep) =>
  !WAIT_STEPS.has(type) && type !== "claim" && type !== "gnosis-claim";

/** Whether a Safe sends it that needs more than one signature. With one, the owner's own wallet just sends it. */
export const hasOtherOwners = ({ execution }: TransactionStep): boolean =>
  execution?.via === "safe" && execution.threshold > 1;

export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whom an exact payment pays, and what. */
export function paymentOf({
  exactAmount,
  outputToken: { token, walletAddress },
}: TransactionStep): OpenSend["payment"] {
  return exactAmount === undefined ? undefined : { recipient: walletAddress, token, amount: exactAmount.toString() };
}

/** What a send pays, also one that was noted before that was kept with it. */
export function paymentBy(send: OpenSend): OpenSend["payment"] {
  const known = send.payment ?? send.pays;
  if (known) return known;
  const { plan } = findRecord(getSnapshot(), send.runId) ?? {};
  if (!Array.isArray(plan)) return undefined;
  const step = plan.find((one) => one && send.stepIds.includes(one.id) && one.exactAmount !== undefined);
  return step && paymentOf(step);
}

const SAME_TOKENS = [USDC, WBTC, ETH, POL, XDAI, WETH];
/**
 * Whether they are the same token, also on two networks: there the app's own lists have to say so. A symbol shows
 * nothing, because anybody can use it. The tokens of one list have the same decimals.
 */
export function isSameToken(chainId: number, token: Address, otherChainId: number, other: Address): boolean {
  if (chainId === otherChainId) return same(token, other);
  return SAME_TOKENS.some((list) => same(list[chainId] ?? "", token) && same(list[otherChainId] ?? "", other));
}

/** The same token on another network. */
const tokenOn = (chainId: number, otherChainId: number, other: Address): Address | undefined =>
  chainId === otherChainId ? other : SAME_TOKENS.find((list) => same(list[otherChainId] ?? "", other))?.[chainId];

/** Whether `send` pays the same to the same as this step, whichever account does, and on whichever network. */
export function paysSameAs(send: OpenSend, step: TransactionStep): boolean {
  const [one, other] = [paymentBy(send), paymentOf(step)];
  return (
    one !== undefined &&
    other !== undefined &&
    same(one.recipient, other.recipient) &&
    one.amount === other.amount &&
    isSameToken(send.chainId, one.token, step.chainId, other.token)
  );
}

/** The steps that go out in one request or bundle with `step`, whatever became of each. */
const batchOf = ({ plan }: ConsolidationState, step: TransactionStep): TransactionStep[] => {
  const batchId = step.execution?.batchId;
  if (batchId === undefined) return [step];
  return plan.filter((one) => one && spends(one) && one.execution?.batchId === batchId);
};
const tokensOf = (steps: TransactionStep[]) => [
  ...new Set(steps.flatMap(({ inputTokens }) => inputTokens.map(({ token }) => token))),
];

/**
 * What the other owners of a Safe got to sign with `step`, and can execute while nobody looks at this run. They execute
 * it as a whole, so it is one entry for all its steps: also for one that was skipped, and until the last one is done.
 */
function postedRequest(state: ConsolidationState, step: TransactionStep, running: string[]): Found | undefined {
  const { execution } = step;
  const record = execution?.via === "safe" ? state.metadata?.safe?.proposals?.[execution.batchId] : undefined;
  if (!spends(step) || !record || record.outcome || !mayBePosted(record)) return undefined;
  const members = batchOf(state, step);
  // The run goes on with this very request.
  if (members.some(({ id }) => running.includes(`${state.id}:${id}`))) return undefined;
  if (members.every(({ status }) => status === "success")) return undefined;
  const key = `${state.id}:${record.safeTxHash}`;
  // It was noted per step before, all with the same key: then some can be missing.
  const keys = members.length === 1 ? { key } : { key: `${key}:all`, replaces: key };
  return { ...keys, send: requestSend(state, members, record) };
}

function requestSend(
  state: ConsolidationState,
  members: TransactionStep[],
  record: SafeProposalRecord,
): Omit<OpenSend, "id"> {
  // Planning sends a payment on its own (see planning.ts). Beside others it would count by its tokens too.
  const payment = members.map(paymentOf).find((one) => one !== undefined);
  const isAlone = members.length === 1;
  const { safeTxHash, safeAddress, safeNonce, executor } = record;
  return {
    runId: state.id,
    stepIds: members.map(({ id }) => id),
    chainId: members[0].chainId,
    wallet: executor,
    holder: safeAddress,
    tokens: tokensOf(members),
    askedAt: state.updatedAt,
    hashes: [],
    ...(payment ? { payment } : {}),
    ...(payment && isAlone ? {} : { isPosted: true as const }),
    // Whoever executes it, it is for this number only.
    safe: { address: safeAddress, number: safeNonce, safeTxHash, isAnyNumber: false },
  };
}

/** `name`: what tells a request without a hash or an id from the others of its step. */
type OldSend = { send: Omit<OpenSend, "id">; name: string };

/**
 * A request of a Safe is executed, maybe by another owner. What our own wallet sent for it can be good at any number,
 * so it can do the same once more. Earlier versions forgot that one with the step.
 */
function besideRequest(
  state: ConsolidationState,
  step: TransactionStep,
  base: Omit<OpenSend, "id">,
  isRebuild: boolean,
): OldSend[] {
  const { execution, executedAt = 0 } = step;
  const record = execution?.via === "safe" ? state.metadata?.safe?.proposals?.[execution.batchId] : undefined;
  const hash = (state.results?.[step.id]?.transactionHash ?? step.transactionHash) as Hex | undefined;
  if (!record || !hash || !isValidAtAnyNumber(record)) return [];
  if (!isRebuild && executedAt < Date.now() - RECENT_MS) return [];
  const isOwn = (one: OpenSend) => one.runId === state.id && one.stepIds.includes(step.id) && !isPosted(one);
  if (everySend().some(isOwn)) return [];
  const { safeAddress: address, safeNonce: number, safeTxHash } = record;
  const safe = { address, number, safeTxHash, isAnyNumber: true };
  return [{ name: "beside", send: { ...base, wallet: record.executor, safe, unlessSentAs: hash } }];
}

/**
 * The last payment before `bundle` in a step that a smart wallet does call by call. The record only has the last bundle,
 * so nothing names that one any more, and the network can still undo it.
 */
function paidBefore(step: TransactionStep, bundle: SendCallsBundleRecord): Partial<OpenSend>[] {
  const { callIndex = 0, callKeys } = bundle;
  if (callIndex === 0) return [];
  if (!callKeys) return maySendPartly(step) ? [{ confirmed: {}, hasMore: true, part: "earlier" }] : [];
  const at = callKeys.slice(0, callIndex).map(pays).lastIndexOf(true);
  return at === -1 ? [] : [{ confirmed: {}, hasMore: true, part: partAt(callKeys, at) }];
}

/** Deposits and claims are counted by their place in the step. */
const partOf = ({ item }: { item?: number }) => (item === undefined ? {} : { part: String(item) });

/** Which payment of its step a call is, as the gate counts them: how many come after it. */
const partAt = (callKeys: string[], at: number): string => String(callKeys.slice(at).filter(pays).length - 1);

/** A part of its step that worked. The step goes on after it, also in a resume. */
function workedAs({ status, transactionHash: hash, callIndex, callKeys }: SendCallsBundleRecord): Partial<OpenSend> {
  if (status !== "confirmed" || callIndex === undefined || !callKeys) return {};
  const part = partAt(callKeys, callIndex);
  return part === "0" ? {} : { confirmed: hash ? { hash } : {}, hasMore: true, part };
}

/** Ends the name of a request that is known to be another one than those with a hash. */
const UNANSWERED = ":unanswered";

/**
 * Earlier versions kept one bundle of a smart wallet per step. When one got no answer and Retry sent another, nothing
 * tells of the first any more. So a step that was done or stopped in the last day can have one more out.
 */
function maybeForgotten(
  state: ConsolidationState,
  step: TransactionStep,
  base: Omit<OpenSend, "id">,
  bundles: (SendCallsBundleRecord | undefined)[],
): OldSend[] {
  const isOfThisVersion = step.isListed || step.attempt?.isListed || bundles.some((bundle) => bundle?.isListed);
  const endedAt = step.status === "success" ? (step.executedAt ?? state.updatedAt) : state.updatedAt;
  const hasSent = bundles.some((bundle) => bundle && !bundle.isApproval);
  if (isOfThisVersion || !hasSent || endedAt < Date.now() - RECENT_MS) return [];
  return [{ name: "forgotten", send: { ...base, askedAt: endedAt, isSmart: true as const, isGuess: true as const } }];
}

/** Whether to ask run `id` about one of those: once (see isGuessOver). Its own run said then that it can't tell. */
export const isWorthAsking = (send: OpenSend, id: string): boolean =>
  !send.isGuess || (send.runId !== id && !isGuessOver(send));

/** What a step of an earlier version may still have out, as far as its record tells. */
function oldSends(state: ConsolidationState, step: TransactionStep, isRebuild: boolean, isRunning: boolean): OldSend[] {
  const { attempt, retryHints, transactionHash, execution } = step;
  const [input] = step.inputTokens;
  if (!input || !spends(step)) return [];
  const wallet = attemptSender(step, state, input.walletAddress);
  const members = batchOf(state, step);
  const base = {
    runId: state.id,
    stepIds: members.map(({ id }) => id),
    chainId: step.chainId,
    wallet,
    holder: input.walletAddress,
    tokens: tokensOf(members),
    askedAt: state.updatedAt,
    hashes: [] as Hex[],
    ...(step.exactAmount === undefined ? {} : { pays: paymentOf(step) }),
  };
  const isSmart = isSmartAccount(toAccountsMap(state.accounts), wallet);
  // "Send again" takes what was sent before out of the step. It can still go through, whatever became of the step.
  const tries = (step.exactAmount === undefined ? step.earlierTries : state.payment?.earlierTries) ?? [];
  const unlisted = tries.filter(({ isListed }) => !isListed || isRebuild);
  // Where this try has to use the nonce of the one before, that is the only place that still tells it.
  const lastNonce = attempt ? attempt.nonce : retryHints?.nonce;
  const before = unlisted.flatMap((one) => {
    const { at, hashes, sameNonce } = one;
    const nonce = one.nonce ?? (sameNonce && one === tries.at(-1) ? lastNonce : undefined);
    const ofTry = {
      ...base,
      // The person chose to send it again after it was asked for.
      askedAt: at - 1,
      ...(isSmart ? { isSmart } : {}),
      ...(nonce === undefined ? {} : { nonce }),
      ...partOf(one),
    };
    // Only what finished the step is no try beside it. A step that failed can still name its first try.
    const result = state.results[step.id];
    const isDone = (result?.status ?? step.status) === "success";
    const done = isDone ? (result?.transactionHash ?? transactionHash) : undefined;
    return hashes.length === 0
      ? [{ name: `again:${at}`, send: ofTry }]
      : hashes
          .filter((hash) => hash !== done)
          .map((hash) => ({ name: `again:${at}`, send: { ...ofTry, hashes: [hash] } }));
  });
  const items = step.type === "gas-topup" ? [...depositOrder(step).keys()] : [0];
  const bundles = items.map((item) => ({ item, bundle: state.metadata?.smart?.bundles?.[bundleKey(step, item)] }));
  const forgotten = () =>
    isSmart
      ? maybeForgotten(
          state,
          step,
          base,
          bundles.map(({ bundle }) => bundle),
        )
      : [];
  if (step.status === "success") {
    const left = (isRebuild ? (state.results?.[step.id]?.alsoSent ?? []) : []).filter(({ hash }) => !hash);
    const beside = left.map(({ hash: _, ...one }, index) => ({
      name: `beside:${index}`,
      send: { ...base, ...one, hashes: one.hashes ?? [], ...(isSmart ? { isSmart } : {}) },
    }));
    return [...before, ...(beside.length > 0 ? beside : besideRequest(state, step, base, isRebuild)), ...forgotten()];
  }
  // Pending too: Retry puts a step back, with what it sent before.
  if (attempt?.isListed && !isRebuild) return before;
  // The first versions saved nothing before they asked the wallet, and no prices. What they left so was maybe sent.
  const isUnclear = step.status === "executing" || step.error?.code === "SEND_UNCERTAIN";
  const mayBeAsked = !isRunning && !state.prices && (!attempt || attempt.isNote === true) && isUnclear;
  if (isSmart) {
    // One that worked did a part of a step that isn't done. One that failed can go through when its block is undone.
    const mayMatter = ({ status, sentAt }: SendCallsBundleRecord) =>
      status === "sent" || isRebuild || sentAt > Date.now() - RECENT_MS;
    const open = bundles.filter(
      ({ bundle }) => bundle && mayMatter(bundle) && !bundle.isApproval && (!bundle.isListed || isRebuild),
    );
    const partly = bundles.flatMap(({ item, bundle }) =>
      bundle && mayMatter({ ...bundle, status: "confirmed" }) && (!bundle.isListed || isRebuild)
        ? paidBefore(step, bundle).map((one) => ({
            name: `before:${item}:${bundle.callIndex}`,
            send: { ...base, isSmart: true as const, ...one },
          }))
        : [],
    );
    // Retry puts another bundle in the place of one that failed, and then only the step still names that one.
    const isOfBundle = bundles.some(({ bundle }) => same(bundle?.transactionHash ?? "", transactionHash ?? ""));
    // The list knows what became of it, unless it was damaged or an earlier version sent this.
    const isNoted =
      step.isListed ||
      bundles.some(({ bundle }) => bundle?.isListed) ||
      everySend().some((one) => one.runId === state.id && one.stepIds.includes(step.id));
    const mayReturn = isRebuild || (!isNoted && state.updatedAt > Date.now() - RECENT_MS);
    return [
      ...before,
      ...partly,
      ...(transactionHash && !isOfBundle && mayReturn
        ? [{ name: "failed", send: { ...base, isSmart: true as const, hashes: [transactionHash as Hex] } }]
        : []),
      // It gives way to the bundle once the wallet answers, so here it never did.
      ...(attempt && !attempt.isNote
        ? [{ name: `asked:${attempt.startedAt}`, send: { ...base, isSmart: true as const } }]
        : []),
      ...(mayBeAsked && open.length === 0 ? [{ name: "asked", send: { ...base, isSmart: true as const } }] : []),
      ...open.map(({ item, bundle }) => ({
        name: `bundle:${item}`,
        send: { ...base, isSmart: true as const, bundleId: bundle?.id, ...(bundle ? workedAs(bundle) : {}) },
      })),
      ...(attempt && !attempt.isNote ? [] : forgotten()),
    ];
  }
  const record = execution?.via === "safe" ? state.metadata?.safe?.proposals?.[execution.batchId] : undefined;
  if (record?.outcome) return before;
  const safe = record && {
    address: record.safeAddress,
    number: record.safeNonce,
    safeTxHash: record.safeTxHash,
    isAnyNumber: isValidAtAnyNumber(record),
  };
  // Also one that failed: its block can be undone. The chain tells, and not this record. The first of two deposits or
  // swaps isn't the last call, and moves money too. An approval is recognised on chain.
  const mayPay = (entry: SentEntry) => entry.isFinalCall || entry.item !== undefined || maySendPartly(step);
  const sent = (attempt?.sent ?? []).filter((entry) => mayPay(entry) && !entry.cancelled);
  const hashes = [...sent.map(({ hash }) => hash), ...(attempt ? [] : [transactionHash as Hex | undefined])].filter(
    (hash): hash is Hex => hash !== undefined,
  );
  const nonce = attempt ? attempt.nonce : retryHints?.nonce;
  // A nonce alone can be that of the try before, for this one to use again: then that is the one that was sent.
  const isOfTryBefore = !attempt && hashes.length === 0 && tries.at(-1)?.sameNonce === true;
  const wasAsked =
    hashes.length > 0 ||
    (mayBeAsked && !record) ||
    (attempt ? attempt.sent.length === 0 || attempt.open === true : nonce !== undefined && !isOfTryBefore);
  const earlier = (attempt?.earlier ?? []).filter((entry) => mayPay(entry) && !entry.cancelled);
  const last = { ...base, hashes, ...(nonce === undefined ? {} : { nonce }), ...(safe ? { safe } : {}) };
  // One more request never got an answer. It was at this nonce, unless the person went past it.
  const { open, mayMiss, unanswered } = attempt ?? {};
  const isOneMore = unanswered === true || ((open || mayMiss) === true && (hashes.length > 0 || !wasAsked));
  const { nonce: _, ...withoutNonce } = last;
  const oneMore = { ...(open || mayMiss ? last : withoutNonce), hashes: [] };
  return [
    ...before,
    // One entry for each request: the wallet can have put one elsewhere, and what shows the nonce of one says nothing
    // about another.
    ...(wasAsked
      ? (hashes.length > 1 ? hashes.map((hash) => [hash]) : [hashes]).map((own) => ({
          name: [attempt?.startedAt, nonce, safe?.safeTxHash].join(":"),
          send: { ...last, hashes: own, ...partOf({ item: sent[0]?.item ?? attempt?.item }) },
        }))
      : []),
    ...(isOneMore ? [{ name: `${attempt?.startedAt}${UNANSWERED}`, send: oneMore }] : []),
    ...earlier.map(({ hash, nonce: own, item }) => ({
      name: "earlier",
      send: { ...base, hashes: [hash], ...(own === undefined ? {} : { nonce: own }), ...partOf({ item }) },
    })),
  ];
}

/**
 * What of these the list lacks. Each has a key that says which request it is, because its place in the record changes.
 * Whatever can't be told to be there already is added: twice costs a question, and never costs money.
 */
function missingOf(found: OldSend[], isRebuild: boolean): Found[] {
  const entries = allSends().filter((one) => !isPosted(one));
  // One entry without a hash or an id stands for one request.
  const used = new Map<string, string>();
  return found.flatMap(({ send, name }): Found[] => {
    const { runId, stepIds, hashes, nonce, bundleId } = send;
    const steps = `${runId}:${stepIds.join("+")}`;
    // Another owner of the Safe can have sent the same at a nonce of its own with the same number.
    const isHere = (one: OpenSend) => one.runId === runId && same(one.wallet, send.wallet);
    const known = entries.filter((one) => isHere(one) && one.stepIds.some((id) => stepIds.includes(id)));
    const isCovered = (isThis: (one: OpenSend) => boolean) => {
      const there = known.filter(isThis);
      return stepIds.every((id) => there.some((one) => one.stepIds.includes(id)));
    };
    const unnamed = `${steps}:asked:${name}`;
    if (hashes.length > 0) {
      const left = hashes.filter((hash) => !isCovered((one) => one.hashes.includes(hash)));
      const [key, ...also] = left.map((hash) => `${steps}:tx:${hash}`);
      if (key === undefined) return [];
      // Taken over before its hash was known. Not one that stands beside this hash.
      const into = known.find(
        (one) =>
          !one.id.endsWith(UNANSWERED) &&
          one.hashes.length === 0 &&
          !one.bundleId &&
          !used.has(one.id) &&
          (one.id === unnamed || (one.id.startsWith(`${runId}:`) && nonce !== undefined && one.nonce === nonce)),
      );
      if (into) used.set(into.id, unnamed);
      const added = { key, also, send: { ...send, hashes: left } };
      return [into ? { ...added, into: into.id } : added];
    }
    if (bundleId !== undefined) {
      return isCovered((one) => one.bundleId === bundleId) ? [] : [{ key: `${steps}:bundle:${bundleId}`, send }];
    }
    const isSameAsk = (one: OpenSend) =>
      one.id === unnamed ||
      (one.nonce === nonce &&
        (nonce !== undefined || (one.hashes.length === 0 && !one.bundleId)) &&
        (used.get(one.id) ?? unnamed) === unnamed);
    // The step keeps the nonce to use next. One that is known there and over isn't asked for again by that.
    const isOver = everySend().some(
      (one) =>
        one.isOver &&
        nonce !== undefined &&
        one.nonce === nonce &&
        isHere(one) &&
        !isPosted(one) &&
        stepIds.every((id) => one.stepIds.includes(id)),
    );
    if (isOver) return [];
    if (isCovered(isSameAsk)) {
      for (const one of known.filter(isSameAsk)) used.set(one.id, unnamed);
      return [];
    }
    return isRebuild && entries.some(({ id }) => id === unnamed) ? [] : [{ key: unnamed, send }];
  });
}

/** Closes what was sent for a step that is done. `isStored` and `isLate`: see closeSends. */
export function closeStepSends(
  state: ConsolidationState,
  { stepId, transactionHash }: StepResult,
  isStored: boolean,
  isLate = false,
): void {
  const step = state.plan.find(({ id }) => id === stepId);
  const request =
    step?.execution?.via === "safe" ? state.metadata?.safe?.proposals?.[step.execution.batchId] : undefined;
  // A sentinel of ours is valid at a later number too, also when somebody else executed the request.
  const isAnyNumber = request !== undefined && isValidAtAnyNumber(request);
  const at = step?.executedAt;
  closeSends(state.id, stepId, transactionHash, request?.safeTxHash, isAnyNumber, isStored, isLate, at);
  if (step && request && transactionHash) {
    // Another run can have the same request, and this one can be cleared from History.
    const { chainId, safeTxHash } = request;
    claimProof({ chainId, hash: transactionHash as Hex, safeTxHash }, { runId: state.id, stepIds: [stepId] });
    // Whoever executed it: if that is undone, the other owners can do it again.
    const isThis = (send: OpenSend) =>
      send.runId === state.id && send.safe?.safeTxHash === safeTxHash && isPosted(send);
    if (mayBePosted(request) && !allSends().some(isThis)) {
      const send = requestSend(state, batchOf(state, step), request);
      addFinished({ ...send, id: `${state.id}:${safeTxHash}:done`, doneBy: { hash: transactionHash as Hex, at } });
    }
  }
}

/** What our wallet sent for a step that is done, besides the transaction that its result names. */
export function alsoSentFor(runId: string, { stepId, transactionHash }: StepResult): AlsoSent[] {
  const named = new Set([transactionHash?.toLowerCase()]);
  return allSends().flatMap((send): AlsoSent[] => {
    const { wallet, hashes, nonce, bundleId, safe, doneBy, isBeside } = send;
    if (send.runId !== runId || !send.stepIds.includes(stepId) || isPosted(send) || send.isOver) return [];
    const ids = { wallet, ...(nonce === undefined ? {} : { nonce }), ...(bundleId ? { bundleId } : {}) };
    if (isBeside || !doneBy) return [{ ...ids, ...(hashes.length > 0 ? { hashes } : {}), ...(safe ? { safe } : {}) }];
    // Several can have lost their nonce to the same one.
    if (named.has(doneBy.hash.toLowerCase())) return [];
    named.add(doneBy.hash.toLowerCase());
    return [{ ...ids, hash: doneBy.hash }];
  });
}

/** The other payments of a step that is done, as far as its record names them. Earlier versions saved only top-ups. */
function otherPayments(state: ConsolidationState, step: TransactionStep, hash: Hex): Hex[] {
  const places = step.type === "gas-topup" ? depositOrder(step) : [];
  const isOfStep = ({ fromChainId, toChainId, toAddress }: GasRefuelRecord) =>
    fromChainId === step.chainId && places.some((one) => one.chainId === toChainId && same(one.address, toAddress));
  const named = [
    ...(state.results?.[step.id]?.alsoSent ?? []).map((one) => one.hash),
    ...(state.metadata?.gasRefuels ?? []).filter(isOfStep).map(({ txHash }) => txHash as Hex),
    ...places.map((_, item) => state.metadata?.smart?.bundles?.[bundleKey(step, item)]?.transactionHash),
  ];
  const left = new Map(named.flatMap((one) => (one && !same(one, hash) ? [[one.toLowerCase(), one] as const] : [])));
  return [...left.values()];
}

/**
 * Earlier versions forgot what they sent once its step was done, also when its block could still be undone. After
 * damage the same is missing from this version. False when it couldn't be stored.
 */
function importFinished(state: ConsolidationState, step: TransactionStep, isRebuild: boolean): boolean {
  const { id: stepId, chainId, execution, executedAt = 0 } = step;
  const hash = (state.results?.[stepId]?.transactionHash ?? step.transactionHash) as Hex | undefined;
  const [input] = step.inputTokens;
  if (step.status !== "success" || !spends(step) || !input || !hash) return true;
  // After damage no other place tells it, however long ago it was.
  if (!isRebuild && executedAt < Date.now() - RECENT_MS) return true;
  const record = execution?.via === "safe" ? state.metadata?.safe?.proposals?.[execution.batchId] : undefined;
  // What our own wallet sent for a request says nothing about the request: the other owners can execute that again.
  const isOfRequest = record !== undefined && mayBePosted(record);
  const known = allSends().filter(
    (send) =>
      send.runId === state.id &&
      send.stepIds.includes(stepId) &&
      (!isOfRequest || (isPosted(send) && send.safe?.safeTxHash === record.safeTxHash)),
  );
  const others = isOfRequest ? [] : otherPayments(state, step, hash);
  // One that can still go through beside what did the step names that one, and isn't it.
  const isNamed = (one: Hex) =>
    known.some(({ hashes, confirmed, doneBy, isBeside }) =>
      [...hashes, confirmed?.hash, isBeside ? undefined : doneBy?.hash].some(
        (other) => other !== undefined && same(other, one),
      ),
    );
  const isThere = (one: Hex) => isNamed(one) || (others.length === 0 && known.some((send) => !send.isBeside));
  // As closeStepSends calls a request. The other key only says that what our own wallet sent was looked at.
  const keyOf = (one: Hex) =>
    `${state.id}:${isOfRequest ? record.safeTxHash : stepId}:done${one === hash ? "" : `:${one}`}`;
  const members = batchOf(state, step);
  const sendOf = (one: Hex): Omit<OpenSend, "id"> => {
    if (isOfRequest) return requestSend(state, members, record);
    const bundles = Object.values(state.metadata?.smart?.bundles ?? {});
    const bundleId = (
      bundles.find(({ transactionHash }) => transactionHash !== undefined && same(transactionHash, one)) ??
      (others.length === 0 ? state.metadata?.smart?.bundles?.[bundleKey(step)] : undefined)
    )?.id;
    return {
      runId: state.id,
      stepIds: [stepId],
      chainId,
      wallet: attemptSender(step, state, input.walletAddress),
      holder: input.walletAddress,
      tokens: tokensOf(members),
      askedAt: executedAt,
      hashes: [one],
      ...(step.exactAmount === undefined ? {} : { pays: paymentOf(step) }),
      ...(execution?.via === "smart" ? { isSmart: true as const, ...(bundleId ? { bundleId } : {}) } : {}),
    };
  };
  let isStored = true;
  for (const one of [hash, ...others]) {
    if (isThere(one)) continue;
    const key = keyOf(one);
    const block = state.results?.[stepId]?.minedIn?.find((mined) => same(mined.hash, one));
    const entry = { ...sendOf(one), id: key, doneBy: block ?? { hash: one, at: executedAt } };
    if (!addFinished(entry, isRebuild ? undefined : key)) isStored = false;
  }
  return isStored;
}

/**
 * The equal payments that the pages of these runs named. They aren't their own, so after damage, with the run that sent
 * one gone from History, only this still tells that it arrived. False when it couldn't be stored.
 */
function importNamed(records: ConsolidationState[]): boolean {
  let isStored = true;
  for (const state of records) {
    for (const step of Array.isArray(state?.plan) ? state.plan : []) {
      try {
        const pays = step.exactAmount === undefined ? undefined : paymentOf(step);
        if (!pays) continue;
        const pages = [step.error, state.results?.[step.id]?.error, state.payment];
        for (const { id, hash, chainId, from, at } of pages.flatMap((page) => page?.paidBefore ?? [])) {
          const isThis = ({ hashes, confirmed, doneBy }: OpenSend) =>
            [...hashes, confirmed?.hash, doneBy?.hash].some((one) => one !== undefined && same(one, hash));
          const token = tokenOn(chainId, step.chainId, pays.token);
          if (!token || allSends().some((send) => isThis(send) && paysSameAs(send, step))) continue;
          const send = {
            // Which run sent it isn't known any more.
            ...{ runId: id, stepIds: [id], chainId, wallet: from, holder: from, tokens: [token] },
            ...{ askedAt: at ?? state.createdAt, hashes: [hash], pays: { ...pays, token } },
          };
          if (!importSends([{ key: `${state.id}:${step.id}:named:${hash}`, send }], true)) isStored = false;
        }
      } catch (error) {
        console.warn(`[sends] can't read what run ${state.id} named`, error);
      }
    }
  }
  return isStored;
}

/** Notes which runs are stored as done by now: when their steps were, that can have failed. */
function closeStored(): void {
  for (const { runId, stepIds, isRunDone } of allSends()) {
    if (isRunDone) continue;
    for (const stepId of stepIds) {
      const isDone = (state: ConsolidationState | undefined) => state?.results?.[stepId]?.status === "success";
      if (!isDone(findRecord(getSnapshot(), runId))) continue;
      const stored = storedRecord(runId);
      if (stored && isDone(stored)) closeStepSends(stored, stored.results[stepId], true, true);
    }
  }
}

/**
 * Takes over what is only in the records of runs: what earlier versions left open, and what was posted for the other
 * owners of a Safe. With `isRebuild` the memory was damaged, so also what should have been there already. `running` are
 * the steps ("run:step") that send now: their own posted request is the one they go on with. False when it couldn't be
 * stored.
 */
export function importOldSends(
  records: ConsolidationState[] = Object.values(getSnapshot()),
  isRebuild = isIncomplete(),
  running: string[] = [],
): boolean {
  closeStored();
  const posted: Found[] = [];
  const old: OldSend[] = [];
  let isStored = true;
  for (const state of records) {
    for (const step of Array.isArray(state?.plan) ? state.plan : []) {
      try {
        const request = postedRequest(state, step, running);
        const sent = oldSends(state, step, isRebuild, running.includes(`${state.id}:${step.id}`));
        if (!importFinished(state, step, isRebuild)) isStored = false;
        if (request) posted.push(request);
        old.push(...sent);
      } catch (error) {
        // A damaged record: History leaves it out as well.
        console.warn(`[sends] can't read what run ${state.id} sent`, error);
      }
    }
  }
  const isImported = importSends([...missingOf(old, isRebuild), ...posted], isRebuild);
  // After the runs that sent them, because those know more.
  const isNamedToo = !isRebuild || importNamed(records);
  return isImported && isNamedToo && (isStored || isAllStored());
}

/** The person knows that some may be missing, and goes on. What the saved runs still name is taken over first. */
export function goOnIncomplete(): void {
  // With full storage both are only in this tab, and nothing goes out before they are stored.
  importOldSends(undefined, true);
  acceptIncomplete();
}

/**
 * Removes these runs with `remove`, and keeps what they sent: that can still go through. Gives those that stay because
 * there is no room to keep that. One of them doesn't hold up the others.
 */
export function removeRuns(ids: string[], remove: (ids: string[]) => void): string[] {
  if (tryToRemove(ids, remove)) return [];
  // A finished one leaves little or nothing to keep, so that makes room for the others.
  const isOver = (id: string) => isRunOver(findRecord(getSnapshot(), id));
  let left = ids.length > 1 ? [...ids.filter(isOver), ...ids.filter((id) => !isOver(id))] : [];
  if (left.length === 0) return ids;
  for (let count = 0; count !== left.length; ) {
    count = left.length;
    left = left.filter((id) => !tryToRemove([id], remove));
  }
  return left;
}

/** Why a run stays: there is no room to keep what it sent. It says which other run can be deleted to make that. */
export type NoRoom = "delete-finished" | "delete-other" | "nothing-to-delete";

/** Only a run that is stored takes room. Deleting a finished one loses nothing that can still go on. */
export function whatMakesRoom(id: string): NoRoom {
  const others = Object.keys(getSnapshot())
    .filter((one) => one !== id)
    .flatMap((one) => storedRecord(one) ?? []);
  if (others.some(isRunOver)) return "delete-finished";
  return others.some(({ status }) => status === "paused") ? "delete-other" : "nothing-to-delete";
}

/** With full storage there may only be room for what they sent once they are gone. When there isn't, all is put back. */
function tryToRemove(ids: string[], remove: (ids: string[]) => void): boolean {
  const records = ids.flatMap((id) => findRecord(getSnapshot(), id) ?? []);
  // With the list gone, only these records can tell that there was one.
  const wasIncomplete = isIncomplete();
  const isKept = () =>
    isStoredFor(ids) &&
    (!wasIncomplete || keepIncomplete()) &&
    importOldSends(records) &&
    isStoredFor(ids) &&
    noteRunsDone(records);
  if (isKept()) {
    remove(ids);
    return true;
  }
  const undo = [backUpSends(), backUpRecords()];
  remove(ids);
  if (isKept()) return true;
  for (const putBack of undo) putBack();
  return false;
}

const isRunOver = (state: ConsolidationState | undefined) =>
  state?.status === "completed" || state?.status === "partial";

/** Forgets what can't matter any more to a saved run, or to one that still comes. */
export function pruneOldSends(): void {
  // A run that can't be read may still need it.
  if (!canReadRecords()) return;
  pruneSends(
    Object.entries(getSnapshot()).map(([id, state]) => ({
      id,
      createdAt: state?.createdAt,
      isOpen: !isRunOver(state),
    })),
  );
}
