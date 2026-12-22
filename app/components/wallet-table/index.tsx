import { functionalUpdate, type OnChangeFn, type RowSelectionState } from "@tanstack/react-table";
import * as React from "react";
import type { Address } from "viem";
import { AmountField } from "~/components/dashboard/amount-field";
import { BalanceSidebar } from "~/components/dashboard/balance-sidebar";
import { ACTION_BUTTON_CLASS, ConsolidatePanel, DestinationStep } from "~/components/dashboard/consolidate-panel";
import { MobileTotal } from "~/components/dashboard/mobile-total";
import { ModeSwitch } from "~/components/dashboard/mode-switch";
import { PaymentPanel } from "~/components/dashboard/payment-panel";
import { SelectionBar } from "~/components/dashboard/selection-bar";
import { selectionText } from "~/components/dashboard/selection-card";
import { sumTokens } from "~/components/dashboard/token-sum";
import { Button } from "~/components/ui/button";
import { useDashboardForm, useOnRunEnd } from "~/context/run-provider";
import { useConsolidationForm, withSelection } from "~/hooks/use-consolidation-form";
import type { SafeCheck } from "~/hooks/use-enabled-safe-accounts";
import { useIsMobile } from "~/hooks/use-is-mobile";
import { usePaymentForm, usePaymentMode } from "~/hooks/use-payment-form";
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
  /**
   * The same, to show tokens with: also the networks of a Safe that fail now but answered before. Nothing is planned
   * with those.
   */
  shownAccounts?: AccountsMap;
  /** How far each enabled Safe got: one chosen as the destination is waited for while it loads. */
  safeChecks?: ReadonlyMap<string, SafeCheck>;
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

function toRowSelection(ids: readonly string[]): RowSelectionState {
  return Object.fromEntries(ids.map((id) => [id, true as const]));
}

/** The part of `selection` that belongs to `tokens`. */
function selectionWithin(tokens: readonly TokenAmount[], selection: RowSelectionState): RowSelectionState {
  return Object.fromEntries(
    tokens
      .map(getTokenId)
      .filter((id) => selection[id])
      .map((id) => [id, true]),
  );
}

