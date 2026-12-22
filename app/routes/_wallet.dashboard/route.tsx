import { useMemo } from "react";
import { CheckAgain } from "~/components/safes/check-again";
import { SiteHeader } from "~/components/site";
import { ConnectWallet } from "~/components/site/connect-wallet";
import { WalletTable } from "~/components/wallet-table";
import { useSpendableAccounts } from "~/hooks/use-spendable-accounts";
import { generateMeta } from "~/utils/meta";

export function meta() {
  return generateMeta({
    title: "Dashboard",
    description: "View and manage your tokens across multiple chains",
    url: "/dashboard",
    noIndex: true,
  });
}

const SAFES_UNCHECKED = "We couldn't check your Safes on every network.";

export default function Dashboard() {
  const {
    accountAddresses,
    accounts,
    shownAccounts,
    safes,
    safeStatus,
    safeChecks,
    hasUncheckedSafes,
    enabledSafes,
    isCheckingSafes,
    checkSafesAgain,
  } = useSpendableAccounts();
  const addresses = useMemo(
    () => [...accountAddresses, ...safes.map(({ address }) => address)],
    [accountAddresses, safes],
  );

  const isUnchecked = safeStatus === "error" && hasUncheckedSafes;

  return (
    <div className="flex flex-col min-h-svh bg-linear-to-br from-background to-accent/10">
      <SiteHeader />

      {accountAddresses.length > 0 ? (
        <div className="flex-1 p-4">
          {/* Always there, because screen readers ignore the first text of a new live region. */}
          <p role="status" className="sr-only">
            {isUnchecked && SAFES_UNCHECKED}
          </p>
          <div className="w-full max-w-7xl mx-auto space-y-4">
            {isUnchecked && (
              <CheckAgain isChecking={isCheckingSafes} onClick={checkSafesAgain}>
                {SAFES_UNCHECKED}
              </CheckAgain>
            )}
            <WalletTable
              connectedAddresses={addresses}
              accounts={accounts}
              shownAccounts={shownAccounts}
              safeChecks={safeChecks}
              // Gated on the localStorage opt-in count, not on network
              // discovery — the tabs can't vanish when the Safe API throttles.
              showSafesTab={enabledSafes.length > 0}
            />
          </div>
        </div>
      ) : (
        <ConnectWallet>Connect your wallet to view and consolidate your tokens across multiple chains.</ConnectWallet>
      )}
    </div>
  );
}
