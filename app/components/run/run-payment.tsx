import { Check, Copy, TriangleAlert } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { formatUnits, type Hex, isAddressEqual, zeroAddress } from "viem";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { supportedChains } from "~/data/supported-chains";
import { formatPaymentAmount } from "~/hooks/use-payment-form";
import { useTopUpSuggestion } from "~/hooks/use-top-up-suggestion";
import { formatExactAmount, gatheredAmount, paymentNeed, paymentStep } from "~/lib/payment";
import { paymentMayBeOut, withKeptMoney } from "~/lib/payment-topup";
import { runOutcome } from "~/lib/run-outcome";
import { priceKey } from "~/lib/run-record";
import { formatAdaptiveAmount, getChainName } from "~/lib/tokens";
import { type ConsolidationState, ERROR_CODES, type TokenAmount, type TransactionStep } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";
import { Obstacles } from "./run-layout";

/** "2,000.00 USDC": the exact amount of a payment. */
export function paymentText(state: ConsolidationState): string {
  const { decimals, symbol } = state.destinationToken;
  return `${formatExactAmount(state.payment?.amount ?? 0n, decimals)} ${symbol}`;
}

/** The price of one whole payment token, as saved for the run. */
function unitPrice(state: ConsolidationState): number | undefined {
  return state.prices?.[priceKey(state.destinationToken)];
}

/** "3.20 USDC": rounded up, so that adding it is enough. */
function missingText(state: ConsolidationState, missing: bigint): string {
  const { decimals, symbol } = state.destinationToken;
  return `${formatPaymentAmount(missing, decimals, unitPrice(state), "up")} ${symbol}`;
}

const warningClass =
  "rounded-xl border-yellow-600 bg-yellow-50 px-5 py-4 text-violet-500 dark:border-yellow-700 dark:bg-yellow-500/10 dark:text-foreground max-md:px-4 [&_[data-slot=alert-description]]:text-inherit [&_[data-slot=alert-title]]:line-clamp-none [&_[data-slot=alert-title]]:text-base [&_[data-slot=alert-title]]:font-semibold [&>svg]:translate-y-1 [&>svg]:text-yellow-900 dark:[&>svg]:text-yellow-500";
const buttonClass = "h-11 px-6 max-sm:h-12";
const rowClass = "mt-2 flex flex-wrap gap-3 max-sm:flex-col max-sm:pr-[3px]";

// ---------------------------------------------------------------------------------------------------------------------
// Review

