import { ChevronDown } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { AddressDisplayAvatar, AddressDisplayRoot, AddressDisplayText } from "~/components/address";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenDisplayAmount, TokenDisplayIcon, TokenDisplayRoot, TokenDisplaySymbol } from "~/components/token";
import { Pill } from "~/components/ui/pill";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import { formatExactAmount } from "~/lib/payment";
import { type PaymentOutcome, type Received, runOutcome, type SourceOutcome } from "~/lib/run-outcome";
import { holderWord } from "~/lib/run-scope";
import { keptTitle, receiverTitle, runTotals, tokenText, usdValue, usedTitle } from "~/lib/run-totals";
import { getChainName, getTokenId } from "~/lib/tokens";
import type { ConsolidationState, TokenAmount } from "~/lib/types";
import { cn } from "~/lib/utils";

interface RunAmountsProps {
  /** With prices: the saved ones, or for a draft the ones of now. */
  state: ConsolidationState;
  /** "did" once the run is over; until then what arrives is an estimate. */
  tense: "will" | "did";
  /** There is no plan yet, so nobody knows what will arrive. */
  isPlanning?: boolean;
  /** Nothing has been sent yet, so the recipient of a payment can still be checked. */
  isReview?: boolean;
}

/**
 * What became of a source: a word when it is about all of it, and a line below when it is about a part. What didn't go
 * as planned stands next to the amount.
 */
function sourceRemarks(
  source: SourceOutcome,
  tense: "will" | "did",
  holder: "Safe" | "wallet",
): { label?: string; warning?: string; notes: string[] } {
  const { token, forFees, forFeesElsewhere, feeChainIds, kept, unsure, short } = source;
  const text = (amount: bigint) => tokenText({ ...token, amount });
  const all = token.amount - forFees - forFeesElsewhere;
  const isAllKept = all > 0n && kept === all;
  const label = isAllKept && tense === "will" ? "Stays here" : undefined;
  const warning =
    all === 0n || label
      ? undefined
      : isAllKept
        ? source.isPlaceUnknown
          ? "Not used here"
          : "Not moved"
        : unsure === all
          ? "Not sure if sent"
          : short === all
            ? "Not used"
            : undefined;
  const notes: string[] = [];
  if (!label && !warning) {
    if (kept > 0n) {
      const stays = tense === "will" ? "stays" : "stayed";
      notes.push(source.isPlaceUnknown ? `${text(kept)} wasn't used here` : `${text(kept)} ${stays} in this ${holder}`);
    }
    if (unsure > 0n) notes.push(`We can't tell if ${text(unsure)} was sent`);
    if (short > 0n) notes.push(`${text(short)} wasn't used: the ${holder} held less`);
  }
  if (forFees > 0n) notes.push(`${text(forFees)} kept for network fees`);
  if (forFeesElsewhere > 0n) {
    const chains = new Intl.ListFormat("en").format(feeChainIds.map(getChainName));
    notes.push(`${text(forFeesElsewhere)} used for network fees on ${chains}`);
  }
  return { label, warning, notes };
}

/** What goes in and what comes out, side by side when there is room. */
export function RunAmounts({ state, tense, isPlanning = false, isReview = false }: RunAmountsProps) {
  const { received, payment } = runOutcome(state);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 md:grid-cols-2">
      <UsedSection state={state} tense={tense} isPlanning={isPlanning} />

      <div className="space-y-6">
        <AmountSection title={receiverTitle(state, tense)}>
          {state.payment ? (
            <PaidCard state={state} received={isPlanning ? null : received} isReview={isReview} />
          ) : (
            <ReceivedCard state={state} tense={tense} received={isPlanning ? null : received} />
          )}
        </AmountSection>
        {!isPlanning && payment && <KeptSection state={state} payment={payment} tense={tense} />}
      </div>
    </div>
  );
}

/** Each selected token, and what became of it. */
export function UsedSection({
  state,
  tense,
  isPlanning = false,
  heading,
}: Pick<RunAmountsProps, "state" | "tense" | "isPlanning"> & Pick<AmountSectionProps, "heading">) {
  const formatFiat = useFormatFiat();
  const { usedUsd } = runTotals(state);
  return (
    <AmountSection title={usedTitle(state, tense)} value={isPlanning ? undefined : usedUsd} heading={heading}>
      {runOutcome(state).sources.map((source) => {
        const { token, forFees, forFeesElsewhere } = source;
        const used = { ...token, amount: isPlanning ? token.amount : token.amount - forFees - forFeesElsewhere };
        const value = usdValue(state, used);
        return (
          <AmountCard
            key={getTokenId(token)}
            token={token}
            amount={<TokenDisplayAmount amount={used.amount} />}
            value={value !== undefined && formatFiat(value)}
            {...(isPlanning ? {} : sourceRemarks(source, tense, holderWord(state, token.walletAddress)))}
          />
        );
      })}
    </AmountSection>
  );
}

