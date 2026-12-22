import { useCallback, useMemo } from "react";
import { type Address, getAddress, isAddress } from "viem";
import { type AccountsMap, controlledChainIds, type SafeAccount, type WalletAccount } from "~/lib/accounts";
import { useConnectedAddresses } from "./use-connected-addresses";
import { useEnabledSafeAccounts } from "./use-enabled-safe-accounts";
import { storedSafesNow, useEnabledSafes } from "./use-enabled-safes";
import { useSmartAccounts } from "./use-smart-accounts";

export { useEnabledSafes } from "./use-enabled-safes";

/** Where the added Safes are: still being loaded, read (also when there are none), or not all could be read. */
export type SafesStatus = "loading" | "ready" | "error";

/** Safes to add to Octocash, and to remove from it. */
export interface SafesChange {
  add: Address[];
  remove: Address[];
}

/**
 * Whose money the app can use: the connected accounts, and apart from them the
 * Safes the person added on the Safes page — together with the accounts map
 * that tells planning/execution which addresses are Safes or ERC-4337 smart
 * wallets. Safes are opt-in (persisted across sessions) so that a treasury
 * signer isn't suddenly flooded with every DAO Safe they sit on; smart
 * accounts need no opt-in — they ARE the connected wallet, the map entry just
 * annotates their kind.
 */
export function useSpendableAccounts() {
  const accountAddresses = useConnectedAddresses();
  const [storedSafes, setStoredSafes, { isPersistent }] = useEnabledSafes();
  const {
    safes: checkedSafes,
    shownSafes,
    partlyRead,
    checks,
    hasUnchecked,
    isLoading,
    isFetching,
    refetch,
  } = useEnabledSafeAccounts(storedSafes);
  const { smartAccounts } = useSmartAccounts();

  const enabledSafes = useMemo<Address[]>(
    () => [...new Set(storedSafes.filter((address) => isAddress(address)).map((address) => getAddress(address)))],
    [storedSafes],
  );

  // A Safe with no controlled deployment can't be spent from at all.
  const safes = useMemo(() => shownSafes.filter((safe) => controlledChainIds(safe).length > 0), [shownSafes]);

  const { accounts, shownAccounts } = useMemo(() => {
    const isShown = (safe: SafeAccount) => safes.some(({ address }) => address === safe.address);
    const mapOf = (these: SafeAccount[]): AccountsMap =>
      new Map<string, WalletAccount>(
        [...these, ...smartAccounts].map((account) => [account.address.toLowerCase(), account]),
      );
    // One that shows but wasn't checked anywhere is still a Safe. Without an entry it would count as a wallet.
    return { accounts: mapOf(checkedSafes.filter(isShown)), shownAccounts: mapOf(safes) };
  }, [safes, checkedSafes, smartAccounts]);

  const hasFailed = [...checks.values()].some(
    ({ status, failedChainIds }) => status === "unread" || failedChainIds.length > 0,
  );

  const changeEnabledSafes = useCallback(
    ({ add, remove }: SafesChange) => {
      const removed = new Set(remove.map((address) => address.toLowerCase()));
      setStoredSafes((known) => {
        // When nothing can be saved, what this page knows is all there is.
        const now = (isPersistent && storedSafesNow()) || known;
        const all = [...now, ...add].map((address) => address.toLowerCase());
        return [...new Set(all)].filter((address) => !removed.has(address));
      });
    },
    [setStoredSafes, isPersistent],
  );

  return {
    /** The connected wallets. */
    accountAddresses,
    /** Account-kind lookup for the connected wallets and `safes`, to plan with: only with what was checked. */
    accounts,
    /** The same, to show with: also with what a network that fails now said before. */
    shownAccounts,
    /** The added Safes that the person can sign for on some network, as `shownAccounts` has them. */
    safes,
    /** Of all added Safes. "error" when some network didn't answer for one of them. */
    safeStatus: (isLoading ? "loading" : hasFailed ? "error" : "ready") as SafesStatus,
    /** The same, but only for a network where an added Safe is, or can be. */
    hasUncheckedSafes: hasUnchecked,
    /** How far each added Safe got, by lowercase address. */
    safeChecks: checks,
    /** Lowercase addresses of the added Safes of which something isn't known, not even from earlier. */
    partlyReadSafes: partlyRead,
    /** The added Safes, straight from localStorage, so a service that doesn't answer never hides one. */
    enabledSafes,
    changeEnabledSafes,
    isCheckingSafes: isFetching,
    checkSafesAgain: refetch,
  };
}
