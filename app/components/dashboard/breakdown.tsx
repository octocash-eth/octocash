import { Skeleton } from "~/components/ui/skeleton";
import { type BreakdownBy, buildBreakdown } from "~/lib/breakdown";
import type { TokenAmount } from "~/lib/types";
import { cn } from "~/lib/utils";
import { BreakdownPie, PIE_TITLES, PieSection } from "./breakdown-pie";

const GROUPINGS: readonly BreakdownBy[] = ["type", "wallet", "chain"];

interface BreakdownProps {
  tokens: readonly TokenAmount[];
  usdOf: (token: TokenAmount) => number | undefined;
  isLoading: boolean;
  /** All of it is in the same wallet, so there is nothing to compare by wallet. */
  isOneWallet?: boolean;
}

/** The pies, all side by side or all below each other. Expects at least one token with a price, unless loading. */
export function Breakdown({ tokens, usdOf, isLoading, isOneWallet = false }: BreakdownProps) {
  const groupings = isOneWallet ? GROUPINGS.filter((by) => by !== "wallet") : GROUPINGS;
  return (
    <div className="@container">
      <div
        className={cn(
          "grid grid-cols-[minmax(0,1fr)] gap-x-8",
          groupings.length === 3
            ? // A third of the card is too narrow for a ring beside its list, so it goes above it, and larger.
              cn(
                "@2xl:grid-cols-3 @2xl:**:data-[slot=pie]:flex-col @2xl:**:data-[slot=pie]:items-stretch",
                "@2xl:[&_[data-slot=pie]>:first-child]:size-40 @2xl:[&_[data-slot=pie]>:first-child]:self-center",
              )
            : "@2xl:grid-cols-2",
        )}
      >
        {groupings.map((by) =>
          isLoading ? (
            <PieSection key={by} title={PIE_TITLES[by]}>
              <Skeleton className="size-20 shrink-0 rounded-full" />
              <div className="flex-1 space-y-2.5">
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-3 w-2/3" />
              </div>
            </PieSection>
          ) : (
            <BreakdownPie key={by} by={by} slices={buildBreakdown(tokens, usdOf, by)} />
          ),
        )}
      </div>
    </div>
  );
}
