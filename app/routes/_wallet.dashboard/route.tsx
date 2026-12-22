import { TokenWorkspace } from "~/components/dashboard/token-workspace";
import { CheckAgain } from "~/components/safes/check-again";
import { SiteHeader } from "~/components/site";
import { ConnectWallet } from "~/components/site/connect-wallet";
import { useSpendableAccounts } from "~/hooks/use-spendable-accounts";
import { ACCOUNTS } from "~/lib/run-scope";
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
    safeStatus,
    safeChecks,
    hasUncheckedSafes,
    isCheckingSafes,
    checkSafesAgain,
  } = useSpendableAccounts();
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
            <TokenWorkspace
              scope={ACCOUNTS}
              addresses={accountAddresses}
              accounts={accounts}
              shownAccounts={shownAccounts}
              safeChecks={safeChecks}
            />
          </div>
        </div>
      ) : (
        <ConnectWallet>Connect your wallet to view and consolidate your tokens across multiple chains.</ConnectWallet>
      )}
    </div>
  );
}
