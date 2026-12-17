import type { TokenAmount } from "~/lib/types";

/** Where values come from, as `useWalletTokens` returns it. */
export interface TokenPricing {
  /** USD value, undefined without a price. */
  usdOf: (token: TokenAmount) => number | undefined;
  /** Whether a missing price is still loading. */
  isPricePending?: (token: TokenAmount) => boolean;
}

export interface TokenSum {
  /** Sum of the tokens that have a price. */
  usd: number;
  pricedCount: number;
  /** Tokens that turned out to have no price, so not those whose price is still loading. */
  unpricedCount: number;
  pendingCount: number;
}

export function sumTokens(tokens: readonly TokenAmount[], { usdOf, isPricePending }: TokenPricing): TokenSum {
  const sum: TokenSum = { usd: 0, pricedCount: 0, unpricedCount: 0, pendingCount: 0 };
  for (const token of tokens) {
    const usd = usdOf(token);
    if (usd !== undefined) {
      sum.usd += usd;
      sum.pricedCount++;
    } else if (isPricePending?.(token)) sum.pendingCount++;
    else sum.unpricedCount++;
  }
  return sum;
}
