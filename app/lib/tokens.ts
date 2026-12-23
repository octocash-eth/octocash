import {
  type Address,
  type Call,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  isAddressEqual,
  parseUnits,
  zeroAddress,
} from "viem";
import { chains, supportedChains, transports } from "~/data/supported-chains";
import { getPublicClient, retryOnRateLimit } from "~/lib/public-client";
import type { TokenAmount } from "~/lib/types";
import { getCurrencyLocale } from "./currencies";
import { getNativeBalance } from "./gas";
import { tryCatch } from "./utils";

// ============================================================================
// Token Utility Functions
// ============================================================================

/**
 * Generate a unique ID for a token from its properties
 */
export function getTokenId(token: TokenAmount): string {
  return `${token.walletAddress}-${token.token}-${token.chainId}`;
}

/**
 * Get the icon URL for a token based on chain ID and token address
 */
export function getTokenIconUrl(chainId: number, tokenAddress: Address): string {
  return `https://assets.octo.cash/token/${chainId}/${tokenAddress}`;
}

/**
 * Checks if two tokens are the same (ignoring wallet address if specified)
 */
export function isSameToken(
  token1: { token: Address; chainId: number; walletAddress?: Address },
  token2: { token: Address; chainId: number; walletAddress?: Address },
  ignoreWallet = false,
): boolean {
  return (
    isAddressEqual(token1.token, token2.token) &&
    token1.chainId === token2.chainId &&
    (ignoreWallet || isAddressEqual(token1.walletAddress ?? zeroAddress, token2.walletAddress ?? zeroAddress))
  );
}

/**
 * Get the chain name from a chain ID
 */
export function getChainName(chainId: number): string {
  const chain = supportedChains.find((c) => c.id === chainId);
  return chain?.name ?? `Chain-${chainId}`;
}

/**
 * Format a token amount for display
 */
export function formatTokenAmount(token: TokenAmount): string {
  return formatUnits(token.amount, token.decimals);
}

/**
 * Formats a number with adaptive decimal places based on the value:
 * - >= 1000: 2 decimals
 * - >= 1: 4 decimals
 * - < 1: 6 decimals
 *
 * @param minDecimals - 0 for running text ("420 USDC"), 2 where amounts are lined up
 */
export function formatAdaptiveAmount(value: number, minDecimals = 2): string {
  if (value !== 0 && value < 0.000001) return "<0.000001";
  return value.toLocaleString(undefined, {
    minimumFractionDigits: minDecimals,
    maximumFractionDigits: adaptiveDecimals(value),
  });
}

const adaptiveDecimals = (value: number) => (value >= 1000 ? 2 : value >= 1 ? 4 : 6);

/** The same digits as {@link formatAdaptiveAmount} shows, as they are typed in a field: "1240.50". */
export function toEditableAmount(value: number): string {
  return value.toLocaleString("en-US", {
    useGrouping: false,
    minimumFractionDigits: 2,
    maximumFractionDigits: adaptiveDecimals(value),
  });
}

/**
 * The entered amount, or the whole balance if none was ever entered or the balance has dropped below it. An emptied
 * field is an entered amount: it counts as 0. Planning doesn't compare amounts with balances, so it would plan for more
 * than the wallet holds.
 */
export function capToBalance(entered: string | undefined, token: TokenAmount): string {
  if (entered === undefined) return formatTokenAmount(token);
  try {
    return parseUnits(entered, token.decimals) > token.amount ? formatTokenAmount(token) : entered;
  } catch {
    return entered; // Not a plain decimal number
  }
}

/**
 * Format a number as a fiat currency using the platform's Intl support.
 *
 * - `currency` is an ISO 4217 code (or XDR). When omitted, defaults to USD so
 *   existing callers behave identically.
 * - `decimals` controls both the minimum and maximum fraction digits. When
 *   omitted, `Intl.NumberFormat` picks the currency's natural default (e.g.
 *   JPY -> 0, USD -> 2, KWD -> 3).
 *
 * Uses the currency's native locale (e.g. `de-DE` for EUR, `ja-JP` for JPY)
 * so the symbol position and thousand/decimal separators match the convention
 * for that currency, independent of the viewer's browser locale.
 *
 * Stays a pure formatting helper: it doesn't perform any conversion. Callers
 * are expected to pass the amount already denominated in the target currency.
 */
