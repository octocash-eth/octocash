import * as React from "react";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import { tokenText } from "~/lib/run-totals";
import { getChainName, getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { formatAddress } from "~/lib/utils";
import { SelectedTokenIcon } from "./selection-card";
import type { TokenPricing } from "./token-sum";

/** How many show before "+3 more". */
const FEW = 5;

interface SelectedTokensProps extends TokenPricing {
  /** With the amounts in their fields. */
  tokens: readonly TokenAmount[];
}

/** Which tokens are selected, and how much of each. */
export function SelectedTokens({ tokens, usdOf, isPricePending }: SelectedTokensProps) {
  const formatFiat = useFormatFiat();
  const [showsAll, setShowsAll] = React.useState(false);
  const hidden = tokens.length - FEW;
  const isTwice = (token: TokenAmount) =>
    tokens.some((other) => other !== token && other.chainId === token.chainId && other.token === token.token);

  return (
    <div className="mt-2">
      <ul aria-label="Selected tokens" className="space-y-1.5">
        {(showsAll ? tokens : tokens.slice(0, FEW)).map((token) => {
          const usd = usdOf(token);
          return (
            <li key={getTokenId(token)} className="flex min-h-[26px] items-center gap-2 text-sm">
              <SelectedTokenIcon token={token} className="size-6" />
              <span title={tokenText(token)} className="max-w-[60%] shrink-0 truncate font-medium">
                {tokenText(token)}
              </span>
              {/* The same token can be in two wallets. */}
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {isTwice(token) ? formatAddress(token.walletAddress) : getChainName(token.chainId)}
              </span>
              {usd !== undefined ? (
                <span className="shrink-0 tabular-nums">{formatFiat(usd)}</span>
              ) : isPricePending?.(token) ? (
                <Skeleton className="h-4 w-14" />
              ) : (
                <span className="shrink-0 text-muted-foreground">No price</span>
              )}
            </li>
          );
        })}
      </ul>
      {hidden > 0 && (
        <Button
          variant="link"
          aria-expanded={showsAll}
          onClick={() => setShowsAll(!showsAll)}
          className="-ml-1 h-8 px-1 text-pink-700 dark:text-pink-400"
        >
          {showsAll ? "Show less" : `+${hidden} more`}
        </Button>
      )}
    </div>
  );
}
