import { useQuery } from "@tanstack/react-query";
import { Check, CircleCheck, Clock, ExternalLink, Loader2, PencilLine, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { Address } from "viem";
import { AddressDisplayAvatar, AddressDisplayRoot } from "~/components/address";
import { AddressLink } from "~/components/address/address-link";
import { Button } from "~/components/ui/button";
import { safeAppQueueUrl } from "~/data/safe-contracts";
import { useIsPageVisible } from "~/hooks/use-safe-wait";
import { stepGasPayer, toAccountsMap } from "~/lib/accounts";
import { getPendingSafeTxs } from "~/lib/api/safe-transaction-service";
import { formatExactAmount, paymentStep } from "~/lib/payment";
import { WAIT_STEPS } from "~/lib/run-record";
import { runScope } from "~/lib/run-scope";
import { readSafeInfo } from "~/lib/safe";
import { roundsLeft, type SignatureNeed } from "~/lib/safe-rounds";
import { isOver, type SafeRequest, type SafeWait, waitLabel, waitTitle } from "~/lib/safe-wait";
import { mayOutliveNumber } from "~/lib/settle-proposal";
import { getChainName } from "~/lib/tokens";
import { type ConsolidationState, ERROR_CODES, type TransactionStep } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";
import { CopyLinkButton } from "./copy-link-button";
import { homeOf, Obstacles } from "./run-layout";
import { type PaymentActions, UnsureChoices } from "./run-payment";

const list = (words: string[]) => new Intl.ListFormat("en").format(words);
const times = (count: number) => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`);

/** A link to the Safe's queue, where the owners sign, execute and reject. */
export function SafeLink({ url, children, className }: { url: string; children: string; className?: string }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "inline-flex items-center gap-1 font-medium whitespace-nowrap underline underline-offset-4",
        className,
      )}
    >
      {children}
      <ExternalLink aria-hidden className="size-3.5" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Review

/** Who must sign, and how often. One heading, or one per network when they differ. */
export function SignaturesNeeded({ state, needs }: { state: ConsolidationState; needs: SignatureNeed[] }) {
  const rounds = needs.reduce((total, need) => total + need.rounds, 0);
  return (
    <div className="mt-4 space-y-2 border-t border-border/60 pt-3.5">
      {needs.map(({ threshold, owners, rounds: count, chainIds }) => (
        <div key={`${threshold}:${owners}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h2 className="text-sm leading-5 font-semibold">
            {threshold}
            {owners.length > 0 && ` of ${owners.length}`} owners must sign
            {needs.length > 1 && ` on ${list(chainIds.map(getChainName))}`}, {times(count)}
          </h2>
          <span aria-hidden className="flex gap-1">
            {owners.map((owner) => (
              <AddressDisplayRoot key={owner} address={owner}>
                <AddressDisplayAvatar className="size-5" />
              </AddressDisplayRoot>
            ))}
          </span>
        </div>
      ))}
      <p className="text-[13px] leading-[18px] text-muted-foreground">
        {rounds > 1
          ? "You sign first. Each time, you get a link to send to the others, and the next step waits for them."
          : "You sign first, then you get a link to send to the others."}
      </p>
      <QueueNotice state={state} chainIds={[...new Set(needs.flatMap((need) => need.chainIds))]} />
    </div>
  );
}

/** The networks where something waits in the Safe already. One that can't be read is left out, and nothing is said of it. */
async function readQueues(safe: Address, chainIds: number[]): Promise<{ chainId: number; waiting: number }[]> {
  const found: { chainId: number; waiting: number }[] = [];
  // One after another, because the service limits requests.
  for (const chainId of chainIds) {
    try {
      const { nonce } = await readSafeInfo(chainId, safe);
      const { length } = await getPendingSafeTxs(chainId, safe, nonce);
      if (length > 0) found.push({ chainId, waiting: length });
    } catch (error) {
      console.warn(`[safe] can't read what waits in Safe ${safe} on chain ${chainId}`, error);
    }
  }
  return found;
}

