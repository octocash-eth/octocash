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
  /** It is the money of one Safe. */
  isSafe?: boolean;
}

export function TotalBalance({ total, isLoading, isRefreshing, onRefresh, isSafe = false }: TotalBalanceProps) {
  const formatFiat = useFormatFiat();
  const label = isSafe ? "Balance in this Safe" : "Total balance";
  const { pricedCount, unpricedCount } = total;

  return (
    <div>
      <div
        data-slot="total-header"
        // The same in dark mode, with violet text. It covers the width of the card, or of the page on mobile.
        className="relative -mx-4 min-h-[124px] overflow-hidden bg-linear-to-b from-[#ffeef0] via-[#ffd0cf] via-42% to-[#dcb2ee] px-4 pt-4 pb-[18px] text-violet-500 md:-mx-5 md:-mt-[18px] md:rounded-t-[13px] md:px-5 md:pt-[18px]"
      >
        <img
          src="/decorations/octo-header.webp"
          alt=""
          width={567}
          height={430}
          className="absolute right-2 bottom-0 h-auto w-[148px] md:right-2.5"
        />
        <div className="relative flex items-center gap-2.5">
          <p className="text-sm font-medium">{label}</p>
          <Button
            variant="outline"
            size="icon"
            className="relative bg-white after:absolute after:-inset-1 dark:border-violet-500"
            aria-label="Refresh balances"
            onClick={onRefresh}
            disabled={isRefreshing}
          >
            <RefreshCw className={isRefreshing ? "animate-spin" : undefined} />
          </Button>
        </div>
        {isLoading ? (
          <>
            <Skeleton className="relative mt-2.5 h-8 w-36 bg-white/70" />
            <span className="sr-only">Loading {isSafe ? "the balance" : "total balance"}</span>
          </>
        ) : (
          <p
            data-slot="total"
            className="relative mt-1.5 font-grotesque text-4xl leading-10 font-semibold break-words tabular-nums"
          >
            {pricedCount === 0 && unpricedCount > 0 ? "No price" : formatFiat(total.usd)}
          </p>
        )}
      </div>
      {!isLoading && unpricedCount > 0 && (
        <p className="mt-3 text-[13px] text-muted-foreground">
          {unpricedCount === 1
            ? "1 token has no price and isn't counted"
            : `${unpricedCount} tokens have no price and aren't counted`}
        </p>
      )}
    </div>
  );
}