/** The recipient of a payment and the exact amount: nothing is approximate about it. */
export function PaidCard({
  state,
  received,
  isReview = false,
  isExternal,
}: {
  state: ConsolidationState;
  received: Received | null;
  isReview?: boolean;
  /** Without it: every recipient that isn't known to be the person's own. */
  isExternal?: boolean;
}) {
  const formatFiat = useFormatFiat();
  const connected = useConnectedAddresses();
  const { destinationToken, payment } = state;
  if (!payment) return null;
  // What was saved at the start wins; an earlier record doesn't say, so it is judged by the wallets connected now.
  const isOwn =
    payment.recipientIsOwn ?? connected.some((address) => address.toLowerCase() === payment.recipient.toLowerCase());
  const amount = received?.certainty === "exact" ? received.amount : 0n;
  const value = amount > 0n ? usdValue(state, { ...destinationToken, amount }) : undefined;
  return (
    <AmountCard
      token={{ ...destinationToken, amount, walletAddress: payment.recipient }}
      amount={
        !received ? (
          <span>{formatExactAmount(payment.amount, destinationToken.decimals)}</span>
        ) : received.certainty !== "exact" ? (
          <span>Not certain:</span>
        ) : amount === 0n ? (
          <span>Not sent:</span>
        ) : (
          <span>{formatExactAmount(amount, destinationToken.decimals)}</span>
        )
      }
      value={value !== undefined && formatFiat(value)}
      label={(isExternal ?? !isOwn) && "External"}
      // Whoever sends money away has to be able to check every character. Once it started, that is one tap away.
      fullAddress={isReview ? "shown" : "on-tap"}
    />
  );
}

/** What a payment gathered beyond its amount, in the wallet that gathered it. */
export function KeptSection({
  state,
  payment,
  tense,
  heading,
}: {
  state: ConsolidationState;
  payment: PaymentOutcome;
  tense: "will" | "did";
} & Pick<AmountSectionProps, "heading">) {
  const formatFiat = useFormatFiat();
  if (!payment.stays || (payment.fate !== "done" && payment.fate !== "open")) return null;
  const kept = { ...state.destinationToken, amount: payment.stays };
  const approximately = tense === "will" || payment.isEstimate ? "~" : "";
  const value = usdValue(state, kept);
  return (
    <AmountSection title={keptTitle(state, tense)} heading={heading}>
      <AmountCard
        token={kept}
        amount={
          <span>
            {approximately}
            <TokenDisplayAmount amount={kept.amount} />
          </span>
        }
        value={value !== undefined && `${approximately}${formatFiat(value)}`}
      />
    </AmountSection>
  );
}

interface ReceivedCardProps {
  state: ConsolidationState;
  tense: "will" | "did";
  /** Null while nobody knows. */
  received: Received | null;
  /** How to show an address that isn't the person's own. */
  fullAddress?: AmountCardProps["fullAddress"];
}

export function ReceivedCard({ state, tense, received, fullAddress = "shown" }: ReceivedCardProps) {
  const formatFiat = useFormatFiat();
  const { destinationToken } = state;
  const isExternal = state.destinationIsOwn === false;
  const approximately = tense === "will" ? "~" : "";
  const isAtLeast = received?.certainty === "at-least" && received.amount > 0n;
  const isExact = received?.certainty === "exact";
  const value = isExact ? usdValue(state, { ...destinationToken, amount: received.amount }) : undefined;

  return (
    <AmountCard
      token={{
        ...destinationToken,
        amount: received?.amount ?? 0n,
        walletAddress: (destinationToken.railgunAddress as `0x${string}`) ?? destinationToken.walletAddress,
      }}
      amount={
        !received ? (
          <Skeleton className="h-4 w-20" />
        ) : isExact || isAtLeast ? (
          <span>
            {isAtLeast && "At least "}
            {approximately}
            <TokenDisplayAmount amount={received.amount} />
          </span>
        ) : (
          <span>{received.certainty === "less-than-planned" ? "Less than planned:" : "Not certain:"}</span>
        )
      }
      value={value !== undefined && `${approximately}${formatFiat(value)}`}
      label={isExternal && "External"}
      // Whoever sends money away has to be able to check every character.
      fullAddress={isExternal || destinationToken.railgunAddress !== undefined ? fullAddress : undefined}
    />
  );
}

