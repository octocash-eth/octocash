import { consolidateTokenAmounts, formatTokenAmount, getChainName, getTokenBalance } from "./tokens";
import type { SourceToken, TokenAmount } from "./types";

/** A read that takes longer counts as one that failed. */
const READ_TIMEOUT_MS = 10_000;

function timeout(): Promise<never> {
  return new Promise((_, reject) =>
    setTimeout(() => reject(new Error("Reading the balance took too long")), READ_TIMEOUT_MS),
  );
}

/** Whether the wallet still has all of `token`. False as well when that can't be read. */
export async function isStillThere(token: TokenAmount): Promise<boolean> {
  try {
    const read = getTokenBalance(token.chainId, token.walletAddress, token.token);
    return (await Promise.race([read, timeout()])) >= token.amount;
  } catch (error) {
    console.warn(`[run] can't read the ${token.symbol} balance on chain ${token.chainId}`, error);
    return false;
  }
}

/**
 * Compares what is asked of each wallet, chain and token with the balance
 * there, and says what is short; null when nothing is. A balance that can't be
 * read doesn't count, because the executor checks again before every step.
 */
export async function balanceShortfall(sourceTokens: SourceToken[]): Promise<string | null> {
  const asked = consolidateTokenAmounts(sourceTokens).filter((token) => token.amount > 0n);
  const problems = await Promise.all(
    asked.map(async (token) => {
      try {
        const read = getTokenBalance(token.chainId, token.walletAddress, token.token);
        const balance = await Promise.race([read, timeout()]);
        if (balance >= token.amount) return null;
        return (
          `Not enough ${token.symbol} on ${getChainName(token.chainId)}: the wallet has ` +
          `${formatTokenAmount({ ...token, amount: balance })}, and ${formatTokenAmount(token)} was asked for.`
        );
      } catch (error) {
        console.warn(`[run] can't read the ${token.symbol} balance on chain ${token.chainId}`, error);
        return null;
      }
    }),
  );
  return problems.filter(Boolean).join(" ") || null;
}
