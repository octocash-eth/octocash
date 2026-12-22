import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "~/components/ui/button";
import type { TokenAmount } from "~/lib/types";
import { cn } from "~/lib/utils";
import { Breakdown } from "./breakdown";
import { sumTokens, type TokenPricing } from "./token-sum";
import { TotalBalance } from "./total-balance";

interface MobileTotalProps extends TokenPricing {
  tokens: readonly TokenAmount[];
  isLoading: boolean;
  isRefreshing: boolean;
  onRefresh: () => void;
  isSafe?: boolean;
  /** Only one wallet is shown, so there is nothing to compare by wallet. */
  isOneWallet?: boolean;
}

/** The total on mobile, with the pies one tap away. */
export function MobileTotal({
  tokens,
  usdOf,
  isPricePending,
  isLoading,
  isRefreshing,
  onRefresh,
  isSafe,
  isOneWallet = isSafe,
}: MobileTotalProps) {
  const [isOpen, setIsOpen] = useState(false);
  const breakdownId = useId();
  const total = sumTokens(tokens, { usdOf, isPricePending });
  const hasBreakdown = isLoading || total.usd > 0;

  return (
    <div>
      <TotalBalance
        total={total}
        isLoading={isLoading}
        isRefreshing={isRefreshing}
        onRefresh={onRefresh}
        isSafe={isSafe}
      />
      {hasBreakdown && (
        <Button
          variant="link"
          className="h-11 gap-1.5 px-0 text-pink-700 has-[>svg]:px-0 dark:text-pink-300"
          aria-expanded={isOpen}
          aria-controls={isOpen ? breakdownId : undefined}
          onClick={() => setIsOpen(!isOpen)}
        >
          {isOpen ? "Hide breakdown" : "Show breakdown"}
          <ChevronDown className={cn("transition-transform", isOpen && "rotate-180")} />
        </Button>
      )}
      {hasBreakdown && isOpen && (
        <div id={breakdownId} className="mt-1.5 rounded-xl border bg-card px-4 [&_section:first-child]:border-t-0">
          <Breakdown tokens={tokens} usdOf={usdOf} isLoading={isLoading} isOneWallet={isOneWallet} />
        </div>
      )}
    </div>
  );
}
