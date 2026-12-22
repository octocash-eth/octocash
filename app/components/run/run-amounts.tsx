import { ChevronDown, Loader2 } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { formatUnits, isAddress } from "viem";
import { useEnsName } from "wagmi";
import { AddressDisplayAvatar, AddressDisplayRoot, AddressDisplayText } from "~/components/address";
import { AddressLink, addressUrl } from "~/components/address/address-link";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenDisplayAmount, TokenDisplayIcon, TokenDisplayRoot, TokenDisplaySymbol } from "~/components/token";
import { InfoTip } from "~/components/ui/info-tip";
import { Pill } from "~/components/ui/pill";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import { lookChip, lookNote } from "~/lib/look-words";
import { formatExactAmount } from "~/lib/payment";
import { type PaymentOutcome, type Received, runOutcome, type SourceOutcome } from "~/lib/run-outcome";
import { holderWord } from "~/lib/run-scope";
import { keptTitle, runTotals, tokenText, usdValue, usedTitle } from "~/lib/run-totals";
import { formatAdaptiveAmount, getChainName, getTokenId } from "~/lib/tokens";
import type { ConsolidationState, TokenAmount } from "~/lib/types";
import { cn } from "~/lib/utils";
import { type AmountEditing, EditAmount, EditAmountButton } from "./edit-amount";

interface UsedSectionProps extends Pick<AmountSectionProps, "heading"> {
  /** With prices: the saved ones, or for a draft the ones of now. */
  state: ConsolidationState;
  /** "did" once the run is over; until then what arrives is an estimate. */
  tense: "will" | "did";
  /** There is no plan yet, so nobody knows what will arrive. */
  isPlanning?: boolean;
  /** Shows the first few of many, and those with something to say. */
  isShortened?: boolean;
  /** To change how much of each token is used. */
  editing?: AmountEditing;
}

/** One more than this isn't worth hiding. */
const SHORT_LIST = 4;

/** A few words next to an amount. */
interface Chip {
  text: string;
  /** For what didn't go as planned. */
  isWarning?: boolean;
  /** The rest of it, behind an (i). */
  why?: string;
}

interface Remarks {
  chips: Chip[];
  /** The chain is being asked what became of it. */
  isChecking: boolean;
  feeNotes: string[];
}

/**
 * What became of a source, next to its amount: a word when it is about all of it, and with how much when it is about a
 * part. What pays for network fees is as it should be, so that is only an (i).
 */
function sourceRemarks(source: SourceOutcome, tense: "will" | "did", holder: "Safe" | "wallet"): Remarks {
  const { token, forFees, forFeesElsewhere, feeChainIds, kept, unsure, short, look, isPlaceUnknown } = source;
  const text = (amount: bigint) => tokenText({ ...token, amount });
  const number = (amount: bigint) => formatAdaptiveAmount(Number(formatUnits(amount, token.decimals)), 0);
  const all = token.amount - forFees - forFeesElsewhere;
  const isChecking = unsure > 0n && look === "checking";
  const chips: Chip[] = [];
  if (kept > 0n && kept === all) {
    chips.push(
      tense === "will"
        ? { text: "Stays here" }
        : { text: isPlaceUnknown ? "Not used here" : "Not moved", isWarning: true },
    );
  } else if (kept > 0n) {
    chips.push(
      tense === "will"
        ? { text: `${number(kept)} stays here` }
        : isPlaceUnknown
          ? { text: `${number(kept)} not used`, isWarning: true, why: `${text(kept)} wasn't used here.` }
          : { text: `${number(kept)} stayed`, isWarning: true, why: `${text(kept)} stayed in this ${holder}.` },
    );
  }
  if (unsure > 0n && !isChecking) {
    chips.push(
      unsure === all
        ? { text: lookChip(look), isWarning: true }
        : {
            text: `${number(unsure)} ${lowerFirst(lookChip(look))}`,
            isWarning: true,
            why: lookNote(look, text(unsure)),
          },
    );
  }
  if (short > 0n) {
    chips.push(
      short === all
        ? { text: "Not used", isWarning: true }
        : {
            text: `${number(short)} not used`,
            isWarning: true,
            why: `${text(short)} wasn't used: the ${holder} held less.`,
          },
    );
  }
  const feeNotes: string[] = [];
  if (forFees > 0n) feeNotes.push(`${text(forFees)} kept for network fees`);
  if (forFeesElsewhere > 0n) {
    const chains = new Intl.ListFormat("en").format(feeChainIds.map(getChainName));
    feeNotes.push(`${text(forFeesElsewhere)} used for network fees on ${chains}`);
  }
  return { chips, isChecking, feeNotes };
}

