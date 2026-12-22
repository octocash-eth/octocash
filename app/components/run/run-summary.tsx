import type { ReactNode } from "react";
import { formatUnits } from "viem";
import { useFormatFiat } from "~/context/currency-provider";
import { formatExactAmount } from "~/lib/payment";
import { runOutcome } from "~/lib/run-outcome";
import { runScope } from "~/lib/run-scope";
import { keptTitle, receiverTitle, runTotals, usedTitle } from "~/lib/run-totals";
import { formatAdaptiveAmount } from "~/lib/tokens";
import type { ConsolidationState } from "~/lib/types";
import { formatAddress } from "~/lib/utils";

/** A fee of less than a cent isn't free. */
export function feeText(usd: number, formatFiat: (usd: number) => string): string {
  return usd > 0 && usd < 0.005 ? `<${formatFiat(0.01)}` : formatFiat(usd);
}

/** Less money is "-$6.67", more is "+$6.67". */
function changeText(usd: number, formatFiat: (usd: number) => string): string {
  if (Math.abs(usd) < 0.005) return formatFiat(0);
  return `${usd > 0 ? "+" : ""}${formatFiat(usd)}`;
}

/** "5,269.75 USDC", or how much of that is certain. A payment's amount is exact, to the last decimal. */
export function receivedText(state: ConsolidationState, tense: "will" | "did"): string {
  const { amount, certainty } = runOutcome(state).received;
  const { decimals, symbol } = state.destinationToken;
  if (state.payment) {
    if (certainty !== "exact") return "Not certain";
    // Another transaction may have paid them.
    if (state.payment.placeUnknown && amount === 0n) return "Nothing from this request";
    if (state.payment.paidBefore && amount === 0n) return "Nothing from this run";
    return amount === 0n ? "Nothing" : `${formatExactAmount(amount, decimals)} ${symbol}`;
  }
  if (certainty === "less-than-planned") return "Less than planned";
  if (certainty === "unknown" || (certainty === "at-least" && amount === 0n)) return "Not certain";
  const text = `${tense === "will" ? "~" : ""}${formatAdaptiveAmount(Number(formatUnits(amount, decimals)))} ${symbol}`;
  return certainty === "at-least" ? `At least ${text}` : text;
}

/** "Stays in 0x7A3f..C8E2 ~6.75 USDC": what a payment gathered beyond its amount. */
function staysLine(
  state: ConsolidationState,
  payment: ReturnType<typeof runOutcome>["payment"],
  tense: "will" | "did",
): [string, string][] {
  if (!payment?.stays || (payment.fate !== "done" && payment.fate !== "open")) return [];
  const { decimals, symbol } = state.destinationToken;
  const approximately = tense === "will" || payment.isEstimate ? "~" : "";
  const amount = formatAdaptiveAmount(Number(formatUnits(payment.stays, decimals)));
  const label =
    runScope(state).kind === "safe"
      ? keptTitle(state, tense)
      : `${tense === "will" ? "Stays" : "Stayed"} in ${formatAddress(state.destinationToken.walletAddress)}`;
  return [[label, `${approximately}${amount} ${symbol}`]];
}

interface RunSummaryProps {
  state: ConsolidationState;
  tense: "will" | "did";
  /** What is going on, above the amounts. */
  heading?: ReactNode;
  /** The buttons and what belongs to them. */
  children?: ReactNode;
}

/** The sum of a run, with its heading and buttons. */
export function RunSummary({ state, tense, heading, children }: RunSummaryProps) {
  return (
    <div className="rounded-xl border border-border bg-card px-5 py-4 text-card-foreground max-md:px-4">
      <section aria-label="Summary">
        {heading}
        <RunTotalsList state={state} tense={tense} />
      </section>
      {children}
    </div>
  );
}

interface RunTotalsListProps {
  state: ConsolidationState;
  tense: "will" | "did";
  /** Another name for whoever gets the tokens. */
  receiver?: string;
}

/** The sum of a run, line by line. A line whose price isn't known is left out. */
export function RunTotalsList({ state, tense, receiver = receiverTitle(state, tense) }: RunTotalsListProps) {
  const formatFiat = useFormatFiat();
  const { usedUsd, notMovedUsd, feesAndPriceUsd, networkFeesUsd } = runTotals(state);
  const outcome = runOutcome(state);
  const leftovers = outcome.leftovers.filter(({ kind }) => kind !== "unsure" && kind !== "short");
  const networkFee = !networkFeesUsd ? undefined : feeText(networkFeesUsd, formatFiat);
  const lines: [label: string, value: string | false | undefined][] = [
    [usedTitle(state, tense), usedUsd !== undefined && formatFiat(usedUsd)],
    // A bridge or an earlier step did move it, when it isn't where it was.
    [
      leftovers.every(({ kind }) => kind === "kept")
        ? "Not moved"
        : // What was gathered for a payment that wasn't sent is still with the person.
          state.payment && leftovers.every(({ kind }) => kind === "kept" || kind === "halfway")
          ? runScope(state).kind === "safe"
            ? "Not used"
            : tense === "will"
              ? "Stays with you"
              : "Stayed with you"
          : leftovers.every(({ kind }) => kind === "arriving")
            ? "Arrives by itself"
            : "Not arrived",
      notMovedUsd !== undefined && notMovedUsd >= 0.005 && changeText(-notMovedUsd, formatFiat),
    ],
    ["Fees and price changes", feesAndPriceUsd !== undefined && `${changeText(-feesAndPriceUsd, formatFiat)}`],
    // Always an estimate: what the wallet really paid isn't saved.
    ["Network fees", networkFee && (networkFee.startsWith("<") ? networkFee : `~${networkFee}`)],
    ...staysLine(state, outcome.payment, tense),
  ];
  const shown = lines.filter(([, value]) => value);

  return (
    <dl className="text-sm tabular-nums">
      {shown.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-4 py-[3px] text-muted-foreground">
          <dt>{label}</dt>
          <dd className="text-right">{value}</dd>
        </div>
      ))}
      <div
        className={`flex justify-between gap-4 font-semibold ${shown.length > 0 ? "mt-1.5 border-t border-border/60 pt-2.5" : ""}`}
      >
        <dt>{receiver}</dt>
        <dd className="min-w-0 text-right wrap-anywhere">{receivedText(state, tense)}</dd>
      </div>
    </dl>
  );
}