function QueueNotice({ state, chainIds }: { state: ConsolidationState; chainIds: number[] }) {
  const isVisible = useIsPageVisible();
  const safe = state.plan
    .map((step) => (step.execution?.via === "safe" ? step.execution.safeAddress : null))
    .find(Boolean);
  const { data: queues = [] } = useQuery({
    queryKey: ["safe-queue", safe?.toLowerCase(), chainIds],
    queryFn: () => readQueues(safe as Address, chainIds),
    enabled: isVisible && safe !== undefined,
    staleTime: 15_000,
  });
  if (!safe || queues.length === 0) return null;
  const isOne = queues.length === 1 && queues[0].waiting === 1;
  return (
    <div className="space-y-1 rounded-lg bg-yellow-100 px-3 py-2.5 text-[13px] leading-[18px] text-violet-500 dark:bg-yellow-500/15 dark:text-foreground">
      <p>
        {isOne
          ? "This Safe already has a transaction waiting. It has to go first, so this one starts after it."
          : "This Safe already has transactions waiting. They have to go first, so this one starts after them."}
      </p>
      <p className="flex flex-wrap gap-x-4">
        {queues.map(({ chainId }) => {
          const url = safeAppQueueUrl(chainId, safe);
          return (
            url && (
              <SafeLink key={chainId} url={url} className="text-pink-800 dark:text-pink-300">
                {queues.length === 1 ? "View it in Safe" : `View it in Safe on ${getChainName(chainId)}`}
              </SafeLink>
            )
          );
        })}
      </p>
    </div>
  );
}