const EXTERNAL: Chip = { text: "External" };

const lowerFirst = (text: string) => text[0].toLowerCase() + text.slice(1);

/** Each selected token, and what became of it. */
export function UsedSection({
  state,
  tense,
  isPlanning = false,
  heading,
  isShortened = false,
  editing,
}: UsedSectionProps) {
  const formatFiat = useFormatFiat();
  const [isOpen, setIsOpen] = useState(false);
  const { usedUsd } = runTotals(state);
  const { sources } = runOutcome(state);
  const remarksOf = (source: SourceOutcome) =>
    isPlanning ? undefined : sourceRemarks(source, tense, holderWord(state, source.token.walletAddress));
  const isRemarkable = (source: SourceOutcome) => {
    const remarks = remarksOf(source);
    return remarks !== undefined && (remarks.isChecking || remarks.chips.length > 0);
  };
  const short = sources.filter(
    (source, index) => index < SHORT_LIST || isRemarkable(source) || getTokenId(source.token) === editing?.tokenId,
  );
  const canShorten = isShortened && sources.length > short.length + 1;
  return (
    <AmountSection
      title={usedTitle(state, tense)}
      value={isPlanning || usedUsd === undefined ? undefined : formatFiat(usedUsd)}
      heading={heading}
      footer={
        canShorten && (
          <button
            type="button"
            aria-expanded={isOpen}
            onClick={() => setIsOpen(!isOpen)}
            className="mt-1 cursor-pointer rounded-sm text-[13px] font-medium text-pink-700 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring dark:text-pink-400"
          >
            {isOpen ? "Show fewer" : `Show all ${sources.length} tokens`}
          </button>
        )
      }
    >
      {(canShorten && !isOpen ? short : sources).map((source) => {
        const { token, forFees, forFeesElsewhere } = source;
        const used = { ...token, amount: isPlanning ? token.amount : token.amount - forFees - forFeesElsewhere };
        const value = usdValue(state, used);
        return (
          <UsedCard
            key={getTokenId(token)}
            token={token}
            amount={<TokenDisplayAmount amount={used.amount} />}
            value={value !== undefined && formatFiat(value)}
            usdPrice={usdValue(state, { ...token, amount: 10n ** BigInt(token.decimals) })}
            shown={used.amount}
            canBeZero={sources.some((other) => other !== source && other.token.amount > 0n)}
            editing={editing}
            {...remarksOf(source)}
          />
        );
      })}
    </AmountSection>
  );
}

/** A selected token, with a pencil while its amount can still be changed. */
function UsedCard({
  editing,
  usdPrice,
  shown,
  canBeZero,
  ...card
}: AmountCardProps & { editing?: AmountEditing; usdPrice?: number; shown: bigint; canBeZero: boolean }) {
  const pencil = useRef<HTMLButtonElement>(null);
  const [wasClosed, setWasClosed] = useState(false);
  const { token } = card;
  const id = getTokenId(token);
  const isEditing = editing?.tokenId === id;
  // The field had the focus, and it is gone.
  useEffect(() => {
    if (!wasClosed) return;
    pencil.current?.focus({ preventScroll: true });
    setWasClosed(false);
  }, [wasClosed]);
  if (!editing) return <AmountCard {...card} />;
  return (
    <AmountCard
      {...card}
      edit={<EditAmountButton ref={pencil} token={token} onClick={() => editing.setTokenId(id)} />}
      editor={
        isEditing && (
          <EditAmount
            token={token}
            usdPrice={usdPrice}
            shown={shown}
            canBeZero={canBeZero}
            onStatus={editing.onStatus}
            onSave={(amount) => editing.onSave(id, amount)}
            onClose={(isByKey) => {
              editing.setTokenId(null);
              setWasClosed(isByKey);
            }}
          />
        )
      }
    />
  );
}

