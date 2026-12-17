import { functionalUpdate, type OnChangeFn, type RowSelectionState } from "@tanstack/react-table";
import * as React from "react";
import { createPortal } from "react-dom";
import type { Address } from "viem";
import { ConsolidateTokensModal } from "~/components/consolidate-tokens-modal";
import { BalanceSidebar } from "~/components/dashboard/balance-sidebar";
import { MobileTotal } from "~/components/dashboard/mobile-total";
import { SelectionBar } from "~/components/dashboard/selection-bar";
import { selectionText } from "~/components/dashboard/selection-card";
import { sumTokens } from "~/components/dashboard/token-sum";
import { Button } from "~/components/ui/button";
import { useIsMobile } from "~/hooks/use-is-mobile";
import { useWalletTokens } from "~/hooks/use-wallet-tokens";
import { type AccountsMap, accountFor } from "~/lib/accounts";
import { getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { DataTable } from "./data-table";

interface WalletTableProps {
  connectedAddresses?: readonly string[];
  /** Account-kind lookup for `connectedAddresses`; absent entries are EOAs. */
  accounts?: AccountsMap;
  /**
   * Shows the Addresses / Safes tabs — token selection is scoped to one
   * wallet kind per consolidation, so Safe-held funds always plan with a
   * Safe intermediate (funds never transit an EOA).
   */
  showSafesTab?: boolean;
}

type WalletTab = "addresses" | "safes";

// Empty state component
const EmptyState = ({ hasAddresses }: { hasAddresses: boolean }) => (
  <div className="flex flex-col items-center justify-center h-64 text-center">
    <p className="mb-2 text-muted-foreground">No tokens found</p>
    <p className="text-sm text-muted-foreground">
      {hasAddresses ? "Connect a wallet with tokens or try a different address" : "Connect a wallet to see your tokens"}
    </p>
  </div>
);

/** The part of `selection` that belongs to `tokens`. */
function selectionWithin(tokens: readonly TokenAmount[], selection: RowSelectionState): RowSelectionState {
  return Object.fromEntries(
    tokens
      .map(getTokenId)
      .filter((id) => selection[id])
      .map((id) => [id, true]),
  );
}

/** The modal's trigger, shown in `place`, in the sidebar or the mobile bar. */
function ConsolidateButton({ place, ...props }: { place: HTMLElement | null } & React.ComponentProps<typeof Button>) {
  if (!place) return null;
  return createPortal(
    <Button
      {...props}
      // Leaves room for the shadow, which a disabled button doesn't have.
      className="h-12 w-[calc(100%-3px)] text-base font-semibold disabled:w-full disabled:border-neutral-400 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100 md:h-[46px] dark:disabled:border-input dark:disabled:bg-transparent dark:disabled:opacity-60"
    >
      Consolidate tokens
    </Button>,
    place,
  );
}

export function WalletTable({ connectedAddresses = [], accounts, showSafesTab = false }: WalletTableProps) {
  const isMobile = useIsMobile();
  const [storedSelection, setStoredSelection] = React.useState<RowSelectionState>({});
  const [buttonPlace, setButtonPlace] = React.useState<HTMLElement | null>(null);
  const [activeTab, setActiveTab] = React.useState<WalletTab>("addresses");
  const listRef = React.useRef<HTMLElement>(null);
  const showTabs = showSafesTab;

  // Selection must never span both kinds — clear it when switching tabs.
  const switchTab = React.useCallback((tab: WalletTab) => {
    setActiveTab(tab);
    setStoredSelection({});
  }, []);

  const addresses = React.useMemo(() => Array.from(connectedAddresses) as Address[], [connectedAddresses]);

  const {
    tokens: walletTokens,
    usdOf,
    isPricePending,
    isLoading,
    isTotalReady,
    isRefreshing,
    error,
    refresh,
  } = useWalletTokens({ addresses, accounts });

  // Scope rows to the active tab's wallet kind: Safes on their own tab
  // (custody + co-signing make mixed plans incoherent), everything the user
  // signs synchronously — EOAs and connected ERC-4337 smart wallets — on the
  // Addresses tab. Without tabs (no Safes discovered), all rows pass through.
  const matchesTab = React.useCallback(
    (token: TokenAmount): boolean => {
      if (!showTabs) return true;
      const kind = accountFor(accounts, token.walletAddress).kind;
      return activeTab === "safes" ? kind === "safe" : kind !== "safe";
    },
    [showTabs, activeTab, accounts],
  );

  const tokens = React.useMemo(() => walletTokens.filter(matchesTab), [walletTokens, matchesTab]);

  // A rescan can remove a selected token. Its key then no longer counts, and the next change drops it, so it can't
  // come back selected on top of a full selection.
  const rowSelection = selectionWithin(tokens, storedSelection);
  const selected = tokens.filter((token) => rowSelection[getTokenId(token)]);
  const changeSelection: OnChangeFn<RowSelectionState> = (updater) =>
    setStoredSelection((stored) => functionalUpdate(updater, selectionWithin(tokens, stored)));
  const clearSelection = () => {
    setStoredSelection({});
    // "Clear" disappears with the selection, and on mobile so does everything around it.
    listRef.current?.focus({ preventScroll: true });
  };

  const handleRefresh = React.useCallback(() => {
    setStoredSelection({});
    refresh();
  }, [refresh]);

  const zerionApiKeyMissing = !import.meta.env.VITE_ZERION_API_KEY;

  const walletTabs = showTabs ? (
    <div
      role="tablist"
      aria-label="Wallet kind"
      className="inline-flex rounded-md border border-border p-0.5 bg-muted/40"
    >
      {(
        [
          ["addresses", "Addresses"],
          ["safes", "Safes"],
        ] as const
      ).map(([tab, label]) => (
        <button
          key={tab}
          type="button"
          role="tab"
          aria-selected={activeTab === tab}
          onClick={() => switchTab(tab)}
          className={
            activeTab === tab
              ? "rounded px-3 py-1 text-sm font-medium bg-background shadow-sm"
              : "rounded px-3 py-1 text-sm text-muted-foreground hover:text-foreground"
          }
        >
          {label}
        </button>
      ))}
    </div>
  ) : null;

  const balanceProps = {
    tokens,
    usdOf,
    isPricePending,
    isLoading: !isTotalReady,
    isRefreshing: isRefreshing || isLoading,
    onRefresh: handleRefresh,
  };
  const action = <div ref={setButtonPlace} />;

  return (
    <div className="space-y-4">
      {/* The only place that announces the selection, whatever the layout. It is always there, because screen readers
          ignore the first text of a new live region. */}
      <p aria-live="polite" className="sr-only">
        {selectionText(selected.length)}
      </p>
      {zerionApiKeyMissing && (
        <div className="p-4 text-muted-foreground rounded-md bg-muted border border-border">
          VITE_ZERION_API_KEY is not set — tokens outside Delora&apos;s catalog won&apos;t be discovered.
        </div>
      )}
      {error && <div className="p-4 text-red-700 rounded-md bg-red-50">{error}</div>}
      {tokens.length > 0 || isLoading ? (
        // Below the sidebar, room for the support button.
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 max-md:gap-2 md:pb-14 lg:grid-cols-[minmax(0,1fr)_368px]">
          {isMobile && <MobileTotal {...balanceProps} />}
          <DataTable
            ref={listRef}
            filterScope={activeTab}
            data={tokens}
            usdOf={usdOf}
            isPricePending={isPricePending}
            rowSelection={rowSelection}
            onRowSelectionChange={changeSelection}
            toolbarStart={walletTabs}
          />
          {!isMobile && (
            // Beside the list it stays in place below the site header. On a low screen it scrolls by itself, with the
            // scrollbar in the page margin, so that the cards keep their width. The room below them is for the support
            // button.
            <div className="max-lg:order-first lg:sticky lg:top-[89px] lg:-mr-4 lg:max-h-[calc(100dvh-105px)] lg:overflow-y-auto lg:[scrollbar-width:thin]">
              <div className="lg:w-[368px] lg:pb-14">
                <BalanceSidebar {...balanceProps} selected={selected} onClear={clearSelection} action={action} />
              </div>
            </div>
          )}
          {isMobile && selected.length > 0 && (
            <SelectionBar
              count={selected.length}
              sum={sumTokens(selected, { usdOf, isPricePending })}
              onClear={clearSelection}
              action={action}
            />
          )}
        </div>
      ) : (
        <>
          {/* Keep the tabs reachable so an empty tab (e.g. Safes with no
              tokens) still offers a way back to the other one. */}
          {walletTabs}
          <EmptyState hasAddresses={connectedAddresses.length > 0} />
        </>
      )}
      {/* Outside the layout, so that rotating a phone or running out of tokens can't unmount an open modal. Only its
          button moves. The modal itself keeps the tokens of a running consolidation. */}
      <ConsolidateTokensModal
        tokens={tokens}
        rowSelection={rowSelection}
        selectedRows={selected.length}
        onComplete={handleRefresh}
        accounts={accounts}
        trigger={<ConsolidateButton place={buttonPlace} disabled={selected.length === 0} />}
      />
    </div>
  );
}