interface AmountSectionProps {
  title: string;
  value?: number;
  /** Deeper where the section is a part of something with a heading of its own. */
  heading?: "h2" | "h3";
  children: ReactNode;
}

export function AmountSection({ title, value, heading: Heading = "h2", children }: AmountSectionProps) {
  const formatFiat = useFormatFiat();
  return (
    <section aria-label={title} className="min-w-0">
      <div className="mb-2 flex items-baseline justify-between gap-3 pr-3.5 text-sm font-semibold">
        <Heading>{title}</Heading>
        {value !== undefined && <span className="tabular-nums">{formatFiat(value)}</span>}
      </div>
      <ul className="space-y-2">{children}</ul>
    </section>
  );
}

interface AmountCardProps {
  token: TokenAmount;
  amount: ReactNode;
  value: ReactNode;
  /** A word about this card next to the wallet. */
  label?: string | false;
  /** A word next to the amount about what didn't go as planned. */
  warning?: string;
  notes?: string[];
  /** The whole address below the chain, always or after a tap. Without it only the short one shows. */
  fullAddress?: "shown" | "on-tap";
}

export function AmountCard({ token, amount, value, label, warning, notes, fullAddress }: AmountCardProps) {
  const [isOpen, setIsOpen] = useState(false);
  const fullAddressId = useId();
  const showFullAddress = fullAddress === "shown" || (fullAddress === "on-tap" && isOpen);
  const chainName = getChainName(token.chainId);
  return (
    <li className="rounded-lg border border-border bg-card px-3.5 py-3 text-card-foreground">
      <TokenDisplayRoot
        tokenAddress={token.token}
        chainId={token.chainId}
        symbol={token.symbol}
        decimals={token.decimals}
        name={token.name || token.symbol}
        className="gap-3"
      >
        <div aria-hidden className="relative shrink-0">
          <TokenDisplayIcon className="size-7" />
          <ChainIcon chain={chainName} className="absolute -right-1 -bottom-1 size-4 ring-2 ring-card" />
        </div>
        <div className="min-w-0 flex-1">
          {/* A long name gives way, not the amount. */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <div className="flex min-w-0 items-center gap-1 text-sm leading-5 font-semibold *:first:max-w-full *:first:shrink-0">
              {amount} <TokenDisplaySymbol />
            </div>
            {warning && <Pill tone="warning">{warning}</Pill>}
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 text-[13px] leading-[18px] text-muted-foreground">
            <span>{chainName}</span> <span aria-hidden>·</span>{" "}
            {fullAddress !== "shown" && (
              <AddressDisplayRoot address={token.walletAddress} className="gap-1.5">
                <AddressDisplayAvatar className="size-3.5" />
                {fullAddress === "on-tap" ? (
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-controls={isOpen ? fullAddressId : undefined}
                    onClick={() => setIsOpen(!isOpen)}
                    // A finger needs more room than the line has.
                    className="relative flex min-w-0 cursor-pointer items-center gap-0.5 rounded-sm outline-none after:absolute after:-inset-x-2 after:-inset-y-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <AddressDisplayText />
                    <span className="sr-only">, full address</span>
                    <ChevronDown aria-hidden className={cn("size-3.5 shrink-0", isOpen && "rotate-180")} />
                  </button>
                ) : (
                  <AddressDisplayText />
                )}
              </AddressDisplayRoot>
            )}
            {label && <Pill>{label}</Pill>}
          </div>
          {showFullAddress && (
            <AddressDisplayRoot address={token.walletAddress} className="mt-1 items-start gap-1.5">
              {/* After a tap the icon is already next to the short one. */}
              {fullAddress === "shown" && <AddressDisplayAvatar className="mt-0.5 size-3.5 shrink-0" />}
              <span id={fullAddressId} className="min-w-0 font-mono text-xs break-all text-foreground">
                {token.walletAddress}
              </span>
            </AddressDisplayRoot>
          )}
          {notes?.map((note) => (
            <p key={note} className="text-[13px] leading-[18px] text-muted-foreground">
              {note}
            </p>
          ))}
        </div>
        {value && <div className="shrink-0 text-sm tabular-nums">{value}</div>}
      </TokenDisplayRoot>
    </li>
  );
}