/** The recipient of a payment and the exact amount: nothing is approximate about it. */
export function PaidCard({
  state,
  received,
  isReview = false,
  isExternal,
  isAmountAbove = false,
}: {
  state: ConsolidationState;
  received: Received | null;
  /** Nothing has been sent yet, so the recipient can still be checked. */
  isReview?: boolean;
  /** The heading says how much too, or why there is no amount: then the row has none. */
  isAmountAbove?: boolean;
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
        isAmountAbove && received && amount === 0n ? null : !received ? (
          <span>{formatExactAmount(payment.amount, destinationToken.decimals)}</span>
        ) : received.certainty !== "exact" ? (
          <span>Not confirmed:</span>
        ) : amount === 0n ? (
          <span>Not sent:</span>
        ) : (
          <span>{formatExactAmount(amount, destinationToken.decimals)}</span>
        )
      }
      value={value !== undefined && formatFiat(value)}
      chips={(isExternal ?? !isOwn) ? [EXTERNAL] : []}
      // Whoever sends money away has to be able to check every character, or the name. After that the
      // short one will do.
      fullAddress={isReview ? "shown" : "short"}
      typedName={payment.recipientName}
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
  /** The heading says how much too, or why there is no amount: then the row has none. */
  isAmountAbove?: boolean;
  /** In place of the value. */
  action?: ReactNode;
}

export function ReceivedCard({
  state,
  tense,
  received,
  fullAddress = "shown",
  isAmountAbove = false,
  action,
}: ReceivedCardProps) {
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
        isAmountAbove && !isAtLeast && !(isExact && received.amount > 0n) ? null : !received ? (
          <Skeleton className="h-4 w-20" />
        ) : isExact || isAtLeast ? (
          <span>
            {isAtLeast && "At least "}
            {approximately}
            <TokenDisplayAmount amount={received.amount} />
          </span>
        ) : (
          <span>{received.certainty === "less-than-planned" ? "Less than planned:" : "Not confirmed:"}</span>
        )
      }
      // With the amount above, the value is there too.
      value={action || (!isAmountAbove && value !== undefined && `${approximately}${formatFiat(value)}`)}
      chips={isExternal ? [EXTERNAL] : []}
      // Whoever sends money away has to be able to check every character.
      fullAddress={isExternal || destinationToken.railgunAddress !== undefined ? fullAddress : undefined}
    />
  );
}

interface AmountSectionProps {
  title: string;
  value?: ReactNode;
  /** Below the list. */
  footer?: ReactNode;
  /** Deeper where the section is a part of something with a heading of its own. */
  heading?: "h2" | "h3";
  children: ReactNode;
}

/** Its cards are plain rows inside something with `data-flat`. */
export function AmountSection({ title, value, footer, heading: Heading = "h2", children }: AmountSectionProps) {
  return (
    <section aria-label={title} className="min-w-0">
      <div className="mb-2 flex items-baseline justify-between gap-3 pr-3.5 text-sm font-semibold in-data-flat:mb-1 in-data-flat:pr-0">
        <Heading>{title}</Heading>
        {value !== undefined && <span className="min-w-0 text-right wrap-anywhere tabular-nums">{value}</span>}
      </div>
      <ul className="space-y-2 in-data-flat:space-y-0">{children}</ul>
      {footer}
    </section>
  );
}

interface AmountCardProps extends Partial<Remarks> {
  token: TokenAmount;
  amount: ReactNode;
  value: ReactNode;
  /**
   * For somebody else's address: the whole one below the chain, or the short one. One with an ENS name shows only that
   * name. A private 0zk address has no page on the explorer: its short one opens the whole one with a tap.
   */
  fullAddress?: "shown" | "short";
  /** The ENS name that the person typed for the address. */
  typedName?: string;
  /** A button right after the amount. */
  edit?: ReactNode;
  /** In place of the amount, its symbol and that button. */
  editor?: ReactNode;
}

