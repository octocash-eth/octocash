import { functionalUpdate, type OnChangeFn, type RowSelectionState } from "@tanstack/react-table";
import * as React from "react";
import type { Address } from "viem";
import { AmountField } from "~/components/dashboard/amount-field";
import { BalanceSidebar } from "~/components/dashboard/balance-sidebar";
import { ACTION_BUTTON_CLASS, ConsolidatePanel, DestinationStep } from "~/components/dashboard/consolidate-panel";
import { MobileTotal } from "~/components/dashboard/mobile-total";
import { ModeSwitch } from "~/components/dashboard/mode-switch";
import { PaymentPanel } from "~/components/dashboard/payment-panel";
import { SelectedTokens } from "~/components/dashboard/selected-tokens";
import { SelectionBar } from "~/components/dashboard/selection-bar";
import { selectionText } from "~/components/dashboard/selection-card";
import { sumTokens } from "~/components/dashboard/token-sum";
import { Button } from "~/components/ui/button";
import { DataTable } from "~/components/wallet-table/data-table";
import { useDashboardForm, useOnRunEnd } from "~/context/run-provider";
import { useCalmTokens } from "~/hooks/use-calm-tokens";
import { useConsolidationForm, withSelection } from "~/hooks/use-consolidation-form";
import type { SafeCheck } from "~/hooks/use-enabled-safe-accounts";
import { useIsMobile } from "~/hooks/use-is-mobile";
import { usePaymentForm, usePaymentMode } from "~/hooks/use-payment-form";
import { useWalletTokens } from "~/hooks/use-wallet-tokens";
import type { AccountsMap } from "~/lib/accounts";
import type { RunScope } from "~/lib/run-scope";
import { getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";

interface TokenWorkspaceProps {
  /**
   * Whose money this is about. Give the workspace this scope as its `key` too (see `scopeKey`): what it remembers by
   * itself, like the search, is then new for every Safe.
   */
  scope: RunScope;
  /** The wallets whose tokens are shown: the connected ones, or only the Safe. */
  addresses: readonly Address[];
  /** Every connected account and Safe, also those that can only receive. One that isn't in it is an EOA. */
  accounts?: AccountsMap;
  /**
   * The same, to show tokens with: also the networks of a Safe that fail now but answered before. Nothing is planned
   * with those.
   */
  shownAccounts?: AccountsMap;
  /** How far each enabled Safe got: one chosen as the destination is waited for while it loads. */
  safeChecks?: ReadonlyMap<string, SafeCheck>;
}

function EmptyState({ isSafe, hasAddresses }: { isSafe: boolean; hasAddresses: boolean }) {
  const [title, text] = isSafe
    ? ["No tokens in this Safe", "Tokens that you send to this Safe will show up here."]
    : [
        "No tokens found",
        hasAddresses
          ? "Connect a wallet with tokens or try a different address"
          : "Connect a wallet to see your tokens",
      ];
  return (
    <div className="flex flex-col items-center justify-center h-64 text-center">
      <p className="mb-2 text-muted-foreground">{title}</p>
      <p className="text-sm text-muted-foreground">{text}</p>
    </div>
  );
}

function toRowSelection(ids: readonly string[]): RowSelectionState {
  return Object.fromEntries(ids.map((id) => [id, true as const]));
}

/** The part of `selection` that belongs to `tokens`, in the order in which they were selected. */
function selectionWithin(tokens: readonly TokenAmount[], selection: RowSelectionState): RowSelectionState {
  const ids = new Set(tokens.map(getTokenId));
  return toRowSelection(Object.keys(selection).filter((id) => selection[id] && ids.has(id)));
}

/**
 * The tokens of the connected wallets, or those of one Safe, and what can be done with them: consolidate, or send an
 * exact amount. It is the whole dashboard, and the Tokens tab of a Safe.
 */
export function TokenWorkspace({
  scope,
  addresses,
  accounts,
  shownAccounts = accounts,
  safeChecks,
}: TokenWorkspaceProps) {
  const isMobile = useIsMobile();
  const safe = scope.kind === "safe" ? scope.safe : undefined;
  // The selection is part of the form that this browser tab has for the scope, with the amounts and the destination. It is still there when
  // the person comes back from reviewing a plan.
  const [form, updateForm] = useDashboardForm(scope);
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
  // Consolidate or send an exact amount, with the same selected tokens; both forms are kept when switching.
  const [mode, setMode] = usePaymentMode(scope);
  const isPayment = mode === "payment";
  // On mobile, the list is out of the way of the payment form until other tokens are to be selected.
  const [isPaymentListOpen, setIsPaymentListOpen] = React.useState(false);
  // On mobile, the destination comes after the tokens, on the same page.
  const [step, setStep] = React.useState<"tokens" | "destination">("tokens");
  const tokensScroll = React.useRef(0);
  const nextReasonId = React.useId();
  const listRef = React.useRef<HTMLElement>(null);

  const { tokens, usdOf, isPricePending, isLoading, isTotalReady, isStillReading, isRefreshing, error, refresh } =
    useWalletTokens({
      addresses,
      accounts: shownAccounts,
    });

  const listedTokens = useCalmTokens({
    tokens,
    usdOf,
    isReading: !isTotalReady || isStillReading,
    owner: addresses.join(),
  });

  // A rescan can remove a selected token. Its key then no longer counts, and the next change drops it, so it can't
  // come back selected on top of a full selection.
  const rowSelection = selectionWithin(tokens, storedSelection);
  const selected = tokens.filter((token) => rowSelection[getTokenId(token)]);
  // A tick shows on its card first. The sidebar takes longer and follows right after: until then it stays as it was.
  const [ticks, countTick] = React.useReducer((n: number) => n + 1, 0);
  const isSidebarBehind = React.useDeferredValue(ticks) !== ticks;
  const lastSidebar = React.useRef<React.ReactNode>(null);
  const changeSelection: OnChangeFn<RowSelectionState> = (updater) => {
    countTick();
    setStoredSelection((stored) => functionalUpdate(updater, selectionWithin(tokens, stored)));
  };
  const consolidation = useConsolidationForm({ scope, tokens, rowSelection, accounts, safeChecks, usdOf });
  const payment = usePaymentForm({
    scope,
    tokens,
    connected: addresses,
    accounts,
    safeChecks,
    usdOf,
    isActive: isPayment,
  });
  const renderField = (token: TokenAmount) => {
    const id = getTokenId(token);
    if (!rowSelection[id]) return null;
    return (
      <AmountField
        token={token}
        value={consolidation.amounts[id]}
        error={consolidation.amountError(id)}
        usdPrice={usdOf({ ...token, amount: 10n ** BigInt(token.decimals) })}
        onChange={(value) => consolidation.setAmount(id, value)}
      />
    );
  };
  const isInvalid = (token: TokenAmount) =>
    !!rowSelection[getTokenId(token)] && !!consolidation.amountError(getTokenId(token));
  // To pay with something, it has to be selected first. Then the list stays, for more than one tick.
  const needsPaymentList = isPayment && (selected.length === 0 || payment.isShort || consolidation.hasAmountError);
  React.useEffect(() => {
    if (needsPaymentList) setIsPaymentListOpen(true);
  }, [needsPaymentList]);
  const isPaymentListHidden = isMobile && isPayment && !isPaymentListOpen && !needsPaymentList;
  const showsDestination = isMobile && !isPayment && step === "destination" && selected.length > 0;
  const isListHidden = showsDestination || isPaymentListHidden;
  const modeSwitch = (
    <ModeSwitch
      mode={mode}
      onChange={(next) => {
        setStep("tokens");
        setIsPaymentListOpen(false);
        setMode(next);
      }}
    />
  );
  const paymentPanel = (
    <PaymentPanel
      form={payment}
      safe={safe}
      accounts={accounts}
      tokens={tokens}
      isMobile={isMobile}
      selectedCount={selected.length}
      onChangeTokens={
        isPaymentListHidden
          ? () => {
              setIsPaymentListOpen(true);
              requestAnimationFrame(() => listRef.current?.focus());
            }
          : undefined
      }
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

  const balanceProps = {
    tokens,
    usdOf,
    isPricePending,
    isLoading: !isTotalReady,
    isRefreshing: isRefreshing || isLoading,
    onRefresh: handleRefresh,
    isSafe: safe !== undefined,
    isOneWallet: addresses.length === 1,
  };
  const canGoOn = consolidation.amountReason === null;
  const nothingSelected = (
    <Button className={ACTION_BUTTON_CLASS} disabled>
      Consolidate tokens
    </Button>
  );

  const sidebar =
    isMobile || isSidebarBehind ? (
      lastSidebar.current
    ) : (
      <BalanceSidebar
        {...balanceProps}
        selected={selected}
        onClear={clearSelection}
        action={selected.length === 0 && nothingSelected}
        modeSwitch={modeSwitch}
        panel={isPayment ? paymentPanel : undefined}
      >
        {selected.length > 0 ? (
          <>
            <SelectedTokens tokens={consolidation.planned} usdOf={usdOf} isPricePending={isPricePending} />
            <ConsolidatePanel form={consolidation} safe={safe} accounts={accounts} />
          </>
        ) : undefined}
      </BalanceSidebar>
    );
  React.useLayoutEffect(() => {
    lastSidebar.current = sidebar;
  });

  return (
    <div className="space-y-4">
      {/* The only place that announces the selection, whatever the layout. It is always there, because screen readers
          ignore the first text of a new live region. */}
      <p aria-live="polite" className="sr-only">
        {selectionText(selected.length)}
      </p>
      {zerionApiKeyMissing && (
        <div className="p-4 text-muted-foreground rounded-md bg-muted border border-border max-md:mt-3">
          VITE_ZERION_API_KEY is not set — tokens outside Delora&apos;s catalog won&apos;t be discovered.
        </div>
      )}
      {error && <div className="p-4 text-red-700 rounded-md bg-red-50 max-md:mt-3">{error}</div>}
      {tokens.length > 0 || isLoading ? (
        // Below the sidebar, room for the support button.
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 max-md:gap-2 md:pb-14 lg:grid-cols-[minmax(0,1fr)_368px]">
          {isMobile && (
            // The same in both modes, so that the switch can move from one to the other.
            <div hidden={showsDestination} className="min-w-0 space-y-2 pb-2">
              <MobileTotal {...balanceProps} />
              {modeSwitch}
            </div>
          )}
          {isMobile && isPayment && <div className="min-w-0">{paymentPanel}</div>}
          {/* Hidden, not gone, during the destination step: search, filters and the list are as they were. */}
          <div hidden={isListHidden} className="min-w-0">
            <DataTable
              ref={listRef}
              data={listedTokens}
              usdOf={usdOf}
              isPricePending={isPricePending}
              rowSelection={rowSelection}
              onRowSelectionChange={changeSelection}
              isSafe={safe !== undefined}
              renderField={renderField}
              isInvalid={isInvalid}
            />
          </div>
          {!isMobile && (
            // Beside the list it stays in place below the site header. On a low screen it scrolls by itself, with the
            // scrollbar in the page margin, so that the cards keep their width. It ends 56 px above the bottom of the
            // screen: that room is for the support button, and nothing scrolls under it below the sticky Review bar.
            <div className="max-lg:order-first lg:sticky lg:top-[calc(89px+var(--run-bar,0px))] lg:-mr-4 lg:max-h-[calc(100dvh-161px-var(--run-bar,0px))] lg:overflow-y-auto lg:[scrollbar-width:thin]">
              {/* While it is behind it can't be used: Review would plan the selection from before the tick. */}
              <div inert={isSidebarBehind} className="lg:w-[368px]">
                {sidebar}
              </div>
            </div>
          )}
          {showsDestination && (
            <DestinationStep form={consolidation} safe={safe} accounts={accounts} onBack={toTokens} />
          )}
          {isMobile && !isPayment && !showsDestination && selected.length > 0 && (
            <SelectionBar
              tokens={selected}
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
        <EmptyState isSafe={safe !== undefined} hasAddresses={addresses.length > 0} />
      )}
    </div>
  );
}
