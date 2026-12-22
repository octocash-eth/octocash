import type { ReactNode } from "react";
import type { TokenAmount } from "~/lib/types";
import { Breakdown } from "./breakdown";
import { SelectionCard } from "./selection-card";
import { sumTokens, type TokenPricing } from "./token-sum";
import { TotalBalance } from "./total-balance";

interface BalanceSidebarProps extends TokenPricing {
  /** Everything the total and the pies are about, also what a filter hides. */
  tokens: TokenAmount[];
  selected: TokenAmount[];
  /** The balance is not complete yet; the total and the pies show placeholders. */
  isLoading: boolean;
  isRefreshing: boolean;
  onRefresh: () => void;
  onClear: () => void;
  /** The button under the selection. */
  action: ReactNode;
  /** Replaces the pies, in the same card as the selection, which then only shows how many and Clear. */
  children?: ReactNode;
  /** Under the total: Consolidate or Send exact amount. */
  modeSwitch?: ReactNode;
  /** Replaces the selection and the pies: the form of the other mode. */
  panel?: ReactNode;
  /** It is the money of one Safe. */
  isSafe?: boolean;
  /** Only one wallet is shown, so there is nothing to compare by wallet. */
  isOneWallet?: boolean;
}

export function BalanceSidebar({
  tokens,
  selected,
  usdOf,
  isPricePending,
  isLoading,
  isRefreshing,
  onRefresh,
  onClear,
  action,
  children,
  modeSwitch,
  panel,
  isSafe,
  isOneWallet = isSafe,
}: BalanceSidebarProps) {
  const total = sumTokens(tokens, { usdOf, isPricePending });

  return (
    <aside aria-label="Summary" className="flex min-w-0 flex-col gap-4">
      <div className="rounded-xl border bg-card px-5 pt-[18px] pb-[22px] text-card-foreground">
        <TotalBalance
          total={total}
          isLoading={isLoading}
          isRefreshing={isRefreshing}
          onRefresh={onRefresh}
          isSafe={isSafe}
        />
        {modeSwitch && <div className="mt-4">{modeSwitch}</div>}
        {panel !== undefined ? (
          <div className="mt-4">{panel}</div>
        ) : (
          <div className="mt-4 border-t border-border/60 pt-3.5">
            <SelectionCard
              selected={selected}
              sum={sumTokens(selected, { usdOf, isPricePending })}
              totalUsd={isLoading ? undefined : total.usd}
              onClear={onClear}
              action={action}
              isCompact={children !== undefined}
            />
            {children}
          </div>
        )}
      </div>
      {children === undefined && panel === undefined && (isLoading || total.usd > 0) && (
        <div className="rounded-xl border bg-card px-5 pt-3.5 pb-1.5 text-card-foreground">
          <h2 className="mb-3 font-semibold">Breakdown</h2>
          <Breakdown tokens={tokens} usdOf={usdOf} isLoading={isLoading} isOneWallet={isOneWallet} />
        </div>
      )}
    </aside>
  );
}