/** The quotes of now give less than the payment: by how much, and back to the dashboard to add it. */
export function PlannedTooLittle({
  state,
  missing,
  onRaise,
}: {
  state: ConsolidationState;
  missing: bigint;
  onRaise: (missing: bigint) => void;
}) {
  return (
    <Alert className={warningClass}>
      <TriangleAlert />
      <AlertTitle>{`You need ${missingText(state, missing)} more`}</AlertTitle>
      <AlertDescription>
        <p>With the quotes of now, the tokens you picked give less than this payment needs. Nothing has been sent.</p>
        <Button asChild className={cn(buttonClass, "mt-2")}>
          <Link to="/dashboard" onClick={() => onRaise(missing)}>
            Go back and add it
          </Link>
        </Button>
      </AlertDescription>
    </Alert>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Paused

/** How a paused payment can go on. */
export interface PaymentActions {
  addTopUp: (source: TokenAmount) => void;
  keepMoney: () => void;
  /** Sends nothing and gives "ask-first" when the first try's nonce is used or unknown. */
  sendAgain: (evenIfPaidTwice?: boolean) => Promise<"ask-first" | undefined>;
  /** False when the hash isn't this payment; the reason is the start error. */
  confirmPaid: (hash: Hex) => Promise<boolean>;
  closeWithoutOutcome: () => void;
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
    return {
      title: "We can't tell if this payment was sent",
      message: "Check your wallet's activity before sending again.",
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
  const where = `${amount} is in your wallet on ${chain}.`;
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
  const source = suggestion && { ...suggestion.token, amount: suggestion.amount };
  const unit = source ? usdOf({ ...source, amount: 10n ** BigInt(source.decimals) }) : undefined;
  const sourceText = source && `${formatPaymentAmount(source.amount, source.decimals, unit, "up")} ${source.symbol}`;

  return (
    <div className="mt-2 w-full space-y-3">
      <Obstacles {...obstacles} neededTo="continue" />
      {isLoading ? (
        <p role="status">Looking for a token to add…</p>
      ) : (
        !source && (
          <p>
            {isTargetPriced
              ? "None of your tokens is enough on its own. Add funds to one of your wallets, then open this page again."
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
            {isStarting ? "Starting…" : `Add ${sourceText} from ${getChainName(source.chainId)}`}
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

const HASH = /^0x[0-9a-fA-F]{64}$/;

/**
 * Send again, or say it was sent. Neither happens by itself, and sending again asks a second time when both could go
 * through. After a send again the money can be gone, and then closing the run is the way out.
 */
export function UnsureChoices({ state, actions, isDisabled, isStarting, startError, ...obstacles }: ChoicesProps) {
  const [mode, setMode] = useState<"choose" | "ask" | "hash">("choose");
  // An error from before the hash was checked isn't about the hash.
  const [hasChecked, setHasChecked] = useState(false);
  const [hash, setHash] = useState("");
  const [hashError, setHashError] = useState<string | null>(null);
  const fieldId = useId();
  const errorId = useId();
  const isOff = isDisabled || isStarting;
  const wasSentAgain = (state.payment?.earlierTries?.length ?? 0) > 0;

  const sendAgain = async (evenIfPaidTwice: boolean) => {
    const answer = await actions.sendAgain(evenIfPaidTwice);
    // The second answer is final: it never asks a third time.
    setMode(answer === "ask-first" && !evenIfPaidTwice ? "ask" : "choose");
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
      <Obstacles {...obstacles} startError={mode === "hash" ? null : startError} neededTo="continue" />
      {mode === "choose" && (
        <>
          <div className={rowClass}>
            <Button variant="outline" onClick={() => void sendAgain(false)} disabled={isOff} className={buttonClass}>
              Send again
            </Button>
            <Button variant="outline" onClick={openHash} disabled={isOff} className={buttonClass}>
              It was sent
            </Button>
          </div>
          {wasSentAgain && (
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
          <p className="font-medium">If the first payment went through, they will be paid twice.</p>
          <div className={rowClass}>
            <Button onClick={() => void sendAgain(true)} disabled={isOff} className={buttonClass}>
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
  const fate = runOutcome(state).payment?.fate;
  if (fate === "done") return `Sent ${paymentText(state)}`;
  return fate === "unsure" ? "We can't tell if this payment was sent" : "Not sent";
}

/** Where to see the payment on the chain, once it went out. */
export function paymentLink(state: ConsolidationState): string | undefined {
  const { payment: outcome, steps } = runOutcome(state);
  if (outcome?.fate !== "done") return undefined;
  const hash = steps.get(outcome.step.id)?.hash;
  const explorer = supportedChains.find(({ id }) => id === outcome.step.chainId)?.explorerUrl;
  return hash && explorer ? `${explorer}/tx/${hash}` : undefined;
}

export function CopyTransactionLink({ url }: { url: string }) {
  const [isCopied, setIsCopied] = useState(false);
  useEffect(() => {
    if (!isCopied) return;
    const timer = setTimeout(() => setIsCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [isCopied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setIsCopied(true);
    } catch (error) {
      console.warn("[run] can't copy the link", error);
    }
  };
  const Icon = isCopied ? Check : Copy;
  return (
    <Button variant="outline" onClick={() => void copy()} className="h-12 w-full md:h-[42px]">
      <Icon aria-hidden className="size-4" />
      <span aria-live="polite">{isCopied ? "Copied" : "Copy transaction link"}</span>
    </Button>
  );
}
