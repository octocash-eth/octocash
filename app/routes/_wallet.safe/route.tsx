import { Loader2 } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { type Address, getAddress, isAddress } from "viem";
import { TokenWorkspace } from "~/components/dashboard/token-workspace";
import { RunsHistory } from "~/components/history/runs-history";
import { SafeBar, type SafeOnChain } from "~/components/run/safe-bar";
import { CheckAgain } from "~/components/safes/check-again";
import { CANT_SIGN, CHECKING, COULDNT_CHECK } from "~/components/safes/safe-text";
import { SiteHeader } from "~/components/site";
import { ConnectWallet } from "~/components/site/connect-wallet";
import { useIsHydrated } from "~/hooks/use-is-hydrated";
import { useSpendableAccounts } from "~/hooks/use-spendable-accounts";
import { accountFor } from "~/lib/accounts";
import { type RunScope, scopeKey } from "~/lib/run-scope";
import { generateMeta } from "~/utils/meta";

export function meta() {
  return generateMeta({
    title: "Safe",
    description: "Use the money of one of your Safes",
    url: "/safe",
    noIndex: true,
  });
}

export const NOT_ADDED = "This Safe isn't in Octocash yet";
const UNCHECKED = "We couldn't check this Safe on every network.";

/** The Safe of the address in the page's link, when it is a Safe that the person added. */
function useAddedSafe(param: string | null, enabledSafes: readonly Address[]): Address | null {
  if (!param || !isAddress(param, { strict: false })) return null;
  const address = getAddress(param);
  return enabledSafes.some((safe) => safe === address) ? address : null;
}

export default function SafePage() {
  const [searchParams] = useSearchParams();
  const isHydrated = useIsHydrated();
  const spendable = useSpendableAccounts();
  const safe = useAddedSafe(isHydrated ? searchParams.get("address") : null, spendable.enabledSafes);
  const tab = searchParams.get("tab") === "history" ? "history" : "tokens";

  let content: React.ReactNode;
  if (!isHydrated) {
    content = (
      <p role="status" className="flex items-center justify-center gap-2 py-24 text-sm text-muted-foreground">
        <Loader2 aria-hidden className="size-5 animate-spin" />
        Loading…
      </p>
    );
  } else if (!safe) {
    content = <NotAdded />;
  } else {
    content = <InSafe key={scopeKey({ kind: "safe", safe })} safe={safe} tab={tab} spendable={spendable} />;
  }

  return (
    <div className="flex min-h-svh flex-col bg-linear-to-br from-background to-accent/10">
      <SiteHeader isInSafe={safe !== null} />
      {content}
    </div>
  );
}

function NotAdded() {
  return (
    <main className="flex-1 px-4 pt-5 pb-24">
      <div className="mx-auto w-full max-w-7xl">
        <div className="rounded-[14px] border border-border bg-card px-5 py-16 text-center">
          <h1 className="mb-1.5 text-lg leading-[26px] font-semibold">{NOT_ADDED}</h1>
          <p className="mb-5 text-sm text-muted-foreground">Add it on the Safes page to use its money here.</p>
          <Link
            to="/safes"
            className="inline-flex h-11 items-center font-medium text-pink-700 underline underline-offset-4 dark:text-pink-400"
          >
            Go to Safes
          </Link>
        </div>
      </div>
    </main>
  );
}

interface InSafeProps {
  safe: Address;
  tab: "tokens" | "history";
  spendable: ReturnType<typeof useSpendableAccounts>;
}

/** Everything of one Safe. Its own `key`, so that nothing of another Safe stays. */
function InSafe({ safe, tab, spendable }: InSafeProps) {
  const { accountAddresses, accounts, shownAccounts, safeChecks, isCheckingSafes, checkSafesAgain } = spendable;
  const scope: RunScope = { kind: "safe", safe };
  const shown = accountFor(shownAccounts, safe);
  const networks: SafeOnChain[] =
    shown.kind === "safe"
      ? Object.values(shown.deployments)
          .filter(({ controlled }) => controlled)
          .map(({ chainId, owners, threshold }) => ({ chainId, owners: owners.length, threshold }))
      : [];
  const check = safeChecks.get(safe.toLowerCase());
  const isConnected = accountAddresses.length > 0;

  let tokens: React.ReactNode;
  if (!isConnected) {
    tokens = <ConnectWallet>Connect a wallet that owns this Safe to use its money.</ConnectWallet>;
  } else if (shown.kind === "safe" && networks.length > 0) {
    const isUnchecked = check !== undefined && (check.status === "unread" || check.failedChainIds.length > 0);
    tokens = (
      <div className="space-y-4">
        {/* Always there, because screen readers ignore the first text of a new live region. */}
        <p role="status" className="sr-only">
          {isUnchecked && UNCHECKED}
        </p>
        {isUnchecked && (
          <CheckAgain isChecking={isCheckingSafes} onClick={checkSafesAgain}>
            {UNCHECKED}
          </CheckAgain>
        )}
        <TokenWorkspace
          scope={scope}
          addresses={[safe]}
          accounts={accounts}
          shownAccounts={shownAccounts}
          safeChecks={safeChecks}
        />
      </div>
    );
  } else if (!check || check.status === "loading") {
    tokens = <p className="py-16 text-center text-sm text-muted-foreground">{CHECKING}</p>;
  } else if (check.status === "unread" || check.failedChainIds.length > 0) {
    tokens = (
      <CheckAgain isChecking={isCheckingSafes} onClick={checkSafesAgain} className="justify-center py-16">
        {COULDNT_CHECK}
      </CheckAgain>
    );
  } else {
    tokens = <p className="py-16 text-center text-sm text-muted-foreground">{CANT_SIGN}</p>;
  }

  return (
    <>
      <SafeBar address={safe} networks={networks} tab={tab} isPageTitle />
      <main className="flex-1 px-4 pt-5 pb-24 max-md:pt-3">
        <div className="mx-auto w-full max-w-7xl">
          {tab === "history" ? (
            <RunsHistory scope={scope} headingLevel="h2" />
          ) : (
            <>
              <h2 className="sr-only">Tokens</h2>
              {tokens}
            </>
          )}
        </div>
      </main>
    </>
  );
}
