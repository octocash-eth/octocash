import { RefreshCw } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { CheckAgain } from "~/components/safes/check-again";
import { FoundSafes } from "~/components/safes/found-safes";
import { SafeCard } from "~/components/safes/safe-card";
import { SafesOnly } from "~/components/safes/safes-only";
import { ConnectWallet } from "~/components/site/connect-wallet";
import { SeaMain, SeaPage, seaTitle } from "~/components/site/sea-page";
import { Button } from "~/components/ui/button";
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import { addressesKey, type SafeCheck } from "~/hooks/use-enabled-safe-accounts";
import { useHistoryEntries } from "~/hooks/use-history-entries";
import { useSafeBalances } from "~/hooks/use-safe-balances";
import { useSafeSearch } from "~/hooks/use-safe-search";
import { useSpendableAccounts } from "~/hooks/use-spendable-accounts";
import { lookalikes } from "~/lib/safe-ownership";
import { type SafeTodo, safeTodos } from "~/lib/safe-todo";
import { generateMeta } from "~/utils/meta";

export function meta() {
  return generateMeta({
    title: "Safes",
    description: "Find and manage the Safes you can sign for",
    url: "/safes",
    noIndex: true,
  });
}

/** For screen readers; the text with "Try again." is on the page itself. */
const INCOMPLETE = "Some networks didn't answer.";

export default function Safes() {
  return (
    <SafesOnly>
      <SafesPage />
    </SafesOnly>
  );
}

function SafesPage() {
  const connected = useConnectedAddresses();
  if (connected.length === 0) {
    return (
      <SeaPage isWelcome>
        <SeaMain className="flex flex-col pb-9 pt-8 md:pt-12 md:pb-[92px]">
          <ConnectWallet>Connect your wallet to find and use the Safes you can sign for.</ConnectWallet>
        </SeaMain>
      </SeaPage>
    );
  }
  return (
    <SeaPage>
      <SeaMain>
        {/* What was found is about these wallets. */}
        <SafesOfWallets key={addressesKey(connected)} />
      </SeaMain>
    </SeaPage>
  );
}

function SafesOfWallets() {
  const spendable = useSpendableAccounts();
  const { enabledSafes, changeEnabledSafes, safeStatus, isCheckingSafes, checkSafesAgain } = spendable;
  const { found, isSearching, search, searchAgain, close } = useSafeSearch();
  const entries = useHistoryEntries();
  const todos = useMemo(() => safeTodos(entries), [entries]);
  const refreshButton = useRef<HTMLButtonElement>(null);
  // So that the end of it is announced too.
  const [hasCheckedAgain, setHasCheckedAgain] = useState(false);
  const hasSafes = enabledSafes.length > 0;

  const closeBox = () => {
    close();
    refreshButton.current?.focus();
  };
  const status = isSearching
    ? "Looking for Safes…"
    : found
      ? found.isComplete
        ? "Finished looking for Safes."
        : INCOMPLETE
      : hasCheckedAgain && isCheckingSafes
        ? "Checking your Safes…"
        : safeStatus === "error"
          ? INCOMPLETE
          : hasCheckedAgain && safeStatus === "ready"
            ? "Every network answered."
            : "";

  return (
    <>
      <div className="mt-3 mb-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 max-md:mt-1">
        <h1 className={seaTitle}>Safes</h1>
        <Button
          ref={refreshButton}
          variant="outline"
          className="aria-disabled:cursor-default aria-disabled:opacity-50 max-md:h-11"
          // Not `disabled`: that would take the focus away.
          aria-disabled={isSearching}
          onClick={() => {
            if (!isSearching) void search();
          }}
        >
          <RefreshCw aria-hidden className={isSearching ? "animate-spin" : undefined} />
          Refresh Safes
        </Button>
      </div>
      <p className="mb-5 max-w-[640px] text-sm text-muted-foreground">
        Each Safe has its own money and its own history. Octocash never mixes it with your wallets or with another Safe.
      </p>
      {/* Always there, because screen readers ignore the first text of a new live region. */}
      <p role="status" className={isSearching ? "mb-4 text-sm" : "sr-only"}>
        {status}
      </p>
      {found && (
        <FoundSafes
          found={found}
          enabledSafes={enabledSafes}
          knownSafes={spendable.safes}
          partlyReadSafes={spendable.partlyReadSafes}
          safeChecks={spendable.safeChecks}
          todos={todos}
          isSearching={isSearching}
          onSearchAgain={() => void searchAgain()}
          onSave={(change) => {
            changeEnabledSafes(change);
            closeBox();
          }}
          onClose={closeBox}
        />
      )}
      {!found && !isSearching && safeStatus === "error" && (
        <CheckAgain
          isChecking={isCheckingSafes}
          onClick={() => {
            setHasCheckedAgain(true);
            checkSafesAgain();
          }}
          className="mb-4"
        />
      )}
      {!hasSafes && !found && !isSearching && (
        <div className="rounded-xl border border-border bg-card px-5 py-14 text-center">
          <p className="mb-1.5 text-lg leading-[26px] font-semibold">No Safes yet</p>
          <p className="text-sm text-muted-foreground">Press "Refresh Safes" to look for the ones you can sign for.</p>
        </div>
      )}
      {hasSafes && <SafeCards spendable={spendable} todos={todos} />}
    </>
  );
}

/** Why a Safe has nobody who can sign for it. Only one that was read everywhere tells that for certain. */
function whyMissing(check: SafeCheck | undefined) {
  if (check?.status === "loading") return "loading";
  return check?.status === "read" && check.failedChainIds.length === 0 ? "not-yours" : "unread";
}

/** Apart, so that without Safes no balances are looked up. */
function SafeCards({
  spendable: { enabledSafes, safes, safeChecks, partlyReadSafes },
  todos,
}: {
  spendable: ReturnType<typeof useSpendableAccounts>;
  todos: ReadonlyMap<string, SafeTodo>;
}) {
  const balanceOf = useSafeBalances({ safes, partlyRead: partlyReadSafes, added: enabledSafes });
  const alike = lookalikes(enabledSafes);
  return (
    <ul
      aria-label="Your Safes"
      className="grid grid-cols-[minmax(0,1fr)] gap-4 md:grid-cols-[repeat(auto-fill,minmax(min(380px,100%),1fr))]"
    >
      {enabledSafes.map((address) => {
        const key = address.toLowerCase();
        return (
          <li key={key}>
            <SafeCard
              address={address}
              safe={safes.find((safe) => safe.address.toLowerCase() === key)}
              missing={whyMissing(safeChecks.get(key))}
              isLookalike={alike.has(key)}
              balance={balanceOf(address)}
              todo={todos.get(key)?.text}
            />
          </li>
        );
      })}
    </ul>
  );
}