export function WalletTable({
  connectedAddresses = [],
  accounts,
  shownAccounts = accounts,
  showSafesTab = false,
  safeChecks,
}: WalletTableProps) {
  const isMobile = useIsMobile();
  // The selection is part of the tab's one dashboard form, with the amounts and the destination. It is still there when
  // the person comes back from reviewing a plan.
  const [form, updateForm] = useDashboardForm();
  const storedSelection = React.useMemo(() => toRowSelection(form.selection), [form.selection]);
  const setStoredSelection = React.useCallback(
    (selection: React.SetStateAction<RowSelectionState>) =>
      updateForm((current) => {
        const next = functionalUpdate(selection, toRowSelection(current.selection));
        return withSelection(
          current,
          Object.keys(next).filter((id) => next[id]),
        );
      }),
    [updateForm],
  );
  // Consolidate or send an exact amount; both forms are kept when switching.
  const [mode, setMode] = usePaymentMode();
  // Part of the form too, so that it is right after "Back", also when the Safes turn up after the page. A payment only
  // comes from the person's own wallets, never from a Safe.
  const activeTab: WalletTab = showSafesTab && form.isFromSafes && mode !== "payment" ? "safes" : "addresses";
  const isPayment = mode === "payment";
  // On mobile, the list is out of the way of the payment form until a token is to be added.
  const [isPaymentListOpen, setIsPaymentListOpen] = React.useState(false);
  // On mobile, the destination comes after the tokens, on the same page.
  const [step, setStep] = React.useState<"tokens" | "destination">("tokens");
  const tokensScroll = React.useRef(0);
  const nextReasonId = React.useId();
  const listRef = React.useRef<HTMLElement>(null);
  const showTabs = showSafesTab;

  // Selection must never span both kinds — clear it when switching tabs.
  const switchTab = React.useCallback(
    (tab: WalletTab) => {
      updateForm((current) => ({ ...withSelection(current, []), isFromSafes: tab === "safes" }));
    },
    [updateForm],
  );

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
  } = useWalletTokens({ addresses, accounts: shownAccounts });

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
  const consolidation = useConsolidationForm({ tokens, rowSelection, accounts, safeChecks, usdOf });
  const payment = usePaymentForm({ tokens: walletTokens, connected: addresses, accounts, usdOf, isActive: isPayment });
  // In a payment, the ticked cards are the tokens it uses. Ticking one adds it in place of the most expensive one the
  // app picked; unticking takes it out.
  const paymentSelection = React.useMemo(
    () => toRowSelection([...payment.pick.amounts.entries()].filter(([, amount]) => amount > 0n).map(([id]) => id)),
    [payment.pick],
  );
  const changePaymentSelection: OnChangeFn<RowSelectionState> = (updater) => {
    const next = functionalUpdate(updater, paymentSelection);
    for (const token of tokens) {
      const id = getTokenId(token);
      if (!!next[id] !== !!paymentSelection[id]) payment.toggle(id);
    }
  };
  const renderField = (token: TokenAmount) => {
    const id = getTokenId(token);
    if (isPayment) return null;
    if (!rowSelection[id]) return null;
    return (
      <AmountField
        token={token}
        value={consolidation.amounts[id]}
        error={consolidation.amountError(id)}
        onChange={(value) => consolidation.setAmount(id, value)}
      />
    );
  };
  const isInvalid = (token: TokenAmount) =>
    !isPayment && !!rowSelection[getTokenId(token)] && !!consolidation.amountError(getTokenId(token));
  const showsDestination = isMobile && !isPayment && step === "destination" && selected.length > 0;
  const isListHidden = showsDestination || (isMobile && isPayment && !isPaymentListOpen && !payment.isShort);
  const modeSwitch = (
    <ModeSwitch
      mode={mode}
      onChange={(next) => {
        setStep("tokens");
        setMode(next);
      }}
      isPaymentDisabled={activeTab === "safes"}
    />
  );
  const paymentPanel = (
    <PaymentPanel
      form={payment}
      tokens={tokens}
      isMobile={isMobile}
      onAddToken={() => {
        setIsPaymentListOpen(true);
        requestAnimationFrame(() => listRef.current?.focus());
      }}
    />
  );
  const toDestination = () => {
    tokensScroll.current = window.scrollY;
    setStep("destination");
    window.scrollTo(0, 0);
  };
  const toTokens = () => {
    setStep("tokens");
    // After the list is shown again.
    requestAnimationFrame(() => window.scrollTo(0, tokensScroll.current));
  };

  const clearSelection = () => {
    setStoredSelection({});
    // "Clear" disappears with the selection, and on mobile so does everything around it.
    listRef.current?.focus({ preventScroll: true });
  };

  const handleRefresh = React.useCallback(() => {
    setStoredSelection({});
    refresh();
  }, [refresh, setStoredSelection]);

  // Not the selection: that can be for the next run already.
  useOnRunEnd(refresh);

  const zerionApiKeyMissing = !import.meta.env.VITE_ZERION_API_KEY;

  const walletTabs =
    showTabs && !isPayment ? (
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
  const canGoOn = consolidation.amountReason === null;
  const nothingSelected = (
    <Button className={ACTION_BUTTON_CLASS} disabled>
      Consolidate tokens
    </Button>
  );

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
          {isMobile && isPayment && (
            <div className="min-w-0 space-y-4">
              <MobileTotal {...balanceProps} />
              {modeSwitch}
              {paymentPanel}
            </div>
          )}
          {/* Hidden, not gone, during the destination step: search, filters and the list are as they were. */}
          <div hidden={isListHidden} className="min-w-0 space-y-2">
            {isMobile && !isPayment && (
              <>
                <MobileTotal {...balanceProps} />
                <div className="pb-2">{modeSwitch}</div>
              </>
            )}
            <DataTable
              ref={listRef}
              filterScope={activeTab}
              data={tokens}
              usdOf={usdOf}
              isPricePending={isPricePending}
              rowSelection={isPayment ? paymentSelection : rowSelection}
              onRowSelectionChange={isPayment ? changePaymentSelection : changeSelection}
              toolbarStart={walletTabs}
              // In a payment, a card is ticked to replace one token: a whole page at once makes no sense.
              canSelectPage={!isPayment}
              renderField={renderField}
              isInvalid={isInvalid}
            />
          </div>
          {!isMobile && (
            // Beside the list it stays in place below the site header. On a low screen it scrolls by itself, with the
            // scrollbar in the page margin, so that the cards keep their width. It ends 56 px above the bottom of the
            // screen: that room is for the support button, and nothing scrolls under it below the sticky Review bar.
            <div className="max-lg:order-first lg:sticky lg:top-[89px] lg:-mr-4 lg:max-h-[calc(100dvh-161px)] lg:overflow-y-auto lg:[scrollbar-width:thin]">
              <div className="lg:w-[368px]">
                <BalanceSidebar
                  {...balanceProps}
                  selected={selected}
                  onClear={clearSelection}
                  action={selected.length === 0 && nothingSelected}
                  modeSwitch={modeSwitch}
                  panel={isPayment ? paymentPanel : undefined}
                >
                  {selected.length > 0 ? <ConsolidatePanel form={consolidation} accounts={accounts} /> : undefined}
                </BalanceSidebar>
              </div>
            </div>
          )}
          {showsDestination && <DestinationStep form={consolidation} accounts={accounts} onBack={toTokens} />}
          {isMobile && !isPayment && !showsDestination && selected.length > 0 && (
            <SelectionBar
              count={selected.length}
              sum={sumTokens(consolidation.planned, { usdOf, isPricePending })}
              onClear={clearSelection}
              action={
                <Button
                  className={ACTION_BUTTON_CLASS}
                  disabled={!canGoOn}
                  aria-describedby={canGoOn ? undefined : nextReasonId}
                  onClick={toDestination}
                >
                  Next
                </Button>
              }
            />
          )}
          <p id={nextReasonId} hidden>
            {consolidation.amountReason}
          </p>
        </div>
      ) : (
        <>
          {/* Keep the tabs reachable so an empty tab (e.g. Safes with no
              tokens) still offers a way back to the other one. */}
          {walletTabs}
          <EmptyState hasAddresses={connectedAddresses.length > 0} />
        </>
      )}
    </div>
  );
}