/**
 * Crypto asset codes (BTC, ETH) aren't valid ISO 4217 currency codes, so
 * `Intl.NumberFormat`'s `style: "currency"` rejects them. We render these as a
 * plain decimal with the code appended and a higher precision that suits their
 * sub-unit values (e.g. `0.00012345 BTC`).
 */
const CRYPTO_ASSET_DECIMALS: Readonly<Record<string, number>> = Object.freeze({
  BTC: 8,
  ETH: 6,
});

const numberFormats = new Map<string, Intl.NumberFormat>();

/** Making a formatter is slow, and a list shows a value on every card, so each kind is made once. */
function numberFormat(locale: string | undefined, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = JSON.stringify([locale, options]);
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, options);
    numberFormats.set(key, format);
  }
  return format;
}

export function formatFiat(amount: number, currency = "USD", decimals?: number): string {
  const code = currency.toUpperCase();
  const locale = getCurrencyLocale(currency);

  const cryptoDecimals = CRYPTO_ASSET_DECIMALS[code];
  if (cryptoDecimals !== undefined) {
    const fractionDigits = decimals ?? cryptoDecimals;
    const formatted = numberFormat(locale, {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    }).format(amount);
    return `${formatted} ${code}`;
  }

  const options: Intl.NumberFormatOptions = {
    style: "currency",
    currency,
  };
  if (decimals !== undefined) {
    options.minimumFractionDigits = decimals;
    options.maximumFractionDigits = decimals;
  }
  try {
    return numberFormat(locale, options).format(amount);
  } catch {
    // Unknown currency code: fall back to USD formatting so we never crash the
    // UI with an `Intl` `RangeError`.
    return numberFormat("en-US", { ...options, currency: "USD" }).format(amount);
  }
}

/** How a field shows this currency: the sign to put before the number, if it has one, and its decimals. */
export function fiatFormat(currency: string): { sign: string | null; decimals: number } {
  const code = currency.toUpperCase();
  const cryptoDecimals = CRYPTO_ASSET_DECIMALS[code];
  if (cryptoDecimals !== undefined) return { sign: null, decimals: cryptoDecimals };
  try {
    const format = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      currencyDisplay: "narrowSymbol",
    });
    const sign = format.formatToParts(0).find(({ type }) => type === "currency")?.value;
    return {
      sign: sign && sign !== code ? sign : null,
      decimals: format.resolvedOptions().maximumFractionDigits ?? 2,
    };
  } catch {
    return { sign: null, decimals: 2 };
  }
}

/**
 * Backwards-compatible USD-only wrapper around {@link formatFiat}. New code
 * should prefer `formatFiat` (or the React-side `useFormatFiat()` hook), but
 * non-React callers and tests still rely on this helper.
 *
 * @param amount - The amount to format (USD)
 * @param decimals - Number of decimal places (default: 2)
 */
export function formatUsd(amount: number, decimals = 2): string {
  return formatFiat(amount, "USD", decimals);
}

// ============================================================================
// Token Grouping and Consolidation
// ============================================================================

/**
 * Groups tokens by chain ID for efficient batch processing per chain
 *
 * @param tokens - Array of objects with chainId property
 * @returns Map of chainId to array of tokens on that chain
 */
export function groupTokensByChain<T extends { chainId: number }>(tokens: T[]): Map<number, T[]> {
  const grouped = new Map<number, T[]>();

  for (const token of tokens) {
    const existing = grouped.get(token.chainId) ?? [];
    existing.push(token);
    grouped.set(token.chainId, existing);
  }

  return grouped;
}

/**
 * Groups source tokens by chain and wallet address for efficient processing
 *
 * @param sourceTokens - Array of tokens to group
 * @returns Array of token groups, where each group represents tokens from the same chain and wallet
 *
 * @example
 * // Returns:
 * [[token1, token2], [token3]]
 */
