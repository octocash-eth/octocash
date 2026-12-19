import type { OnChangeFn, RowSelectionState } from "@tanstack/react-table";
import { useTable } from "@tanstack/react-table";
import { Coins, Link, Wallet } from "lucide-react";
import * as React from "react";
import { AddressDisplayAvatar, AddressDisplayRoot, AddressDisplayText } from "~/components/address";
import { TokenDisplayIcon, TokenDisplayRoot, TokenDisplaySymbol } from "~/components/token";
import { useIsMobile } from "~/hooks/use-is-mobile";
import { MAX_SOURCE_TOKENS } from "~/lib/planning";
import { getChainName, getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { ChainIcon } from "../chain/chain-icon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { buildColumns, sortingFor, type TokenOrder, type UsdOf } from "./columns";
import { DataGrid } from "./data-grid";
import { DataGridPaginationNav, DataGridPaginationSize } from "./data-grid-pagination";
import { walletTableFeatures } from "./features";
import { TokenList, TokenListSkeleton } from "./token-list";
import { TokenToolbar } from "./token-toolbar";
import { clearFilters, type WalletTableFilterConfig } from "./wallet-table-filters";

/** How the line above the list describes the order. */
const ORDER_PHRASES: Record<TokenOrder, string> = {
  "value-desc": "highest value first",
  "value-asc": "lowest value first",
  symbol: "ordered by token",
  chain: "ordered by chain",
  wallet: "ordered by wallet",
};

interface DataTableProps {
  /** The list, for moving focus to it. */
  ref: React.RefObject<HTMLElement | null>;
  /** Search and filters are cleared when this changes. */
  filterScope: string;
  data: TokenAmount[];
  usdOf: UsdOf;
  isPricePending: (token: TokenAmount) => boolean;
  rowSelection: RowSelectionState;
  onRowSelectionChange: OnChangeFn<RowSelectionState>;
  /** Rendered above the search and filters. */
  toolbarStart?: React.ReactNode;
  /** Extra content of a card, such as the amount field of a selected token. */
  renderField?: (token: TokenAmount) => React.ReactNode;
  /** Whether that content needs fixing. */
  isInvalid?: (token: TokenAmount) => boolean;
  /** Offers "Select page"; true when not given. */
  canSelectPage?: boolean;
}

function RenderedAddressCell({ address }: { address: string }) {
  return (
    <AddressDisplayRoot address={address}>
      <AddressDisplayAvatar className="size-4" />
      <AddressDisplayText />
    </AddressDisplayRoot>
  );
}

function RenderedTokenCell({ token }: { token: TokenAmount }) {
  return (
    <TokenDisplayRoot tokenAddress={token.token} chainId={token.chainId} symbol={token.symbol} className="gap-2">
      <TokenDisplayIcon className="size-4" />
      <TokenDisplaySymbol />
    </TokenDisplayRoot>
  );
}

function RenderedChainCell({ chain }: { chain: string }) {
  return (
    <div className="flex items-center gap-2">
      <ChainIcon chain={chain} className="size-4" />
      {chain}
    </div>
  );
}

export function DataTable({
  ref,
  filterScope,
  data,
  usdOf,
  isPricePending,
  rowSelection,
  onRowSelectionChange,
  toolbarStart,
  renderField,
  isInvalid,
  canSelectPage = true,
}: DataTableProps) {
  const isMobile = useIsMobile();
  const [order, setOrder] = React.useState<TokenOrder>("value-desc");
  const sorting = React.useMemo(() => sortingFor(order), [order]);
  const columns = React.useMemo(() => buildColumns(usdOf), [usdOf]);

  // One dropdown per filterable column, offering each distinct value in `data`.
  // Option values must match what the column's `isAnyOf` filter compares:
  // the stringified column value.
  const filterConfigs = React.useMemo<readonly WalletTableFilterConfig[]>(() => {
    const wallets = [...new Set(data.map((token) => token.walletAddress))];
    // Unique tokens (by symbol); the first token of each symbol renders its option.
    const seenSymbols = new Set<string>();
    const tokens = data.filter((token) => {
      if (seenSymbols.has(token.symbol)) return false;
      seenSymbols.add(token.symbol);
      return true;
    });
    const chainIds = [...new Set(data.map((token) => token.chainId))];

    return [
      {
        columnId: "walletAddress",
        label: "Wallets",
        icon: Wallet,
        emptyMessage: "No wallets available",
        options: wallets.map((address) => ({ value: address, label: <RenderedAddressCell address={address} /> })),
      },
      {
        columnId: "symbol",
        label: "Tokens",
        icon: Coins,
        emptyMessage: "No tokens available",
        options: tokens.map((token) => ({ value: token.symbol, label: <RenderedTokenCell token={token} /> })),
      },
      {
        columnId: "chainId",
        label: "Chains",
        icon: Link,
        emptyMessage: "No chains available",
        options: chainIds.map((chainId) => ({
          value: String(chainId),
          label: <RenderedChainCell chain={getChainName(chainId)} />,
        })),
      },
    ];
  }, [data]);

  const table = useTable({
    features: walletTableFeatures,
    data,
    columns,
    onRowSelectionChange,
    enableRowSelection: true,
    // Keep the user on the current page. The `tokens` pipeline re-derives a
    // fresh `data` array on every render (it flows through `useQueries`
    // results), so the default `autoResetPageIndex` would snap back to page 1
    // on any selection change or streamed price update.
    // That fresh array is also what re-sorts the list on new prices: `priceFor`,
    // and so `usdOf` and `columns`, keep their identity, and the table caches
    // each row's value until `data` changes. If `data` ever becomes stable,
    // prices must change it. Guarded by "a price update keeps the user on page 2"
    // in token-list.test.tsx.
    autoResetPageIndex: false,
    getRowId: (row) => getTokenId(row),
    state: {
      sorting,
      rowSelection,
    },
  });

  // Search, filter and order changes send the user back to page 1 themselves.
  // This is the backstop for everything else (a refresh returning fewer
  // tokens, a page size change): with `autoResetPageIndex` off the user could
  // be stranded on a now-empty page past the end, so fall back to page 1 there
  // too.
  const pageIndex = table.state.pagination.pageIndex;
  const pageCount = table.getPageCount();
  React.useEffect(() => {
    if (pageIndex > 0 && pageIndex > pageCount - 1) {
      table.setPageIndex(0);
    }
  }, [pageIndex, pageCount, table]);

  // Not a `key` on this component: the tabs that change the scope are inside it and would lose focus.
  // `table` is a new object on every render, so it can't be a dependency.
  React.useEffect(() => {
    clearFilters(table);
  }, [filterScope]);

  const clearFiltersAndFocus = () => {
    clearFilters(table);
    // The button disappears with the filters.
    ref.current?.focus({ preventScroll: true });
  };

  const changeOrder = (next: TokenOrder) => {
    setOrder(next);
    table.setPageIndex(0);
  };

  const hasActiveFilter = table.state.columnFilters.length > 0;
  const selectedCount = Object.keys(rowSelection).length;
  const canSelectMore = selectedCount < MAX_SOURCE_TOKENS;
  const shownCount = table.getFilteredRowModel().rows.length;
  const tokensText = data.length === 1 ? "token" : "tokens";

  const pageRows = table.getRowModel().rows;
  const selectedOnPage = pageRows.filter((row) => row.getIsSelected()).length;
  const isPageSelected = pageRows.length > 0 && selectedOnPage === pageRows.length;

  // Selects as much of the page as the limit allows, or deselects it when nothing more can be added. Tokens on other
  // pages keep their state.
  const togglePage = () =>
    onRowSelectionChange((current) => {
      const next = { ...current };
      const room = MAX_SOURCE_TOKENS - Object.keys(next).length;
      const toAdd = pageRows.filter((row) => !next[row.id]).slice(0, room);
      if (toAdd.length > 0) {
        for (const row of toAdd) next[row.id] = true;
      } else {
        for (const row of pageRows) delete next[row.id];
      }
      return next;
    });

  return (
    <div className="space-y-3">
      {/* On mobile, keep the toolbar pinned below the sticky site header. */}
      <div className="space-y-3 max-md:sticky max-md:top-[57px] max-md:z-30 max-md:-mx-4 max-md:bg-background/95 max-md:px-4 max-md:pt-3 max-md:pb-2 max-md:backdrop-blur">
        {toolbarStart}
        <TokenToolbar
          table={table}
          filterConfigs={filterConfigs}
          order={order}
          onOrderChange={changeOrder}
          isMobile={isMobile}
        />
      </div>

      {/* `WalletTable` shows its own empty state, so no data here means still loading. */}
      {data.length === 0 ? (
        <TokenListSkeleton />
      ) : (
        <DataGrid table={table}>
          <section ref={ref} aria-label="Tokens" tabIndex={-1} className="space-y-3 outline-none">
            <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
              <p aria-live="polite">
                {hasActiveFilter
                  ? `${shownCount} of ${data.length} ${tokensText}`
                  : `${data.length} ${tokensText}, ${ORDER_PHRASES[order]}`}
              </p>
              {hasActiveFilter && shownCount > 0 && <ClearFiltersLink onClick={clearFiltersAndFocus} />}
              {!isMobile && canSelectPage && shownCount > 0 && (
                // biome-ignore lint/a11y/noLabelWithoutControl: the Radix checkbox renders a labelable <button>
                <label className="ml-auto flex items-center gap-2">
                  <Checkbox
                    checked={isPageSelected || (selectedOnPage > 0 && "indeterminate")}
                    disabled={!canSelectMore && selectedOnPage === 0}
                    onCheckedChange={togglePage}
                    className="border-neutral-400 dark:border-input"
                  />
                  Select page
                </label>
              )}
            </div>

            {shownCount > 0 ? (
              <TokenList
                table={table}
                usdOf={usdOf}
                isPricePending={isPricePending}
                canSelectMore={canSelectMore}
                endless={isMobile}
                renderField={renderField}
                isInvalid={isInvalid}
              />
            ) : (
              <div className="flex flex-col items-center gap-4 px-5 py-14 text-center">
                <p className="text-lg font-semibold">No tokens match</p>
                <Button size="lg" onClick={clearFiltersAndFocus}>
                  Clear filters
                </Button>
              </div>
            )}

            {/* Mobile has an endless list instead of pages. */}
            {!isMobile && shownCount > 0 && (
              <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-4 py-1 lg:max-xl:flex lg:max-xl:justify-between">
                <DataGridPaginationNav className="col-start-2" />
                <DataGridPaginationSize
                  label="Tokens per page"
                  sizes={[10, 25, 50, 100]}
                  className="justify-self-end"
                />
              </div>
            )}
          </section>
        </DataGrid>
      )}

      {/* On mobile, room for the selection bar and the support button. */}
      <div aria-hidden className="h-36 md:hidden" />
    </div>
  );
}

function ClearFiltersLink({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="link" className="h-7 px-1 text-pink-700 dark:text-pink-400" onClick={onClick}>
      Clear filters
    </Button>
  );
}
