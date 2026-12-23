import { MoreHorizontal } from "lucide-react";
import * as React from "react";
import { AddressLink } from "~/components/address/address-link";
import { TokenDisplayAmount, TokenDisplayIcon, TokenDisplayRoot, TokenDisplaySymbol } from "~/components/token";
import { Checkbox } from "~/components/ui/checkbox";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import { getChainName, getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";
import { ChainIcon } from "../chain/chain-icon";
import { TokenActionsMenu } from "./token-actions-menu";

interface TokenRowCardProps {
  token: TokenAmount;
  isSelected: boolean;
  /** Selects or deselects the token with this id. Give the same function every time, or every card renders again. */
  onToggle: (tokenId: string) => void;
  /** USD value, undefined without a price. */
  usd: number | undefined;
  /** The price is still loading. */
  pricePending: boolean;
  /** False once the selection limit is reached; the card can then only be deselected. */
  canSelectMore: boolean;
  /** On the page of a Safe: the card leaves out its wallet, which is the same for all. */
  isSafe?: boolean;
  /** Shown under the card's main line, and in it from md on, before the value. Clicks in it don't select the card. */
  children?: React.ReactNode;
  /** Something in `children` needs fixing. */
  isInvalid?: boolean;
}

/**
 * One token in one wallet. The checkbox is the control for keyboards and screen readers; for the mouse, a click
 * anywhere on the card outside its other controls selects it too. Only the checkbox deselects: a click beside the amount
 * field would lose what was entered.
 *
 * It renders again only when one of its props changes: a tick changes one card, and there can be hundreds.
 */
export const TokenRowCard = React.memo(function TokenRowCard({
  token,
  isSelected,
  onToggle,
  usd,
  pricePending,
  canSelectMore,
  isSafe = false,
  children,
  isInvalid = false,
}: TokenRowCardProps) {
  const formatFiat = useFormatFiat();
  const canToggle = isSelected || canSelectMore;
  const chainName = getChainName(token.chainId);
  const tokenLabel = `${token.symbol} on ${chainName}, ${formatAddress(token.walletAddress)}`;

  const toggle = () => {
    if (canToggle) onToggle(getTokenId(token));
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a larger mouse target only; the checkbox is the accessible equivalent
    // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard users toggle the checkbox
    <div
      data-slot="token-card"
      data-state={isSelected ? "selected" : undefined}
      data-invalid={isInvalid || undefined}
      onClick={(event) => {
        const target = event.target as HTMLElement;
        // Ignore the checkbox and the menu. The open menu is in a portal: outside the card in the page, but its
        // clicks still bubble here through React.
        if (!event.currentTarget.contains(target) || target.closest("[data-row-action]")) return;
        if (!isSelected) toggle();
      }}
      className={cn(
        "w-full rounded-lg border border-border bg-card p-3 text-left text-card-foreground transition-colors md:py-2.5",
        !isSelected && "cursor-pointer hover:border-ring",
        "data-[state=selected]:border-primary data-[state=selected]:bg-card-selected",
        "data-[invalid]:border-destructive! data-[invalid]:hover:border-destructive!",
        // From md on, the content under the main line moves into it: the wrappers step aside and the card lines up
        // checkbox, icon, name, content, value and menu.
        children && "md:flex md:items-center md:gap-3",
        !canToggle && "cursor-not-allowed opacity-60",
      )}
    >
      <div className={cn("flex items-center gap-3", children && "md:contents")}>
        <Checkbox
          data-row-action
          checked={isSelected}
          disabled={!canToggle}
          onCheckedChange={toggle}
          aria-label={`Select ${tokenLabel}`}
          className="border-neutral-400 focus-visible:ring-2 focus-visible:ring-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-card dark:border-input"
        />

        <TokenDisplayRoot
          tokenAddress={token.token}
          chainId={token.chainId}
          symbol={token.symbol}
          decimals={token.decimals}
          name={token.name || token.symbol}
          className={cn("min-w-0 flex-1 gap-3", children && "md:contents")}
        >
          <div className="relative shrink-0">
            <TokenDisplayIcon className="size-11" />
            <ChainIcon chain={chainName} className="absolute -right-0.5 -bottom-0.5 size-4 ring-2 ring-card" />
          </div>

          {/* On a phone the network and wallet go on under the value, up to the amount. */}
          <div className="min-w-0 flex-1 max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto_auto] md:contents">
            <div className="min-w-0 flex-1 max-md:contents">
              <div className="flex min-w-0 items-baseline gap-1.5">
                <TokenDisplaySymbol data-slot="token-symbol" className="font-semibold" />
                {token.name && token.name !== token.symbol && (
                  <span title={token.name} className="shrink-[999] truncate text-xs text-muted-foreground">
                    {token.name}
                  </span>
                )}
              </div>
              <div className="flex min-w-0 items-center text-xs leading-5 text-muted-foreground max-md:col-span-2 max-md:row-start-2">
                <span className="truncate">{chainName}</span>
                {!isSafe && (
                  <>
                    <span aria-hidden className="mx-1">
                      ·
                    </span>
                    {/* Opening the explorer doesn't select the card. */}
                    <span data-row-action className="shrink-0">
                      <AddressLink address={token.walletAddress} chainId={token.chainId} avatarClassName="size-3.5" />
                    </span>
                  </>
                )}
              </div>
            </div>

            <div
              className={cn(
                "shrink-0 text-right whitespace-nowrap tabular-nums max-md:contents md:order-2",
                children && "md:min-w-24",
              )}
            >
              <div className="max-md:col-span-2 max-md:col-start-2 max-md:row-start-1 max-md:pl-2 max-md:text-right">
                {usd !== undefined ? (
                  <div className="font-semibold">{formatFiat(usd)}</div>
                ) : pricePending ? (
                  <>
                    <Skeleton className="my-1 ml-auto h-4 w-16" />
                    <span className="sr-only">Loading price</span>
                  </>
                ) : (
                  <div className="text-sm leading-6 text-muted-foreground">No price</div>
                )}
              </div>
              <div className="text-[13px] leading-5 text-muted-foreground max-md:col-start-3 max-md:row-start-2 max-md:pl-2 max-md:text-right">
                <TokenDisplayAmount amount={token.amount} />
              </div>
            </div>
          </div>
        </TokenDisplayRoot>

        <div data-row-action className="md:order-2">
          <TokenActionsMenu token={token} tokenLabel={tokenLabel} isSafe={isSafe} />
        </div>
      </div>

      {children && (
        <div data-row-action className="mt-3 cursor-default md:order-1 md:mt-0 md:w-[216px] md:shrink-0">
          {children}
        </div>
      )}
    </div>
  );
});

/** Widths of the bars for the symbol, chain, wallet, value and amount, so that the cards don't look all the same. */
const SKELETON_WIDTHS = [
  ["w-10", "w-14", "w-20", "w-20", "w-10"],
  ["w-12", "w-12", "w-24", "w-16", "w-14"],
  ["w-14", "w-16", "w-20", "w-16", "w-12"],
];

/** Stands in for a `TokenRowCard` while balances load: every part is where it will be, in lines of the same height. */
export function TokenRowCardSkeleton({ index }: { index: number }) {
  const [symbol, chain, wallet, value, amount] = SKELETON_WIDTHS[index % SKELETON_WIDTHS.length];
  return (
    <div
      data-slot="token-card-skeleton"
      className="flex items-center gap-3 rounded-lg border border-border bg-card p-3 md:py-2.5"
    >
      <div className="size-4 shrink-0 rounded-[4px] border border-neutral-400 opacity-50 dark:border-input dark:bg-field" />
      <div className="relative shrink-0">
        <Skeleton className="size-11 rounded-full" />
        <div className="absolute -right-0.5 -bottom-0.5 rounded-full bg-card ring-2 ring-card">
          <Skeleton className="size-4 rounded-full" />
        </div>
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex h-6 items-center gap-1.5">
          <Skeleton className={cn("h-3.5", symbol)} />
          <Skeleton className={cn("h-2.5", chain)} />
        </div>
        <div className="flex h-5 items-center gap-1.5">
          <Skeleton className="size-3.5 rounded-full" />
          <Skeleton className={cn("h-2.5", wallet)} />
        </div>
      </div>
      <div className="shrink-0">
        <div className="flex h-6 items-center justify-end">
          <Skeleton className={cn("h-3.5", value)} />
        </div>
        <div className="flex h-5 items-center justify-end">
          <Skeleton className={cn("h-2.5", amount)} />
        </div>
      </div>
      <div className="flex w-8 shrink-0 justify-center text-muted-foreground/50">
        <MoreHorizontal aria-hidden className="size-4" />
      </div>
    </div>
  );
}
