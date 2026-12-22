import { TokenWorkspace } from "~/components/dashboard/token-workspace";
import { CheckAgain } from "~/components/safes/check-again";
import { ConnectWallet } from "~/components/site/connect-wallet";
import { SeaMain, SeaPage } from "~/components/site/sea-page";
import { supportedChains } from "~/data/supported-chains";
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

  if (accountAddresses.length === 0) {
    return (
      <SeaPage isWelcome>
        <SeaMain className="flex flex-col pb-9 pt-8 md:pt-12 md:pb-[92px]">
          <ConnectWallet>
            {`Octo looks through ${supportedChains.length} chains and brings everything you own into one list. You pick what to consolidate.`}
          </ConnectWallet>
        </SeaMain>
      </SeaPage>
    );
  }

  return (
    <SeaPage>
      <SeaMain className="max-md:has-data-[slot=total-header]:pt-0">
        <h1 className="sr-only">Dashboard</h1>
        {/* Always there, because screen readers ignore the first text of a new live region. */}
        <p role="status" className="sr-only">
          {isUnchecked && SAFES_UNCHECKED}
        </p>
        <div className="space-y-4">
          {isUnchecked && (
            <CheckAgain isChecking={isCheckingSafes} onClick={checkSafesAgain} className="max-md:mt-3">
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
      </SeaMain>
    </SeaPage>
  );
}