export function AmountCard({
  token,
  amount,
  value,
  chips,
  isChecking,
  feeNotes,
  fullAddress: asked,
  typedName,
  edit,
  editor,
}: AmountCardProps) {
  const [isOpen, setIsOpen] = useState(false);
  const fullAddressId = useId();
  const { data: ownName } = useEnsName({
    address: token.walletAddress,
    chainId: 1,
    query: { enabled: asked === "shown" && !typedName && isAddress(token.walletAddress, { strict: false }) },
  });
  const name = typedName || ownName;
  const fullAddress = asked === "shown" && name ? "short" : asked;
  const isLink = addressUrl(token.walletAddress, token.chainId) !== undefined;
  const showFullAddress = fullAddress === "shown" || (fullAddress === "short" && !isLink && isOpen);
  const chainName = getChainName(token.chainId);
  return (
    <li className="rounded-lg border border-border bg-card px-3.5 py-3 text-card-foreground in-data-flat:rounded-none in-data-flat:border-0 in-data-flat:bg-transparent in-data-flat:px-0 in-data-flat:py-2">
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
            <div className="relative flex min-w-0 items-center gap-1 text-sm leading-5 font-semibold *:first:max-w-full *:first:shrink-0">
              {editor || (
                <>
                  {amount} <TokenDisplaySymbol />
                  {edit}
                </>
              )}
              {feeNotes && feeNotes.length > 0 && (
                <InfoTip about={`network fees in ${token.symbol}`} className="ml-0.5">
                  {feeNotes.map((note) => (
                    <p key={note}>{note}</p>
                  ))}
                </InfoTip>
              )}
            </div>
            {isChecking && (
              <>
                <Loader2 aria-hidden className="size-3.5 animate-spin text-pink-700 dark:text-pink-400" />
                <span className="sr-only">Checking</span>
              </>
            )}
            {chips?.map(({ text, isWarning, why }) => (
              <span key={text} className="inline-flex items-center gap-1.5">
                <Pill tone={isWarning ? "warning" : undefined}>{text}</Pill>
                {why && <InfoTip about={`${token.symbol}: ${text}`}>{why}</InfoTip>}
              </span>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 text-[13px] leading-[18px] text-muted-foreground">
            <span>{chainName}</span> {fullAddress !== "shown" && <span aria-hidden>·</span>}{" "}
            {fullAddress !== "shown" && isLink ? (
              <AddressLink
                address={token.walletAddress}
                chainId={token.chainId}
                name={name ?? undefined}
                avatarClassName="size-3.5"
                // A finger needs more room than the line has. Not above it: the pencil and the arrow are there.
                className="relative after:absolute after:-inset-x-2 after:top-0 after:-bottom-3"
              />
            ) : (
              fullAddress !== "shown" && (
                <AddressDisplayRoot address={token.walletAddress} className="gap-1.5">
                  <AddressDisplayAvatar className="size-3.5" />
                  {fullAddress === "short" ? (
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      aria-controls={isOpen ? fullAddressId : undefined}
                      onClick={() => setIsOpen(!isOpen)}
                      className="relative flex min-w-0 cursor-pointer items-center gap-0.5 rounded-sm outline-none after:absolute after:-inset-x-2 after:top-0 after:-bottom-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <AddressDisplayText />
                      <span className="sr-only">, full address</span>
                      <ChevronDown aria-hidden className={cn("size-3.5 shrink-0", isOpen && "rotate-180")} />
                    </button>
                  ) : (
                    <AddressDisplayText />
                  )}
                </AddressDisplayRoot>
              )
            )}
          </div>
          {fullAddress === "shown" && isLink ? (
            <AddressLink
              address={token.walletAddress}
              chainId={token.chainId}
              isFull
              avatarClassName="size-3.5"
              className="mt-1"
            />
          ) : (
            showFullAddress && (
              <AddressDisplayRoot address={token.walletAddress} className="mt-1 items-start gap-1.5">
                {/* After a tap the icon is already next to the short one. */}
                {fullAddress === "shown" && <AddressDisplayAvatar className="mt-0.5 size-3.5 shrink-0" />}
                <span id={fullAddressId} className="min-w-0 font-mono text-xs break-all text-foreground">
                  {token.walletAddress}
                </span>
              </AddressDisplayRoot>
            )
          )}
        </div>
        {value && <div className="shrink-0 text-sm tabular-nums">{value}</div>}
      </TokenDisplayRoot>
    </li>
  );
}
