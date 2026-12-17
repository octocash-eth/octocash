import { RefreshCw } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import type { TokenSum } from "./token-sum";

interface TotalBalanceProps {
  total: TokenSum;
  isLoading: boolean;
  isRefreshing: boolean;
  onRefresh: () => void;
}

export function TotalBalance({ total, isLoading, isRefreshing, onRefresh }: TotalBalanceProps) {
  const formatFiat = useFormatFiat();
  const { pricedCount, unpricedCount } = total;

  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm text-muted-foreground">Total balance</p>
          {isLoading ? (
            <>
              <Skeleton className="my-1 h-7 w-36" />
              <span className="sr-only">Loading total balance</span>
            </>
          ) : (
            <p className="text-[28px] leading-9 font-bold break-words tabular-nums">
              {pricedCount === 0 && unpricedCount > 0 ? "No price" : formatFiat(total.usd)}
            </p>
          )}
        </div>
        <Button variant="outline" size="icon" aria-label="Refresh balances" onClick={onRefresh} disabled={isRefreshing}>
          <RefreshCw className={isRefreshing ? "animate-spin" : undefined} />
        </Button>
      </div>
      {!isLoading && unpricedCount > 0 && (
        <p className="mt-1 text-[13px] text-muted-foreground">
          {unpricedCount === 1
            ? "1 token has no price and isn't counted"
            : `${unpricedCount} tokens have no price and aren't counted`}
        </p>
      )}
    </div>
  );
}