export function groupTokensByChainAndWallet(sourceTokens: TokenAmount[]): TokenAmount[][] {
  const grouped = new Map<string, TokenAmount[]>();

  for (const token of sourceTokens) {
    const key = `${token.chainId}-${token.walletAddress}`;
    if (!grouped.has(key)) {
      grouped.set(key, []);
    }
    grouped.get(key)?.push(token);
  }

  return Array.from(grouped.values());
}

/**
 * Consolidates tokens by summing amounts for duplicate token addresses
 *
 * @param tokens - Array of tokens to consolidate
 * @returns Array of consolidated tokens with summed amounts
 *
 * @example
 * // Consolidate tokens across same chain/wallet/token
 * const consolidated = consolidateTokenAmounts(tokens);
 */
export function consolidateTokenAmounts(tokens: TokenAmount[]): TokenAmount[] {
  const consolidatedMap = new Map<string, TokenAmount>();

  for (const token of tokens) {
    const tokenAddress = getAddress(token.token);
    const keyParts = [token.chainId.toString(), tokenAddress, getAddress(token.walletAddress)];
    const key = keyParts.join("-");

    const existing = consolidatedMap.get(key);
    if (existing) {
      consolidatedMap.set(key, {
        ...existing,
        amount: existing.amount + token.amount,
      });
    } else {
      consolidatedMap.set(key, {
        ...token,
        token: tokenAddress,
      });
    }
  }

  return Array.from(consolidatedMap.values());
}

/**
 * Reads the on-chain balance of `tokenAddress` for `walletAddress` on `chainId`.
 * Native (zero-address) tokens go through `getNativeBalance`; ERC20 reads are
 * wrapped in `retryOnRateLimit` to match the rest of the codebase's RPC reads.
 * Errors propagate — callers decide whether an RPC failure should pause an
 * execution or be tolerated.
 */
export async function getTokenBalance(chainId: number, walletAddress: Address, tokenAddress: Address): Promise<bigint> {
  if (isAddressEqual(tokenAddress, zeroAddress)) {
    const chain = chains[chainId as keyof typeof chains];
    return getNativeBalance(chain, walletAddress, transports?.[chainId as keyof typeof transports]);
  }
  const publicClient = getPublicClient(chainId);
  return retryOnRateLimit(() =>
    publicClient.readContract({
      address: tokenAddress,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [walletAddress],
    }),
  );
}

/**
 * Builds ERC20 approval calls for the given tokens if needed.
 * Automatically deduplicates identical tokens (same chain, wallet, and token address) and sums their amounts.
 * Checks current allowance and only creates approval call if insufficient.
 * @param tokens - Single token or array of tokens to approve.
 * @param spender - The spender address (router, contract, etc).
 * @returns Array of approval calls needed.
 */
export async function buildERC20ApprovalCalls(tokens: TokenAmount | TokenAmount[], spender: Address): Promise<Call[]> {
  const tokenArray = Array.isArray(tokens) ? tokens : [tokens];
  const calls: Call[] = [];

  if (tokenArray.length === 0) {
    return calls;
  }

  const chainId = tokenArray[0]?.chainId;
  if (!chainId) {
    return calls;
  }

  const publicClient = getPublicClient(chainId);

  // Consolidate duplicate tokens by summing amounts for approval
  const uniqueTokens = consolidateTokenAmounts(tokenArray);

  // Process each unique token with summed amounts
  for (const t of uniqueTokens) {
    // Skip native coin (it doesn't need to be approved)
    if (t.token === zeroAddress) continue;

    // Skip tokens that don't need to be approved
    if (t.amount === 0n) continue;

    // Check current allowance
    const [currentAllowance] = await tryCatch(
      publicClient.readContract({
        address: t.token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [t.walletAddress, spender],
      }),
    );

    // Only approve if current allowance is insufficient
    if ((currentAllowance ?? 0n) < t.amount) {
      calls.push({
        to: t.token,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: "approve",
          args: [spender, t.amount],
        }),
      });
    }
  }

  return calls;
}
