import { ChevronDown } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { formatUnits } from "viem";
import { InfoTip } from "~/components/ui/info-tip";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import { formatExactAmount } from "~/lib/payment";
import { runOutcome } from "~/lib/run-outcome";
import { runScope } from "~/lib/run-scope";
import { costLabel, keptTitle, receiverTitle, runTotals, stepCosts, usedTitle } from "~/lib/run-totals";
import { formatAdaptiveAmount } from "~/lib/tokens";
import type { ConsolidationState } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";
import { AmountSection, PaidCard, ReceivedCard, UsedSection } from "./run-amounts";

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
    if (certainty !== "exact") return "Not confirmed";
    // Another transaction may have paid them.
    if (state.payment.placeUnknown && amount === 0n) return "Nothing from this request";
    if (state.payment.paidBefore && amount === 0n) return "Nothing from this run";
    return amount === 0n ? "Nothing" : `${formatExactAmount(amount, decimals)} ${symbol}`;
  }
  if (certainty === "less-than-planned") return "Less than planned";
  if (certainty === "unknown" || (certainty === "at-least" && amount === 0n)) return "Not confirmed";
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
  /** There is no plan yet, so nobody knows what will arrive. */
  isPlanning?: boolean;
  /** Nothing has been sent yet, so the recipient of a payment can still be checked. */
  isReview?: boolean;
  /** What is going on, above the amounts. */
  heading?: ReactNode;
  /** The buttons and what belongs to them. */
  children?: ReactNode;
}

/** What goes in, what it costs and what comes out, as one sum, with the heading and buttons of the run. */
export function RunSummary({ state, tense, isPlanning = false, isReview = false, heading, children }: RunSummaryProps) {
  const lines = useTotalLines(state, tense);
  const received = isPlanning ? null : runOutcome(state).received;
  return (
    <div className="rounded-xl border border-border bg-card px-5 py-4 text-card-foreground max-md:px-4">
      <section aria-label="Summary">
        {heading}
        <div data-flat className="space-y-3 *:not-first:border-t *:not-first:border-border/60 *:not-first:pt-3">
          <UsedSection state={state} tense={tense} isPlanning={isPlanning} isShortened />
          {!isPlanning && lines.length > 0 && (
            <dl className="text-sm tabular-nums">
              <TotalLines lines={lines} isOpen={isReview} />
            </dl>
          )}
          <AmountSection
            title={receiverTitle(state, tense)}
            value={
              // The amount of a payment is known from the start.
              !isPlanning ? (
                receivedText(state, tense)
              ) : state.payment ? (
                `${formatExactAmount(state.payment.amount, state.destinationToken.decimals)} ${state.destinationToken.symbol}`
              ) : (
                <Skeleton className="h-4 w-24" />
              )
            }
          >
            {state.payment ? (
              <PaidCard state={state} received={received} isReview={isReview} isAmountAbove />
            ) : (
              <ReceivedCard state={state} tense={tense} received={received} isAmountAbove />
            )}
          </AmountSection>
        </div>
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

type Line = [label: string, value: string, parts?: Line[]];

/** What is between what goes in and what comes out. A line whose price isn't known is left out. */
function useTotalLines(state: ConsolidationState, tense: "will" | "did"): Line[] {
  const formatFiat = useFormatFiat();
  const parts = stepCosts(state).map(({ step, usd, share }): Line => {
    const percent = share !== undefined && share >= 0.0005 ? ` ·\u00a0${(share * 100).toFixed(1)}%` : "";
    return [step ? `${costLabel(step)}${percent}` : "Other", changeText(-usd, formatFiat)];
  });
  const { notMovedUsd, feesAndPriceUsd, networkFeesUsd } = runTotals(state);
  const outcome = runOutcome(state);
  const leftovers = outcome.leftovers.filter(({ kind }) => kind !== "unsure" && kind !== "short");
  const networkFee = !networkFeesUsd ? undefined : feeText(networkFeesUsd, formatFiat);
  const lines: [label: string, value: string | false | undefined, parts?: Line[]][] = [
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
    ["Fees and price changes", feesAndPriceUsd !== undefined && changeText(-feesAndPriceUsd, formatFiat), parts],
    // Always an estimate: what the wallet really paid isn't saved.
    ["Network fees", networkFee && (networkFee.startsWith("<") ? networkFee : `~${networkFee}`)],
    ...staysLine(state, outcome.payment, tense),
  ];
  return lines.filter((line): line is Line => !!line[1]);
}

function TotalLines({ lines, isOpen = false }: { lines: Line[]; isOpen?: boolean }) {
  return lines.map(([label, value, parts]) =>
    parts?.length ? (
      <DividedLine key={label} label={label} value={value} parts={parts} startsOpen={isOpen} />
    ) : (
      <div key={label} className="flex justify-between gap-4 py-[3px] text-muted-foreground">
        <dt>{label}</dt>
        <dd className="text-right">{value}</dd>
      </div>
    ),
  );
}

/** A line that opens into where the money goes. */
function DividedLine({
  label,
  value,
  parts,
  startsOpen,
}: {
  label: string;
  value: string;
  parts: Line[];
  startsOpen: boolean;
}) {
  const [isOpen, setIsOpen] = useState(startsOpen);
  const id = useId();
  return (
    <div className="flex flex-wrap justify-between gap-x-4 py-[3px] text-muted-foreground">
      <dt className="relative flex items-center gap-1.5 hover:text-foreground">
        <button
          type="button"
          aria-expanded={isOpen}
          aria-controls={isOpen ? id : undefined}
          onClick={() => setIsOpen(!isOpen)}
          // It reaches over the arrow, which comes after the (i).
          className="cursor-pointer rounded-sm outline-none after:absolute after:inset-0 focus-visible:ring-2 focus-visible:ring-ring"
        >
          {label}
        </button>
        <InfoTip about="fees and price changes" className="z-10">
          Compared with market prices. It includes what exchanges, bridges and Octocash charge, and the lower price that
          a large swap gets.
        </InfoTip>
        <ChevronDown aria-hidden className={cn("pointer-events-none size-3.5 shrink-0", isOpen && "rotate-180")} />
      </dt>
      <dd className="text-right">{value}</dd>
      {isOpen && (
        <dd id={id} className="mt-1 mb-1.5 w-full space-y-1 border-l-2 border-border pl-3 text-[13px] leading-[18px]">
          {parts.map(([part, amount], index) => (
            <p key={index} className="flex justify-between gap-4">
              <span>{part}</span> <span className="shrink-0">{amount}</span>
            </p>
          ))}
        </dd>
      )}
    </div>
  );
}

/** The sum of a run, line by line. */
export function RunTotalsList({ state, tense, receiver = receiverTitle(state, tense) }: RunTotalsListProps) {
  const formatFiat = useFormatFiat();
  const { usedUsd } = runTotals(state);
  const used: Line[] = usedUsd === undefined ? [] : [[usedTitle(state, tense), formatFiat(usedUsd)]];
  const shown = [...used, ...useTotalLines(state, tense)];

  return (
    <dl className="text-sm tabular-nums">
      <TotalLines lines={shown} />
      <div
        className={`flex justify-between gap-4 font-semibold ${shown.length > 0 ? "mt-1.5 border-t border-border/60 pt-2.5" : ""}`}
      >
        <dt>{receiver}</dt>
        <dd className="min-w-0 text-right wrap-anywhere">{receivedText(state, tense)}</dd>
      </div>
    </dl>
  );
}
