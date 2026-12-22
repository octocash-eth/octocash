import { type FormEvent, useId, useState } from "react";
import { Link } from "react-router";
import { formatUnits, type Hex, isAddressEqual, zeroAddress } from "viem";
import { Button } from "~/components/ui/button";
import { WarningBox } from "~/components/ui/warning-box";
import { supportedChains } from "~/data/supported-chains";
import { formatPaymentAmount } from "~/hooks/use-payment-form";
import { useMoreForPayment, useTopUpSuggestion } from "~/hooks/use-top-up-suggestion";
import { lookTitle } from "~/lib/look-words";
import { formatExactAmount, gatheredAmount, paymentNeed, paymentStep } from "~/lib/payment";
import { missingText, paymentMayBeOut, withKeptMoney } from "~/lib/payment-topup";
import { runOutcome } from "~/lib/run-outcome";
import type { DashboardForm } from "~/lib/run-record";
import { holderWord, runScope } from "~/lib/run-scope";
import { formatAdaptiveAmount, getChainName, getTokenId } from "~/lib/tokens";
import {
  type ConsolidationState,
  ERROR_CODES,
  type PaidBefore,
  type TokenAmount,
  type TransactionStep,
} from "~/lib/types";
import { cn, dateText, formatAddress } from "~/lib/utils";
import { CopyLinkButton } from "./copy-link-button";
import { homeOf, Obstacles } from "./run-layout";

/** "2,000.00 USDC": the exact amount of a payment. */
export function paymentText(state: ConsolidationState): string {
  const { decimals, symbol } = state.destinationToken;
  return `${formatExactAmount(state.payment?.amount ?? 0n, decimals)} ${symbol}`;
}

const buttonClass = "h-11 px-6 max-sm:h-12";
const rowClass = "mt-2 flex flex-wrap gap-3 max-sm:flex-col max-sm:pr-[3px]";

// ---------------------------------------------------------------------------------------------------------------------
// Review

/** "3.24 USDT from OP Mainnet", rounded up. */
function sourceText(source: TokenAmount, usdOf: (token: TokenAmount) => number | undefined): string {
  const unit = usdOf({ ...source, amount: 10n ** BigInt(source.decimals) });
  return `${formatPaymentAmount(source.amount, source.decimals, unit, "up")} ${source.symbol} from ${getChainName(source.chainId)}`;
}

