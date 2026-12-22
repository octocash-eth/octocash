import type { ReactNode } from "react";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenIcon } from "~/components/token";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import { formatShare } from "~/lib/breakdown";
import { MAX_SOURCE_TOKENS } from "~/lib/planning";
import { getChainName, getTokenIconUrl, getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { cn } from "~/lib/utils";
import type { TokenSum } from "./token-sum";

const MAX_ICONS = 6;

interface SelectionCardProps {
  selected: readonly TokenAmount[];
  sum: TokenSum;
  /** Undefined while the total is loading. */
  totalUsd: number | undefined;
  onClear: () => void;
  /** The Consolidate button. */
  action: ReactNode;
  /** Only how many and Clear: what follows shows the rest. */
  isCompact?: boolean;
}

/** What is selected, and the button to continue with it. */
export function SelectionCard({ selected, sum, totalUsd, onClear, action, isCompact = false }: SelectionCardProps) {
  if (selected.length === 0) {
    return (
      <div>
        <p className="text-sm font-semibold">Nothing selected yet</p>
        <p className="mt-0.5 mb-3.5 text-sm text-muted-foreground">Select tokens in the list to consolidate them.</p>
        {action}
      </div>
    );
  }

  const header = (
    <div className="flex items-center justify-between gap-3">
      <SelectionCount count={selected.length} unpricedCount={sum.unpricedCount} />
      <ClearSelectionButton onClick={onClear} className="-mr-1 h-7 px-1" />
    </div>
  );
  if (isCompact) return header;

  return (
    <div>
      {header}
      <div className="flex flex-wrap items-baseline gap-x-2.5">
        <SelectionValue sum={sum} className="text-[22px] leading-[30px]" />
        {totalUsd !== undefined && sum.pendingCount === 0 && sum.usd > 0 && (
          <span className="text-[13px] text-muted-foreground">{formatShare(sum.usd / totalUsd)} of your balance</span>
        )}
      </div>
      <div className="mt-2.5 mb-4 flex items-center gap-2.5">
        {selected.slice(0, MAX_ICONS).map((token) => (
          <SelectedTokenIcon key={getTokenId(token)} token={token} />
        ))}
        {selected.length > MAX_ICONS && (
          <span className="text-[13px] text-muted-foreground">+{selected.length - MAX_ICONS}</span>
        )}
      </div>
      {action}
    </div>
  );
}

/** "3 tokens selected", and whether that is the most there can be. */
export function selectionText(count: number): string {
  if (count === 0) return "No tokens selected";
  return `${count} ${count === 1 ? "token" : "tokens"} selected${count >= MAX_SOURCE_TOKENS ? " (maximum)" : ""}`;
}

export function SelectionCount({ count, unpricedCount }: { count: number; unpricedCount: number }) {
  const atLimit = count >= MAX_SOURCE_TOKENS;
  return (
    <p className={cn("text-sm font-semibold", atLimit && "text-amber-700 dark:text-amber-400")}>
      {selectionText(count)}
      {/* With no price at all, the value already says so. */}
      {unpricedCount > 0 && unpricedCount < count && `, ${unpricedCount} without a price`}
    </p>
  );
}

export function SelectionValue({ sum, className }: { sum: TokenSum; className?: string }) {
  const formatFiat = useFormatFiat();
  if (sum.pendingCount > 0) {
    return (
      <>
        <Skeleton className="my-1 h-5 w-24" />
        <span className="sr-only">Loading value</span>
      </>
    );
  }
  return (
    <p className={cn("font-bold tabular-nums", className)}>{sum.pricedCount > 0 ? formatFiat(sum.usd) : "No price"}</p>
  );
}

export function ClearSelectionButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return (
    <Button variant="link" className={cn("text-pink-700 dark:text-pink-400", className)} onClick={onClick}>
      Clear
    </Button>
  );
}

export function SelectedTokenIcon({ token, className }: { token: TokenAmount; className?: string }) {
  const chainName = getChainName(token.chainId);
  const name = `${token.symbol} on ${chainName}`;
  return (
    <span role="img" aria-label={name} title={name} className="relative shrink-0">
      <TokenIcon
        token={token.symbol}
        iconUrl={getTokenIconUrl(token.chainId, token.token)}
        className={cn("size-7", className)}
      />
      <ChainIcon chain={chainName} className="absolute -right-0.5 -bottom-0.5 size-3 ring-2 ring-card" />
    </span>
  );
}
