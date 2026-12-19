import { ChevronDown } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { AddressDisplayAvatar, AddressDisplayRoot, AddressDisplayText } from "~/components/address";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenDisplayAmount, TokenDisplayIcon, TokenDisplayRoot, TokenDisplaySymbol } from "~/components/token";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import { formatExactAmount } from "~/lib/payment";
import { type PaymentOutcome, type Received, runOutcome, type SourceOutcome } from "~/lib/run-outcome";
import { receiverTitle, runTotals, tokenText, usdValue } from "~/lib/run-totals";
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

/** What became of a source, next to its wallet when it is about all of it, and below it when it is about a part. */
function sourceRemarks(source: SourceOutcome, tense: "will" | "did"): { label?: string; notes: string[] } {
  const { token, forFees, forFeesElsewhere, feeChainIds, kept, unsure, short } = source;
  const text = (amount: bigint) => tokenText({ ...token, amount });
  const all = token.amount - forFees - forFeesElsewhere;
  const label =
    all === 0n
      ? undefined
      : kept === all
        ? tense === "will"
          ? "Stays here"
          : "Not moved"
        : unsure === all
          ? "Not sure if sent"
          : short === all
            ? "Not used"
            : undefined;
  const notes: string[] = [];
  if (!label) {
    if (kept > 0n) notes.push(`${text(kept)} ${tense === "will" ? "stays" : "stayed"} in this wallet`);
    if (unsure > 0n) notes.push(`We can't tell if ${text(unsure)} was sent`);
    if (short > 0n) notes.push(`${text(short)} wasn't used: the wallet held less`);
  }
  if (forFees > 0n) notes.push(`${text(forFees)} kept for network fees`);
  if (forFeesElsewhere > 0n) {
    const chains = new Intl.ListFormat("en").format(feeChainIds.map(getChainName));
    notes.push(`${text(forFeesElsewhere)} used for network fees on ${chains}`);
  }
  return { label, notes };
}

/** What goes in and what comes out, side by side when there is room. */
export function RunAmounts({ state, tense, isPlanning = false, isReview = false }: RunAmountsProps) {
  const formatFiat = useFormatFiat();
  const { usedUsd } = runTotals(state);
  const { sources, received, payment } = runOutcome(state);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 md:grid-cols-2">
      <AmountSection title={tense === "will" ? "You use" : "You used"} value={isPlanning ? undefined : usedUsd}>
        {sources.map((source) => {
          const { token, forFees, forFeesElsewhere } = source;
          const used = { ...token, amount: isPlanning ? token.amount : token.amount - forFees - forFeesElsewhere };
          const value = usdValue(state, used);
          return (
            <AmountCard
              key={getTokenId(token)}
              token={token}
              amount={<TokenDisplayAmount amount={used.amount} />}
              value={value !== undefined && formatFiat(value)}
              {...(isPlanning ? {} : sourceRemarks(source, tense))}
            />
          );
        })}
      </AmountSection>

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

/** The recipient of a payment and the exact amount: nothing is approximate about it. */
function PaidCard({
  state,
  received,
  isReview,
}: {
  state: ConsolidationState;
  received: Received | null;
  isReview: boolean;
}) {
  const formatFiat = useFormatFiat();
  const connected = useConnectedAddresses();
  const { destinationToken, payment } = state;
  if (!payment) return null;
  const isOwn = connected.some((address) => address.toLowerCase() === payment.recipient.toLowerCase());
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
      label={!isOwn && "External"}
      // Whoever sends money away has to be able to check every character. Once it started, that is one tap away.
      fullAddress={isReview ? "shown" : "on-tap"}
    />
  );
}

/** What a payment gathered beyond its amount, in the wallet that gathered it. */
function KeptSection({
  state,
  payment,
  tense,
}: {
  state: ConsolidationState;
  payment: PaymentOutcome;
  tense: "will" | "did";
}) {
  const formatFiat = useFormatFiat();
  if (!payment.stays || (payment.fate !== "done" && payment.fate !== "open")) return null;
  const kept = { ...state.destinationToken, amount: payment.stays };
  const approximately = tense === "will" || payment.isEstimate ? "~" : "";
  const value = usdValue(state, kept);
  return (
    <AmountSection title={tense === "will" ? "You keep" : "You kept"}>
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
}

function ReceivedCard({ state, tense, received }: ReceivedCardProps) {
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
      fullAddress={isExternal || destinationToken.railgunAddress !== undefined ? "shown" : undefined}
    />
  );
}

function AmountSection({ title, value, children }: { title: string; value?: number; children: ReactNode }) {
  const formatFiat = useFormatFiat();
  return (
    <section aria-label={title} className="min-w-0">
      <div className="mb-2 flex items-baseline justify-between gap-3 pr-3.5 text-sm font-semibold">
        <h2>{title}</h2>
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
  notes?: string[];
  /** The whole address below the chain, always or after a tap. Without it only the short one shows. */
  fullAddress?: "shown" | "on-tap";
}

function AmountCard({ token, amount, value, label, notes, fullAddress }: AmountCardProps) {
  const [isOpen, setIsOpen] = useState(false);
  const fullAddressId = useId();
  const showFullAddress = fullAddress === "shown" || (fullAddress === "on-tap" && isOpen);
  const chainName = getChainName(token.chainId);
  const pill = label && (
    <span className="rounded-md bg-violet-50 px-1.5 py-px text-xs font-semibold whitespace-nowrap text-violet-500 dark:bg-violet-400 dark:text-white">
      {label}
    </span>
  );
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
          <div className="flex min-w-0 items-center gap-1 text-sm leading-5 font-semibold">
            {amount} <TokenDisplaySymbol />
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
            {pill}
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
