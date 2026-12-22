import { useMemo } from "react";
import type { Address } from "viem";
import { sumTokens, type TokenSum } from "~/components/dashboard/token-sum";
import { useOnRunEnd } from "~/context/run-provider";
import { type AccountsMap, controlledChainIds, type SafeAccount } from "~/lib/accounts";
import { useWalletTokens } from "./use-wallet-tokens";

/** What a Safe holds. Null while that is still being read. */
export type SafeBalance =
  | (TokenSum & {
      /** Something couldn't be read. */
      isPartlyRead: boolean;
      /** More can still come in: tokens, or their prices. */
      isStillLoading: boolean;
    })
  | null;

interface Options {
  /** Must stay the same array while nothing changed. */
  safes: readonly SafeAccount[];
  /** Lowercase addresses of those of which some network isn't known. */
  partlyRead: ReadonlySet<string>;
  /** The Safes in Octocash. Zerion isn't asked about any other. */
  added: readonly Address[];
}

/**
 * What each of these Safes holds on the networks where the person can sign for it. All in one scan per network, so an
 * amount shows once every Safe is read, and a network that fails counts for every Safe on it.
 */
export function useSafeBalances({ safes, partlyRead, added }: Options) {
  const addresses = useMemo(() => safes.map(({ address }) => address), [safes]);
  const accounts = useMemo<AccountsMap>(
    () => new Map(safes.map((safe) => [safe.address.toLowerCase(), safe])),
    [safes],
  );
  const { tokens, usdOf, isPricePending, isTotalReady, isStillReading, failedChainIds, discoveryOf, refresh } =
    useWalletTokens({ addresses, accounts, discoverFor: added });
  useOnRunEnd(() => {
    if (safes.length > 0) refresh();
  });

  return (address: string): SafeBalance => {
    const key = address.toLowerCase();
    const safe = safes.find((one) => one.address.toLowerCase() === key);
    if (!isTotalReady || !safe) return null;
    const sum = sumTokens(
      tokens.filter(({ walletAddress }) => walletAddress.toLowerCase() === key),
      { usdOf, isPricePending },
    );
    const discovery = discoveryOf(address);
    const isStillLoading = isStillReading || sum.pendingCount > 0 || discovery === "busy";
    if (isStillLoading && sum.pricedCount === 0) return null;
    const isPartlyRead =
      partlyRead.has(key) ||
      discovery === "missing" ||
      controlledChainIds(safe).some((chainId) => failedChainIds.includes(chainId));
    return { ...sum, isPartlyRead, isStillLoading };
  };
}

/** The amount as text. One that isn't complete never looks final. */
export function balanceText(balance: NonNullable<SafeBalance>, formatFiat: (usd: number) => string): string {
  const { usd, pricedCount, unpricedCount, isPartlyRead, isStillLoading } = balance;
  if (isPartlyRead && pricedCount === 0) return "Not known";
  if (pricedCount === 0 && unpricedCount > 0) return "No price";
  return isPartlyRead || isStillLoading ? `~${formatFiat(usd)}` : formatFiat(usd);
}