/** "Network fees are paid by 0x7A3f..C8E2, not by the Safe." */
export function feePayersText(state: ConsolidationState): string {
  const accounts = toAccountsMap(state.accounts);
  const payers = state.plan.filter((step) => !WAIT_STEPS.has(step.type)).map((step) => stepGasPayer(step, accounts));
  return `Network fees are paid by ${list([...new Set(payers.map(formatAddress))])}, not by the Safe.`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Waiting

/** What the owners sign: "the swap on Base" as something, or "to send 4,000.00 USDC" as something to do. */
function purposeOf(state: ConsolidationState, step: TransactionStep): { thing: string } | { todo: string } {
  const batch = state.plan.filter((other) => other.execution?.batchId === step.execution?.batchId);
  const chain = getChainName(step.chainId);
  const symbols = list([...new Set(batch.flatMap((member) => member.inputTokens.map(({ symbol }) => symbol)))]);
  if (step.exactAmount !== undefined) {
    const { decimals, symbol } = step.outputToken;
    return { todo: `to send ${formatExactAmount(step.exactAmount, decimals)} ${symbol}` };
  }
  if (batch.every(({ type }) => type === "swap")) {
    return { thing: `the ${batch.length > 1 ? "swaps" : "swap"} on ${chain}` };
  }
  switch (step.type) {
    case "route":
      return { thing: `the swap on ${chain}` };
    case "bridge":
    case "gnosis-bridge":
      return { todo: `to bridge ${symbols} to ${getChainName(step.outputToken.chainId)}` };
    case "shield":
      return { todo: `to shield ${symbols}` };
    default:
      return { todo: "to move the tokens" };
  }
}

function waitingNote(state: ConsolidationState, step: TransactionStep, wait: SafeWait & { kind: "waiting" }): string {
  const purpose = purposeOf(state, step);
  const what = "thing" in purpose ? `for ${purpose.thing}` : purpose.todo;
  // Another connected wallet can be an owner too, or the Safe needs more signatures than before.
  const canYouSign = wait.owners.some(({ isYou, signed }) => isYou && !signed);
  const who = canYouSign
    ? `You or another owner can sign in Safe, ${what}.`
    : wait.missing === 1
      ? `Another owner has to sign ${what}.`
      : `${wait.missing} other owners have to sign ${what}.`;
  const left = roundsLeft(state.plan, step);
  const later =
    left === 0
      ? "This is the last time you need them."
      : `You'll need signatures ${left === 1 ? "once more" : `${left} times more`} after this.`;
  return `${who} ${later}`;
}

/** For a payment that another transaction replaced. */
export const CHECK_PAID_ELSEWHERE = "Check in Safe first that the owners didn't already pay in another way.";

function noteOf(state: ConsolidationState, { step, execution, record }: SafeRequest, wait: SafeWait): string | null {
  const purpose = purposeOf(state, step);
  switch (wait.kind) {
    case "checking":
      return null;
    case "waiting":
      return waitingNote(state, step, wait);
    case "ready":
      return wait.isRefused
        ? "The owners can execute or reject this request in Safe. Continue here after that."
        : `Continue ${"thing" in purpose ? `with ${purpose.thing}` : purpose.todo}. Your wallet will ask you to confirm.`;
    case "blocked":
      switch (wait.by) {
        case "earlier":
          return "Enough owners have signed, but another transaction in this Safe has to go first.";
        case "numbers":
          return "Nothing is waiting before this one any more, but the Safe first has to use the numbers before it. The owners can do that in Safe with other transactions.";
        case "same-number":
          return "Another transaction with the same number is waiting in this Safe. Delete it in Safe to go on with this one. If that one is executed, this one can't be.";
        default:
          return "It isn't this transaction's turn yet. The Safe first has to use the numbers before it.";
      }
    case "executed":
      return state.plan.some(({ status }) => status === "pending")
        ? "Continue goes on with the next step."
        : "Continue checks it and finishes this run.";
    case "failed":
      return "The Safe executed it, but what it had to do failed. Ask again makes a new request, which the owners have to sign.";
    case "replaced":
      return `Another transaction used its number, so this one can't be executed any more. ${step.exactAmount === undefined ? "" : `${CHECK_PAID_ELSEWHERE} `}Ask again makes a new request, which the owners have to sign.`;
    case "unsure":
      if (mayOutliveNumber(step, record, state)) {
        return "The Safe used its number, but what your wallet sent for it may still go through. Check the history of this Safe first. Continue looks again.";
      }
      return "The Safe used its number, but we can't read for what. Check the history of this Safe first. Continue looks again.";
    case "not-owner":
      return `${formatAddress(execution.ownerAddress)} is no longer an owner. The other owners can still sign and execute this request in Safe.`;
    case "not-in-queue":
      if (wait.isFormerOwner) {
        return `The other owners can't see it there, and ${formatAddress(execution.ownerAddress)} is no longer an owner of this Safe.`;
      }
      return record.status === "superseded"
        ? "The Safe's service refused it. Continue makes it again with the same number, so only one of them can be executed."
        : "The other owners can't see it there. Continue puts the same request in the queue again.";
    case "unreachable": {
      const known =
        wait.signed.length > 0 ? ` Had signed when we last looked: ${list(wait.signed.map(formatAddress))}.` : "";
      return `We'll look again in a few seconds.${known} Continue only goes on when enough owners have signed.`;
    }
  }
}

type Tone = "waiting" | "ready" | "warning";
const toneOf = (wait: SafeWait): Tone => {
  if ((wait.kind === "ready" && !wait.isRefused) || wait.kind === "executed") return "ready";
  return wait.kind === "waiting" || wait.kind === "checking" || wait.kind === "blocked" ? "waiting" : "warning";
};
const TONES: Record<Tone, { card: string; icon: string }> = {
  waiting: { card: "border-secondary/40 bg-card", icon: "text-pink-700 dark:text-pink-400" },
  ready: {
    card: "border-green-600/40 bg-green-50 dark:border-green-500/40 dark:bg-green-500/10",
    icon: "text-green-700 dark:text-green-400",
  },
  warning: {
    card: "border-yellow-600 bg-yellow-50 dark:border-yellow-700 dark:bg-yellow-500/10",
    icon: "text-yellow-900 dark:text-yellow-500",
  },
};

function iconOf(wait: SafeWait) {
  if (toneOf(wait) === "ready") return CircleCheck;
  if (wait.kind === "checking") return Loader2;
  if (wait.kind === "blocked") return Clock;
  return wait.kind === "waiting" ? PencilLine : TriangleAlert;
}

/** Above the sums, what the run waits for. */
export function WaitPhase({ wait }: { wait: SafeWait }) {
  const Icon = toneOf(wait) === "ready" ? CircleCheck : Clock;
  return (
    <p className="mb-3 flex items-center gap-2.5 font-semibold">
      <Icon aria-hidden className={cn("size-5 shrink-0", TONES[toneOf(wait)].icon)} />
      {waitLabel(wait)}
    </p>
  );
}

interface RunSignaturesProps {
  state: ConsolidationState;
  request: SafeRequest;
  wait: SafeWait;
  /** Why the last try stopped, when the state on screen doesn't say it. */
  lastTry: ReactNode;
  missingSigners: string[];
  canSkip: boolean;
  startError: string | null;
  isStarting: boolean;
  isConnecting: boolean;
  otherRun: { id: string } | null;
  onContinue: () => void;
  /** For a request that is over: makes a new one. */
  onAskAgain: () => void;
  onSkip: () => void;
  payment: PaymentActions;
}

const buttonClass = "h-[42px] px-5 max-sm:h-12";

/** Where the request stands in the Safe, and how to go on. Nothing here can send a second request beside this one. */
export function RunSignatures({
  state,
  request,
  wait,
  lastTry,
  missingSigners,
  canSkip,
  startError,
  isStarting,
  isConnecting,
  otherRun,
  onContinue,
  onAskAgain,
  onSkip,
  payment,
}: RunSignaturesProps) {
  const tone = TONES[toneOf(wait)];
  const Icon = iconOf(wait);
  const note = noteOf(state, request, wait);
  const isAskedAgain = wait.kind === "replaced" || wait.kind === "failed";
  const needsOthers =
    wait.kind === "checking" || wait.kind === "waiting" || wait.kind === "blocked" || wait.kind === "not-owner";
  const missing = isConnecting ? [] : missingSigners;
  const isDisabled = isConnecting || otherRun !== null;
  // Only when the other owners can't execute the request any more. What our own wallet sent can still go through then, or
  // nobody can tell what happened: as for a normal wallet, the person may leave the step out, and is told.
  // A payment itself is never left out.
  const isSkipShown =
    isOver(wait) &&
    (canSkip || isConnecting) &&
    request.step.status === "failed" &&
    request.step.id !== paymentStep(state)?.id;
  // Also when the page could read what happened, but the last try couldn't.
  const isPaymentUnsure = isOver(wait) && request.code === ERROR_CODES.PAYMENT_UNCERTAIN;
  // The executor still has to prove that nothing went out, which it can't for what was sent again before.
  const isKeepShown =
    isAskedAgain &&
    request.step.status === "failed" &&
    request.step.id === paymentStep(state)?.id &&
    !state.payment?.earlierTries?.length;
  const canCopy = wait.kind === "waiting" || wait.kind === "not-owner";

  return (
    <section aria-label="Signatures" className={cn("rounded-xl border px-5 py-[18px] max-md:px-4", tone.card)}>
      <div className="flex items-start gap-2.5">
        <Icon
          aria-hidden
          className={cn("mt-[3px] size-[18px] shrink-0", tone.icon, wait.kind === "checking" && "animate-spin")}
        />
        <div className="min-w-0 space-y-1 text-sm leading-5">
          <h2 className="text-base leading-6 font-semibold">{waitTitle(wait)}</h2>
          {note && <p className="text-violet-400 dark:text-muted-foreground">{note}</p>}
          {wait.kind === "waiting" && wait.isRefreshed && (
            <p className="text-violet-400 dark:text-muted-foreground">
              The earlier request would have failed, probably because the price changed. This is a new one, so every
              owner has to sign again.
            </p>
          )}
          {lastTry && <p>Last try: {lastTry}</p>}
        </div>
      </div>

      {wait.kind === "waiting" && (
        <ul aria-label="Owners" className="mt-3">
          {wait.owners.map((owner) => (
            <Owner key={owner.address} {...owner} chainId={request.step.chainId} />
          ))}
        </ul>
      )}

      <div className="mt-3.5 space-y-3 text-sm">
        {!needsOthers && (
          <Obstacles
            history={homeOf(state).history}
            otherRun={otherRun}
            missingSigners={missing}
            neededTo={isAskedAgain ? "ask again" : "continue"}
            startError={isPaymentUnsure ? null : startError}
          />
        )}
        <div className="flex flex-wrap gap-3 max-sm:flex-col max-sm:pr-[3px]">
          {canCopy && wait.link && (
            <CopyLinkButton
              url={wait.link}
              label="Copy link to sign"
              copiedLabel="Link copied"
              className={buttonClass}
            />
          )}
          {!needsOthers && missing.length === 0 && (
            <Button
              onClick={isAskedAgain ? onAskAgain : onContinue}
              isLoading={isStarting}
              disabled={isDisabled}
              className={buttonClass}
            >
              {isStarting ? "Starting…" : isAskedAgain ? "Ask again" : "Continue"}
            </Button>
          )}
          {isKeepShown && (
            <Button
              variant="outline"
              onClick={payment.keepMoney}
              disabled={isDisabled || isStarting}
              className={buttonClass}
            >
              Keep the money instead
            </Button>
          )}
          {isSkipShown && (
            <Button variant="outline" onClick={onSkip} disabled={isDisabled || isStarting} className={buttonClass}>
              Skip and continue
            </Button>
          )}
          {wait.link && toneOf(wait) !== "ready" && (
            <Button asChild variant="outline" className={buttonClass}>
              <a href={wait.link} target="_blank" rel="noopener noreferrer">
                {wait.kind === "blocked" ? "View it in Safe" : "Open in Safe"}
                <ExternalLink aria-hidden className="size-4" />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            </Button>
          )}
        </div>
        {isKeepShown && <p>Keep the money instead ends this payment without sending anything.</p>}
        {isSkipShown && (
          <p>
            Skip and continue leaves this step out, and every step that needs it.
            {wait.kind === "unsure" &&
              mayOutliveNumber(request.step, request.record, state) &&
              " What your wallet sent may still go through, also after you skip this step."}
          </p>
        )}
        {isPaymentUnsure && (
          <UnsureChoices
            isInSafe
            state={state}
            actions={payment}
            isDisabled={isDisabled}
            isStarting={isStarting}
            otherRun={null}
            missingSigners={[]}
            startError={startError}
          />
        )}
      </div>
    </section>
  );
}

interface OwnerProps {
  address: Address;
  signed: boolean;
  isYou: boolean;
  /** Where they sign for. */
  chainId: number;
}

function Owner({ address, signed, isYou, chainId }: OwnerProps) {
  return (
    <li className="flex min-h-11 items-center gap-2.5 border-t border-border/60 text-sm">
      <span className="min-w-0 flex-1">
        <AddressLink
          address={address}
          chainId={chainId}
          avatarClassName="size-6"
          className="inline-flex items-center"
        />
        {isYou && <span className="text-muted-foreground"> (you)</span>}
      </span>{" "}
      {signed ? (
        <span className="flex shrink-0 items-center gap-1 font-medium text-green-700 dark:text-green-400">
          <Check aria-hidden className="size-4" />
          Signed
        </span>
      ) : (
        <span className="shrink-0 text-muted-foreground">Not signed yet</span>
      )}
    </li>
  );
}

/** "You can close this page", and where to come back. */
export function waitInfo(state: ConsolidationState, wait: SafeWait): string {
  // Nobody else can do anything about one that isn't in the queue.
  if (isOver(wait) || toneOf(wait) === "ready" || wait.kind === "not-in-queue") {
    return state.payment
      ? "You can also finish this payment later from History."
      : "You can also finish this later from History.";
  }
  const place = runScope(state).kind === "safe" ? "come back to this Safe" : "open this run from History";
  if (wait.kind === "ready") {
    return `You can close this page. Once the owners have executed or rejected it, ${place} to continue.`;
  }
  return wait.kind === "blocked"
    ? `You can close this page. Once it's this transaction's turn, ${place} to continue.`
    : `You can close this page. Once they've signed, ${place} to continue.`;
}
