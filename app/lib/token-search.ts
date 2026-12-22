import { getChainName } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { formatAddress } from "~/lib/utils";

/**
 * True when every whitespace-separated word of the query appears in the token's symbol, name, chain name,
 * token address, or wallet address (full or shortened as the card shows it). A blank query matches everything.
 */
export function matchesTokenQuery(token: TokenAmount, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [
    token.symbol,
    token.name ?? "",
    getChainName(token.chainId),
    token.token,
    token.walletAddress,
    formatAddress(token.walletAddress),
  ]
    .join("\n")
    .toLowerCase();
  return words.every((w) => haystack.includes(w));
}
