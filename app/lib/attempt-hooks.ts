import { type Address, isAddressEqual } from "viem";
import { isSmartAccount, toAccountsMap } from "./accounts";
import { paymentOf } from "./earlier-sends";
import { NonceIgnoredError, RunNotSavedError, SendUncertainError } from "./errors";
import {
  addSend,
  contentOf,
  minedAs,
  noteOwnNonces,
  type OpenSend,
  openSends,
  retireSends,
  startList,
  updateSends,
} from "./open-sends";
import { isValidAtAnyNumber } from "./safe";
import type { AttemptHooks, SentCall, SentRequest } from "./send-calls";
import { noteSeen, readNonce, seeNonce } from "./send-fate";
import { depositOrder, isClaim, isNonceOurs, movesMoney, movesMoneyBeforeLastCall, noteReverted } from "./step-sends";
import type { ConsolidationState, SendAttempt, TransactionStep } from "./types";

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
): AttemptHooks & { onBeforeSend: (request: SentRequest) => void } {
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
  let askedFrom: Address | undefined;
  let askedCalls: SentCall[] = [];
  let isReplacing = false;
  /** The last transaction was an approval, and nothing was asked since. */
  let isApproved = false;
  /** The request in open-sends.ts that has no answer yet. */
  let listed: string | undefined;
  const isLastPart = (part: string | undefined) =>
    item === undefined ? part === undefined || part === "0" : item === depositOrder(step).length - 1;
  const list = ({ nonce, from, calls, part }: SentRequest): boolean => {
    listed = undefined;
    const paying = calls.filter(movesMoney);
    const members = state.plan.filter(
      (planStep) => planStep.id === step.id || (batchId !== undefined && planStep.execution?.batchId === batchId),
    );
    if (paying.length === 0 || isClaim(calls)) return true;
    const pays = members.map(paymentOf).find((one) => one !== undefined);
    const record = step.execution?.via === "safe" ? state.metadata?.safe?.proposals?.[batchId as string] : undefined;
    const isSmart = isSmartAccount(toAccountsMap(state.accounts), from);
    listed =
      addSend({
        runId: state.id,
        stepIds: members.map(({ id }) => id),
        chainId: step.chainId,
        wallet: from,
        holder: step.inputTokens[0]?.walletAddress ?? from,
        tokens: members.flatMap((member) => member.inputTokens.map(({ token }) => token)),
        askedAt: Date.now(),
        hashes: [],
        ...(pays ? { pays } : {}),
        ...(nonce === undefined ? {} : { nonce }),
        ...(calls.length === 1 && !isSmart ? { content: contentOf(calls[0]) } : {}),
        ...(part === undefined && item === undefined ? {} : { part: String(item ?? part) }),
        ...(isLastPart(part) ? {} : { hasMore: true as const }),
        ...(isSmart ? { isSmart: true as const } : {}),
        ...(record
          ? {
              safe: {
                address: record.safeAddress,
                number: record.safeNonce,
                safeTxHash: record.safeTxHash,
                isAnyNumber: isValidAtAnyNumber({ ...record, sentBefore: undefined }),
              },
            }
          : {}),
      }) ?? undefined;
    return listed !== undefined;
  };

  return {
    onBeforeSend: (request) => {
      const { nonce, from, calls, isReplacement = false } = request;
      askedFrom = from;
      askedCalls = calls;
      isReplacing = isReplacement;
      const current = find();
      // Asked again at the next nonce because this one was too low: a rejection then takes back both requests.
      // Not when it replaces that one, which can then still go through.
      if (isReplacement || current === undefined || current !== asked) before = current;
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
      // Whatever used the old nonce may have been the request that never got an answer, unless our approval did.
      const isLost = current?.mayMiss && !kept && !isApproved && !isNonceOurs(current, from);
      const isPastUnanswered = current?.unanswered || (hadNoAnswer && !kept) || isLost;
      isApproved = false;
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
        ...(kept && (kept.sent.length === 0 || kept.open || kept.mayMiss) ? { mayMiss: true as const } : {}),
        ...(!current || current.isListed ? { isListed: true as const } : {}),
      };
      if (startList() && list(request) && write(asked)) return;
      if (listed) retireSends(({ id }) => id === listed);
      // `before` also leaves out a request at a nonce that was too low: the network refused that one.
      write(before);
      throw new RunNotSavedError();
    },
    onSent: (sent) => {
      isApproved = !sent.isFinalCall; // the next request only comes after it is confirmed
      const { open: _, ...attempt } = find() ?? { startedAt: Date.now(), sent: [] };
      if (listed) {
        updateSends([listed], (send) => ({
          ...send,
          hashes: [...send.hashes, sent.hash],
          maxFeePerGas: sent.maxFeePerGas?.toString(),
          maxPriorityFeePerGas: sent.maxPriorityFeePerGas?.toString(),
        }));
      }
      listed = undefined;
      write({ ...attempt, sent: [...attempt.sent, { ...sent, ...(item === undefined ? {} : { item }) }] });
    },
    onBundleSent: ({ id: bundleId }) => {
      if (listed) updateSends([listed], (send) => ({ ...send, bundleId }));
      listed = undefined;
    },
    onRefused: ({ refused }) => {
      if (!asked || !askedFrom) return;
      if (refused !== undefined && refused !== asked.nonce) noteOwnNonces(askedFrom);
      const isNamed = refused !== undefined && refused === asked.nonce;
      if (listed) {
        updateSends([listed], (send) => ({
          ...send,
          ...(isNamed ? { isNonceRefused: true } : { isNonceUnsure: true }),
        }));
      }
      const attempt = find();
      if (isNamed || !attempt || askedCalls.every((call) => !movesMoney(call))) return;
      // It may have gone out at another nonce. So what happens at this one never shows any more that it is over.
      const { nonce: _, ...rest } = attempt;
      write(rest);
    },
    onSeen: ({ hash, nonce }) => {
      const send = openSends().find((one) => one.chainId === step.chainId && one.hashes.includes(hash));
      if (send) noteSeen(send, nonce);
    },
    onFound: ({ hash, nonce, isFinalCall }) => {
      const attempt = find() ?? { startedAt: Date.now(), sent: [], isListed: true as const };
      const known = [...attempt.sent, ...(attempt.earlier ?? [])];
      if (known.some((entry) => entry.hash === hash)) return;
      const entry = { hash, isFinalCall, ...(nonce === undefined ? {} : { nonce }) };
      const place = item === undefined ? entry : { ...entry, item };
      write({ ...attempt, earlier: [...(attempt.earlier ?? []), place] });
    },
    onNotSent: () => {
      if (listed) retireSends(({ id }) => id === listed);
      listed = undefined;
      write(before);
    },
    onConfirmed: ({ hash, blockNumber, blockHash, bundleId }) => {
      const isThis = (send: OpenSend) => (bundleId ? send.bundleId === bundleId : send.hashes.includes(hash));
      const ids = openSends().filter(isThis);
      if (ids.length > 0)
        updateSends(
          ids.map(({ id }) => id),
          (send) => ({
            ...send,
            confirmed: minedAs(hash, { blockNumber, blockHash }),
            ...(send.hasMore ? { toldAt: Date.now(), toldBlock: blockHash } : {}),
          }),
        );
    },
    checkNonce: async ({ hash, isStuck }) => {
      const asksFor = asked?.nonce;
      const wallet = askedFrom;
      if (asksFor === undefined || !wallet) return;
      // An approval isn't in the list, but one that should have replaced something counts too.
      const own = openSends().find((send) => send.chainId === step.chainId && send.hashes.includes(hash));
      const older = openSends().filter(
        (send) =>
          send.id !== own?.id &&
          send.chainId === step.chainId &&
          isAddressEqual(send.wallet, wallet) &&
          send.nonce === asksFor,
      );
      // A normal run asks the node nothing extra.
      if (older.length === 0 && !isReplacing && !isStuck) return;
      const seen = own && (await seeNonce(own));
      // Without a node that shows it, `nonce` is only what we asked for.
      const nonce = seen ? (seen.isNonceSeen ? seen.nonce : undefined) : await readNonce(step.chainId, hash);
      if (nonce === undefined && !own && isReplacing && isApproved && !isStuck) {
        // The payment is next. If the approval got another nonce, the earlier one can go through besides it.
        throw new SendUncertainError(`Can't read which nonce ${hash} has`);
      }
      if (nonce === undefined || nonce === asksFor) return;
      noteOwnNonces(wallet);
      const attempt = find();
      if (attempt) {
        const others = attempt.sent
          .filter((entry) => entry.hash !== hash)
          .map((entry) => ({ ...entry, nonce: asksFor }));
        const { mayMiss, ...rest } = attempt;
        write({
          ...rest,
          // That request is still at the nonce we asked for, and this one doesn't replace it.
          ...(mayMiss ? { unanswered: true } : {}),
          nonce,
          sent: attempt.sent.filter((entry) => entry.hash === hash),
          ...(others.length > 0 ? { earlier: [...(attempt.earlier ?? []), ...others] } : {}),
        });
      }
      if (older.length === 0) return;
      throw new NonceIgnoredError(`The wallet sent ${hash} at nonce ${nonce} instead of ${asksFor}`);
    },
    onReplaced: ({ hash, mined, nonce }) => {
      const ids = openSends().filter(({ hashes }) => hashes.includes(hash));
      const isKnown = typeof nonce === "number";
      if (ids.length > 0) {
        updateSends(
          ids.map(({ id }) => id),
          (send) => ({
            ...send,
            hashes: mined ? [...send.hashes, mined] : send.hashes,
            ...(isKnown ? { nonce, isNonceSeen: true as const } : {}),
          }),
        );
      }
      const attempt = find();
      if (!attempt) return;
      const isOther = isKnown && attempt.nonce !== undefined && attempt.nonce !== nonce;
      if (isOther && askedFrom) noteOwnNonces(askedFrom);
      const sent = attempt.sent.map((entry) => {
        if (entry.hash !== hash) return entry;
        const own = isKnown && attempt.nonce !== nonce ? { ...entry, nonce } : entry;
        return mined ? { ...own, hash: mined } : { ...own, cancelled: true };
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
