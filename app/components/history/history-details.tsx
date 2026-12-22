import type { ReactNode } from "react";
import { IconCopyButton } from "~/components/icon";
import {
  AmountCard,
  AmountSection,
  KeptSection,
  PaidCard,
  ReceivedCard,
  UsedSection,
} from "~/components/run/run-amounts";
import { CopyTransactionLink, paymentLink } from "~/components/run/run-payment";
import { RunSteps } from "~/components/run/run-steps";
import { RunTotalsList } from "~/components/run/run-summary";
import { TokenDisplayAmount } from "~/components/token";
import { useFormatFiat } from "~/context/currency-provider";
import type { HistoryEntry } from "~/lib/history-entry";
import { paymentStep } from "~/lib/payment";
import { withKeptMoney } from "~/lib/payment-topup";
import { isReplacedInSafe, runOutcome } from "~/lib/run-outcome";
import { runScope } from "~/lib/run-scope";
import { keptTitle, receiverTitle, usdValue } from "~/lib/run-totals";
import { consolidateTokenAmounts, getTokenId } from "~/lib/tokens";
import type { ConsolidationState, TokenAmount } from "~/lib/types";

/** What an open card shows of a run. Loaded when the first card opens. `children` are the buttons that change it. */
export function HistoryDetails({ entry, children }: { entry: HistoryEntry; children: ReactNode }) {
  const { state, kind, status } = entry;
  const link = paymentLink(state);
  const steps = state.plan.length;

  return (
    <div className="space-y-6 border-t border-border bg-muted/30 p-4 lg:p-5">
      {kind === "payment" ? <PaymentAmounts entry={entry} /> : <ConsolidationAmounts entry={entry} />}
      <RunSteps state={state} isStopped={status !== "running"} wait={entry.wait} isInCard />
      <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
        <p className="mr-auto flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 wrap-anywhere">
            ID: {entry.id} · {steps} {steps === 1 ? "step" : "steps"}
          </span>
          <IconCopyButton
            text={entry.id}
            copyTitle="Copy ID"
            aria-label="Copy ID"
            className="size-7 rounded-full max-md:size-10"
          />
        </p>
        {link && <CopyTransactionLink url={link} className="h-11 w-auto md:h-9" />}
        {children}
      </div>
    </div>
  );
}

function Columns({ used, children }: { used: ReactNode; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 md:grid-cols-2">
      {used}
      <div className="space-y-4">{children}</div>
    </div>
  );
}

function ConsolidationAmounts({ entry }: { entry: HistoryEntry }) {
  // An older record doesn't say whose wallet it was, but the entry knows it of a connected one.
  const state: ConsolidationState = entry.owner === "own" ? { ...entry.state, destinationIsOwn: true } : entry.state;
  const tense = entry.resultIsActual ? "did" : "will";
  return (
    <Columns used={<UsedSection state={state} tense={tense} heading="h3" />}>
      <AmountSection title={receiverTitle(state, tense)} heading="h3">
        <ReceivedCard state={state} tense={tense} received={runOutcome(state).received} fullAddress="on-tap" />
      </AmountSection>
      <Totals entry={entry} tense={tense} receiver={receiverTitle(state, tense)} />
    </Columns>
  );
}

function PaymentAmounts({ entry }: { entry: HistoryEntry }) {
  const { state, status } = entry;
  const { received, payment, leftovers } = runOutcome(state);
  const tense = entry.resultIsActual ? "did" : "will";
  const isNotSent = status === "not-sent";
  // Known only when the payment is all that is left: before that, money can be on its way.
  // What replaced its request in a Safe may have spent it.
  const pay = paymentStep(state);
  const isReplaced = pay !== undefined && isReplacedInSafe(state, pay);
  const gathered = status === "paused" && !isReplaced ? withKeptMoney(state) : null;
  const usedTense = gathered ? "did" : tense;
  const title = isNotSent
    ? "They were going to receive"
    : entry.resultIsActual
      ? receiverTitle(state, tense)
      : "They'll receive exactly";

  return (
    <Columns used={<UsedSection state={state} tense={usedTense} heading="h3" />}>
      <AmountSection title={title} heading="h3">
        <PaidCard
          state={state}
          // Nothing arrived; what is left to tell is what they would have got.
          received={isNotSent && state.payment ? { amount: state.payment.amount, certainty: "exact" } : received}
          isExternal={entry.owner === "external"}
        />
      </AmountSection>
      {payment && !gathered && <KeptSection state={state} payment={payment} tense={tense} heading="h3" />}
      {gathered && (
        <InYourWallet
          title={runScope(state).kind === "safe" ? "In this Safe for now" : "In your wallet for now"}
          state={state}
          leftovers={runOutcome(gathered).leftovers}
        />
      )}
      {isNotSent && <InYourWallet title={keptTitle(state, "did")} state={state} leftovers={leftovers} />}
      <Totals entry={entry} tense={usedTense} receiver={entry.resultIsActual ? receiverTitle(state, tense) : title} />
    </Columns>
  );
}

/** Where the money of a payment is that didn't go out. */
function InYourWallet({
  title,
  state,
  leftovers,
}: {
  title: string;
  state: ConsolidationState;
  leftovers: ReturnType<typeof runOutcome>["leftovers"];
}) {
  const formatFiat = useFormatFiat();
  const inWallet = leftovers.filter(
    ({ kind, isPlaceUnknown }) => (kind === "kept" || kind === "halfway") && !isPlaceUnknown,
  );
  const tokensOf = (isUnknown: boolean): TokenAmount[] =>
    consolidateTokenAmounts(
      inWallet.filter(({ isAmountUnknown }) => (isAmountUnknown === true) === isUnknown).map(({ token }) => token),
    );
  const known = tokensOf(false);
  const unknown = tokensOf(true);
  if (inWallet.length === 0) return null;
  return (
    <AmountSection title={title} heading="h3">
      {known.map((token) => {
        const value = usdValue(state, token);
        return (
          <AmountCard
            key={getTokenId(token)}
            token={token}
            amount={<TokenDisplayAmount amount={token.amount} />}
            value={value !== undefined && formatFiat(value)}
          />
        );
      })}
      {/* The wallet spent some of it elsewhere. */}
      {unknown.map((token) => (
        <AmountCard key={`${getTokenId(token)}-unknown`} token={token} amount={<span>Some</span>} value={null} />
      ))}
    </AmountSection>
  );
}

function Totals({ entry, tense, receiver }: { entry: HistoryEntry; tense: "will" | "did"; receiver: string }) {
  if (!entry.hasValues) return null;
  return (
    <section aria-label="Totals" className="px-3.5">
      <RunTotalsList state={entry.state} tense={tense} receiver={receiver} />
      <p className="mt-2 text-xs text-muted-foreground">With the prices at the start.</p>
    </section>
  );
}