/** The quotes of now give less than the payment: by how much, and what to add for it. */
export function PlannedTooLittle({
  state,
  missing,
  form,
  onAdd,
  onRaise,
}: {
  state: ConsolidationState;
  missing: bigint;
  /** What the person chose on the dashboard. */
  form: DashboardForm | undefined;
  /** Plans again with these as well. */
  onAdd: (more: TokenAmount[]) => void;
  onRaise: () => void;
}) {
  const { more, isLoading, usdOf } = useMoreForPayment(state, missing, form);
  const isSafe = runScope(state).kind === "safe";
  return (
    <WarningBox
      title={`You need ${missingText(state, missing)} more`}
      actions={
        <div className="flex flex-wrap gap-3 max-sm:w-full max-sm:flex-col max-sm:pr-[3px]">
          {more.length > 0 && (
            <Button onClick={() => onAdd(more)} className={buttonClass}>
              {more.length === 1 ? `Add ${sourceText(more[0], usdOf)}` : `Add these ${more.length} tokens`}
            </Button>
          )}
          <Button asChild variant="outline" className={buttonClass}>
            <Link to={homeOf(state).to} onClick={onRaise}>
              {more.length > 0 ? "Choose another" : "Choose tokens"}
            </Link>
          </Button>
        </div>
      }
    >
      <p>At current prices, your tokens give a bit less than this payment needs.</p>
      {isLoading ? (
        <p role="status">Looking for a token to add…</p>
      ) : more.length === 0 ? (
        <p>{isSafe ? "This Safe's" : "Your"} other tokens don't cover it.</p>
      ) : (
        more.length > 1 && (
          <ul className="list-disc pl-5">
            {more.map((token) => (
              <li key={getTokenId(token)}>{sourceText(token, usdOf)}</li>
            ))}
          </ul>
        )
      )}
    </WarningBox>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Paused

/** How a paused payment can go on. */
export interface PaymentActions {
  addTopUp: (source: TokenAmount) => void;
  keepMoney: () => void;
  /** Once the person read that both payments can arrive. */
  sendAgain: () => void;
  /** False when the hash isn't this payment; the reason is the start error. */
  confirmPaid: (hash: Hex) => Promise<boolean>;
  closeWithoutOutcome: () => void;
  /** Ends the run: the same payment had arrived already. */
  closeAsPaid: () => void;
}

/**
 * - `short`: too little arrived; nothing was sent
 * - `unsure`: it may have been sent, and only the person can say
 * - `maybe-out`: it may still be on its way; going on looks for it first
 */
export type PaymentPause = "short" | "unsure" | "maybe-out";

/** Why the payment itself paused, when it did. */
export function paymentPauseOf(state: ConsolidationState, failed: TransactionStep | undefined): PaymentPause | null {
  const pay = paymentStep(state);
  if (!failed || !pay || failed.id !== pay.id) return null;
  const code = (state.results[pay.id]?.error ?? pay.error)?.code;
  if (code === ERROR_CODES.PAYMENT_SHORTFALL) return "short";
  if (code === ERROR_CODES.PAYMENT_UNCERTAIN) return "unsure";
  return runOutcome(state).steps.get(pay.id)?.mayBeSent ? "maybe-out" : null;
}

/** The title and text of a paused payment. */
export function paymentPauseText(state: ConsolidationState, pause: PaymentPause): { title: string; message: string } {
  if (pause === "unsure") {
    const pay = paymentStep(state);
    const error = pay && (state.results[pay.id]?.error ?? pay.error);
    if (error?.isWaiting) return { title: error.title, message: error.message };
    return {
      title: "We can't tell if this payment was sent",
      message:
        runScope(state).kind === "safe"
          ? "Check the queue and history of this Safe before sending again."
          : "Check your wallet's activity before sending again.",
    };
  }
  if (pause === "maybe-out") {
    return {
      title: "We can't tell yet if this payment was sent",
      message:
        "It may still be on its way. Check again looks for it first, and never sends it a second time by itself.",
    };
  }
  return shortText(state);
}

function shortText(state: ConsolidationState): { title: string; message: string } {
  const pay = paymentStep(state) as TransactionStep;
  const missing = (state.results[pay.id]?.error ?? pay.error)?.missing;
  const title = missing ? `You need ${missingText(state, missing)} more` : "Payment paused";
  const { decimals, symbol, token } = pay.outputToken;
  const chain = getChainName(pay.chainId);
  const holding = pay.inputTokens[0].walletAddress;
  const isNative = isAddressEqual(token, zeroAddress);
  const need = paymentNeed(pay);
  const gathered = gatheredAmount(pay, state.results, state.plan);
  // A payment that was tried before may have gone out: then that is all we can say about it.
  const sentNothing = !paymentMayBeOut(state);
  const to = state.payment ? formatAddress(state.payment.recipient) : "them";
  const notSent = sentNothing ? ` Nothing has been sent to ${to}.` : " We can't tell if an earlier try was sent.";

  if (gathered >= need) {
    // Everything arrived, but the wallet's balance is lower than that, e.g. after its own gas.
    return {
      title,
      message: `Enough arrived for this payment, but ${formatAddress(holding)} now holds less on ${chain}, for example after paying network fees.${notSent}`,
    };
  }
  const why = state.plan.some((step) => step.status === "skipped")
    ? "Some steps were skipped, so less arrived than this payment needs."
    : "Prices moved while your tokens were on the way.";
  // A swap into a native coin is counted at its least, so that amount isn't certain.
  const amount = isNative
    ? "the money"
    : `your ${formatAdaptiveAmount(Number(formatUnits(gathered, decimals)))} ${symbol}`;
  const where = `${amount} is in your ${holderWord(state, holding)} on ${chain}.`;
  return {
    title,
    message: sentNothing
      ? `${why} Nothing has been sent to ${to}, and ${where}`
      : `${why}${notSent} ${where[0].toUpperCase()}${where.slice(1)}`,
  };
}

interface ChoicesProps {
  state: ConsolidationState;
  actions: PaymentActions;
  isDisabled: boolean;
  isStarting: boolean;
  otherRun: { id: string } | null;
  missingSigners: string[];
  startError: string | null;
}

/** Add the cheapest single token that covers it, or keep the money. Never a part of the payment. */
export function ShortChoices({ state, actions, isDisabled, isStarting, ...obstacles }: ChoicesProps) {
  const { suggestion, isLoading, isTargetPriced, usdOf } = useTopUpSuggestion(state);
  const canKeep = withKeptMoney(state) !== null;
  const isSafe = runScope(state).kind === "safe";
  const source = suggestion && { ...suggestion.token, amount: suggestion.amount };

  return (
    <div className="mt-2 w-full space-y-3">
      <Obstacles history={homeOf(state).history} {...obstacles} neededTo="continue" />
      {isLoading ? (
        <p role="status">Looking for a token to add…</p>
      ) : (
        !source && (
          <p>
            {isTargetPriced
              ? `None of ${isSafe ? "this Safe's" : "your"} tokens is enough on its own. Add funds to ${isSafe ? "this Safe" : "one of your wallets"}, then open this page again.`
              : `There's no price for ${state.destinationToken.symbol} right now, so we can't tell which token would cover it. Open this page again later.`}
          </p>
        )
      )}
      <div className={rowClass}>
        {source && (
          <Button
            onClick={() => actions.addTopUp(source)}
            isLoading={isStarting}
            disabled={isDisabled || obstacles.missingSigners.length > 0}
            className={buttonClass}
          >
            {isStarting ? "Starting…" : `Add ${sourceText(source, usdOf)}`}
          </Button>
        )}
        {canKeep && (
          <Button
            variant="outline"
            onClick={actions.keepMoney}
            disabled={isDisabled || isStarting}
            className={buttonClass}
          >
            Keep the money instead
          </Button>
        )}
      </div>
    </div>
  );
}

/** "2,000.00 USDC arrived at 0x1234..7890 on Base from 0xaaaa..bbbb, Dec 17, 10:42 AM." */
export function paidBeforeText(state: ConsolidationState, { chainId, from, at }: PaidBefore): string {
  const to = formatAddress(state.payment?.recipient ?? "");
  const when = at === undefined ? "" : `, ${dateText(at)}`;
  return `${paymentText(state)} arrived at ${to} on ${getChainName(chainId)} from ${formatAddress(from)}${when}.`;
}

const explorerLink = (chainId: number, hash: string): string | undefined => {
  const explorer = supportedChains.find(({ id }) => id === chainId)?.explorerUrl;
  return explorer && `${explorer}/tx/${hash}`;
};

/** Each equal payment that arrived, with a link to it. */
export function PaidBeforeList({ state, paidBefore }: { state: ConsolidationState; paidBefore: PaidBefore[] }) {
  return paidBefore.map((one) => {
    const url = explorerLink(one.chainId, one.hash);
    return (
      <p key={one.hash}>
        {paidBeforeText(state, one)}{" "}
        {url && (
          <a href={url} target="_blank" rel="noreferrer" className="font-medium underline">
            View transaction
          </a>
        )}
      </p>
    );
  });
}

/** The same payment had arrived already: end this run, or pay them once more on purpose. */
export function PaidBeforeChoices({
  state,
  actions,
  onPayAgain,
  isDisabled,
  isStarting,
  ...obstacles
}: ChoicesProps & { onPayAgain: () => void }) {
  const isOff = isDisabled || isStarting;
  return (
    <div className="mt-2 w-full space-y-3">
      <Obstacles history={homeOf(state).history} {...obstacles} neededTo="send a second payment" />
      <div className={rowClass}>
        <Button onClick={actions.closeAsPaid} disabled={isOff} className={buttonClass}>
          Close, it's paid
        </Button>
        <Button
          variant="outline"
          onClick={onPayAgain}
          disabled={isOff || obstacles.missingSigners.length > 0}
          className={buttonClass}
        >
          Send a second payment
        </Button>
      </div>
    </div>
  );
}

const HASH = /^0x[0-9a-fA-F]{64}$/;

/**
 * Send again, or say it was sent. Neither happens by itself, and sending again asks a second time when both could go
 * through. After a send again the money can be gone, and then closing the run is the way out.
 */
export function UnsureChoices({
  state,
  actions,
  isDisabled,
  isStarting,
  startError,
  isInSafe = false,
  onCheckAgain,
  ...obstacles
}: ChoicesProps & {
  /** Looks whether it went through meanwhile. Offered while a node shows it waiting. */
  onCheckAgain?: () => void;
  /** It was a request in a Safe. That is never sent again from here: Continue looks what became of it. */
  isInSafe?: boolean;
}) {
  const [mode, setMode] = useState<"choose" | "ask" | "hash">("choose");
  // An error from before the hash was checked isn't about the hash.
  const [hasChecked, setHasChecked] = useState(false);
  const [hash, setHash] = useState("");
  const [hashError, setHashError] = useState<string | null>(null);
  const fieldId = useId();
  const errorId = useId();
  const isOff = isDisabled || isStarting;
  const pay = paymentStep(state);
  const isWaiting = pay !== undefined && (state.results[pay.id]?.error ?? pay.error)?.isWaiting === true;
  const wasSentAgain = (state.payment?.earlierTries?.length ?? 0) > 0;

  const sendAgain = () => {
    actions.sendAgain();
    setMode("choose");
  };
  const check = async (event: FormEvent) => {
    event.preventDefault();
    const value = hash.trim();
    if (!HASH.test(value)) {
      setHashError("Enter the transaction hash: 0x and 64 more letters and digits.");
      return;
    }
    setHashError(null);
    setHasChecked(true);
    await actions.confirmPaid(value as Hex);
  };
  const shownError = mode === "hash" ? (hashError ?? (hasChecked ? startError : null)) : null;
  const openHash = () => {
    setHasChecked(false);
    setHashError(null);
    setMode("hash");
  };

  return (
    <div className="mt-2 w-full space-y-3">
      <Obstacles
        history={homeOf(state).history}
        {...obstacles}
        startError={mode === "hash" ? null : startError}
        neededTo="continue"
      />
      {mode === "choose" && (
        <>
          <div className={rowClass}>
            {isWaiting && onCheckAgain && (
              <Button
                onClick={onCheckAgain}
                isLoading={isStarting}
                disabled={isOff || obstacles.missingSigners.length > 0}
                className={buttonClass}
              >
                Check again
              </Button>
            )}
            {!isInSafe && (
              <Button variant="outline" onClick={() => setMode("ask")} disabled={isOff} className={buttonClass}>
                Send again
              </Button>
            )}
            <Button variant="outline" onClick={openHash} disabled={isOff} className={buttonClass}>
              It was sent
            </Button>
          </div>
          {(wasSentAgain || isInSafe) && (
            <div className="space-y-2">
              <p>If you can't find it, close this payment. Nothing more is sent, and it stays marked as not certain.</p>
              <Button variant="outline" onClick={actions.closeWithoutOutcome} disabled={isOff} className={buttonClass}>
                Close this payment
              </Button>
            </div>
          )}
        </>
      )}
      {mode === "ask" && (
        <div className="space-y-2">
          <p className="font-medium">
            We can't stop the first payment. If it went through, or still does, both arrive and they are paid twice.
          </p>
          <div className={rowClass}>
            <Button onClick={sendAgain} disabled={isOff} className={buttonClass}>
              Send again anyway
            </Button>
            <Button variant="outline" onClick={() => setMode("choose")} className={buttonClass}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {mode === "hash" && (
        <form onSubmit={(event) => void check(event)} className="space-y-2" noValidate>
          <label htmlFor={fieldId} className="block font-medium">
            Transaction hash
          </label>
          <input
            id={fieldId}
            value={hash}
            onChange={(event) => setHash(event.target.value)}
            placeholder="0x…"
            spellCheck={false}
            autoComplete="off"
            aria-invalid={shownError ? true : undefined}
            aria-describedby={shownError ? errorId : undefined}
            className="h-11 w-full rounded-md border border-border bg-background px-3 font-mono text-sm text-foreground"
          />
          {shownError && (
            <p id={errorId} className="text-sm font-medium text-red-700 dark:text-red-400">
              {shownError}
            </p>
          )}
          <div className={rowClass}>
            <Button type="submit" isLoading={isStarting} disabled={isDisabled} className={buttonClass}>
              Check
            </Button>
            <Button type="button" variant="outline" onClick={() => setMode("choose")} className={buttonClass}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Result

/** "Sent 2,000.00 USDC", "Not sent", or that nobody can tell. */
export function paymentResultTitle(state: ConsolidationState): string {
  if (state.payment?.paidBefore) return "This payment had already arrived";
  const { payment, steps } = runOutcome(state);
  const fate = payment?.fate;
  if (payment && steps.get(payment.step.id)?.undone) return "The network undid this payment";
  if (fate === "done") return `Sent ${paymentText(state)}`;
  return fate === "unsure" && payment ? lookTitle(steps.get(payment.step.id)?.look, "this payment") : "Not sent";
}

/** Where to see the payment on the chain, once it went out. */
export function paymentLink(state: ConsolidationState): string | undefined {
  const [before] = state.payment?.paidBefore ?? [];
  if (before) return explorerLink(before.chainId, before.hash);
  const { payment: outcome, steps } = runOutcome(state);
  if (outcome?.fate !== "done") return undefined;
  const hash = steps.get(outcome.step.id)?.hash;
  return hash && explorerLink(outcome.step.chainId, hash);
}

export function CopyTransactionLink({ url, className }: { url: string; className?: string }) {
  return (
    <CopyLinkButton
      url={url}
      label="Copy transaction link"
      copiedLabel="Copied"
      variant="outline"
      className={cn("h-12 w-full md:h-[42px]", className)}
    />
  );
}
