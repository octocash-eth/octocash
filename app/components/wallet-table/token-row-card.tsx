import type { ReactNode } from "react";
import { AddressDisplayAvatar, AddressDisplayRoot, AddressDisplayText } from "~/components/address";
import { TokenDisplayAmount, TokenDisplayIcon, TokenDisplayRoot, TokenDisplaySymbol } from "~/components/token";
import { Checkbox } from "~/components/ui/checkbox";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import { getChainName } from "~/lib/tokens";
import { cn, formatAddress } from "~/lib/utils";
import { ChainIcon } from "../chain/chain-icon";
import type { WalletRow } from "./features";
import { TokenActionsMenu } from "./token-actions-menu";

interface TokenRowCardProps {
  row: WalletRow;
  /** USD value, undefined without a price. */
  usd: number | undefined;
  /** The price is still loading. */
  pricePending: boolean;
  /** False once the selection limit is reached; the card can then only be deselected. */
  canSelectMore: boolean;
  /** On the page of a Safe: the card says the token's name instead of its wallet, which is the same for all. */
  isSafe?: boolean;
  /** Shown under the card's main line, and in it from md on, before the value. Clicks in it don't select the card. */
  children?: ReactNode;
  /** Something in `children` needs fixing. */
  isInvalid?: boolean;
}

/**
 * One token in one wallet. The checkbox is the control for keyboards and screen readers; for the mouse, a click
 * anywhere on the card outside its other controls does the same.
 */
export function TokenRowCard({
  row,
  usd,
  pricePending,
  canSelectMore,
  isSafe = false,
  children,
  isInvalid = false,
}: TokenRowCardProps) {
  const formatFiat = useFormatFiat();
  const token = row.original;
  const isSelected = row.getIsSelected();
  const canToggle = isSelected || canSelectMore;
  const chainName = getChainName(token.chainId);
  const tokenLabel = `${token.symbol} on ${chainName}, ${formatAddress(token.walletAddress)}`;

  const toggle = () => {
    if (canToggle) row.toggleSelected();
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
        toggle();
      }}
      className={cn(
        "w-full cursor-pointer rounded-lg border border-border bg-card p-3 text-left text-card-foreground transition-colors hover:border-ring md:py-2.5",
        "data-[state=selected]:border-primary data-[state=selected]:bg-primary/8",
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

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-baseline gap-1.5">
              <TokenDisplaySymbol data-slot="token-symbol" className="font-semibold" />
              <span className="shrink-[999] truncate text-xs text-muted-foreground">{chainName}</span>
            </div>
            {isSafe ? (
              <p title={token.name} className="truncate text-xs leading-5 text-muted-foreground">
                {token.name || token.symbol}
              </p>
            ) : (
              <AddressDisplayRoot
                address={token.walletAddress}
                chainId={token.chainId}
                className="gap-1.5 text-xs leading-5 text-muted-foreground"
              >
                <AddressDisplayAvatar className="size-3.5" />
                <AddressDisplayText />
              </AddressDisplayRoot>
            )}
          </div>

          <div
            className={cn("shrink-0 text-right whitespace-nowrap tabular-nums md:order-2", children && "md:min-w-24")}
          >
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
            <div className="text-[13px] leading-5 text-muted-foreground">
              <TokenDisplayAmount amount={token.amount} />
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
}

/** Stands in for a `TokenRowCard` while balances load. */
export function TokenRowCardSkeleton() {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-card p-3 md:py-2.5">
      <Skeleton className="size-4 rounded-[4px]" />
      <Skeleton className="size-11 rounded-full" />
      <div className="flex-1 space-y-2">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-3 w-28" />
      </div>
      <div className="space-y-2">
        <Skeleton className="ml-auto h-4 w-20" />
        <Skeleton className="ml-auto h-3 w-14" />
      </div>
      <div className="w-7" />
    </div>
  );
}
