import type { OnChangeFn, RowSelectionState } from "@tanstack/react-table";
import { functionalUpdate, useTable } from "@tanstack/react-table";
import { Coins, Link, Wallet } from "lucide-react";
import * as React from "react";
import { AddressDisplayAvatar, AddressDisplayRoot, AddressDisplayText } from "~/components/address";
import { TokenDisplayIcon, TokenDisplayRoot, TokenDisplaySymbol } from "~/components/token";
import { useIsMobile } from "~/hooks/use-is-mobile";
import { MAX_SOURCE_TOKENS } from "~/lib/planning";
import { getChainName, getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { cn } from "~/lib/utils";
import { ChainIcon } from "../chain/chain-icon";
import { Button } from "../ui/button";
import { buildColumns, sortingFor, type TokenOrder, type UsdOf } from "./columns";
import { walletTableFeatures } from "./features";
import { TokenList, TokenListSkeleton } from "./token-list";
import { TokenToolbar } from "./token-toolbar";
import { clearFilters, type WalletTableFilterConfig } from "./wallet-table-filters";

/** How the order is announced to screen readers. */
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
  data: TokenAmount[];
  usdOf: UsdOf;
  isPricePending: (token: TokenAmount) => boolean;
  /** In the order in which the tokens were selected. */
  rowSelection: RowSelectionState;
  onRowSelectionChange: OnChangeFn<RowSelectionState>;
  /** They are all in one Safe: nothing to filter or order by wallet, and the cards don't name it. */
  isSafe?: boolean;
  /** Extra content of a card, such as the amount field of a selected token. */
  renderField?: (token: TokenAmount) => React.ReactNode;
  /** Whether that content needs fixing. */
  isInvalid?: (token: TokenAmount) => boolean;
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
  data,
  usdOf,
  isPricePending,
  rowSelection,
  onRowSelectionChange,
  isSafe = false,
  renderField,
  isInvalid,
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

    const configs: WalletTableFilterConfig[] = [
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
    return isSafe ? configs.filter(({ columnId }) => columnId !== "walletAddress") : configs;
  }, [data, isSafe]);

  // A card that is unticked can go to a place that is not shown yet. Focus that was in it stays with the list.
  const hadFocus = React.useRef(false);
  const [picked, setPicked] = React.useState<ReadonlySet<string>>(new Set());
  const changeSelection: OnChangeFn<RowSelectionState> = (updater) => {
    hadFocus.current = ref.current?.contains(document.activeElement) ?? false;
    const next = functionalUpdate(updater, rowSelection);
    setPicked(new Set(Object.keys(next).filter((id) => next[id] && !rowSelection[id])));
    onRowSelectionChange(updater);
  };
  React.useEffect(() => {
    if (hadFocus.current && document.activeElement === document.body) ref.current?.focus({ preventScroll: true });
    hadFocus.current = false;
  }, [rowSelection, ref]);

  const table = useTable({
    features: walletTableFeatures,
    data,
    columns,
    onRowSelectionChange: changeSelection,
    enableRowSelection: true,
    // The `tokens` pipeline re-derives a fresh `data` array on every render (it
    // flows through `useQueries` results). That is also what re-sorts the list on
    // new prices: `priceFor`, and so `usdOf` and `columns`, keep their identity,
    // and the table caches each row's value until `data` changes. If `data` ever
    // becomes stable, prices must change it. Guarded by "a price update doesn't
    // collapse the list" in token-list.test.tsx.
    getRowId: (row) => getTokenId(row),
    state: {
      sorting,
      rowSelection,
    },
  });

  // The cards keep this one function, so that a tick only renders the card it is on.
  const latestTable = React.useRef(table);
  React.useLayoutEffect(() => {
    latestTable.current = table;
  });
  const toggle = React.useCallback(
    (id: string) => latestTable.current.getCoreRowModel().rowsById[id]?.toggleSelected(),
    [],
  );

  // The ticked tokens are above the others in the order in which they were ticked, whatever is searched for.
  const { rowsById } = table.getCoreRowModel();
  const ticked = Object.keys(rowSelection).flatMap((id) => rowsById[id] ?? []);
  const others = table.getSortedRowModel().rows.filter((row) => !row.getIsSelected());

  const clearFiltersAndFocus = () => {
    clearFilters(table);
    // The button disappears with the filters.
    ref.current?.focus({ preventScroll: true });
  };

  const hasActiveFilter = table.state.columnFilters.length > 0;
  const selectedCount = Object.keys(rowSelection).length;
  const canSelectMore = selectedCount < MAX_SOURCE_TOKENS;
  const shownCount = table.getFilteredRowModel().rows.length;
  const tokensText = data.length === 1 ? "token" : "tokens";

  const canClear = hasActiveFilter && shownCount > 0;
  return (
    <div className="space-y-3">
      {/* On mobile, keep the toolbar pinned below the sticky site header. */}
      <div
        data-slot="token-toolbar"
        className="space-y-3 max-md:sticky max-md:top-[calc(57px+var(--run-bar,0px))] max-md:z-30 max-md:-mx-4 max-md:bg-bar/92 max-md:px-4 max-md:pt-3 max-md:pb-2 max-md:backdrop-blur"
      >
        <TokenToolbar
          table={table}
          filterConfigs={filterConfigs}
          order={order}
          onOrderChange={setOrder}
          isMobile={isMobile}
          isSafe={isSafe}
        />
      </div>

      {/* `TokenWorkspace` shows its own empty state, so no data here means still loading. */}
      {data.length === 0 ? (
        <TokenListSkeleton />
      ) : (
        <section ref={ref} aria-label="Tokens" tabIndex={-1} className="outline-none">
          {/* Without a filter there is nothing to see here: the number of tokens is below the total. */}
          <div
            className={cn(
              "text-sm text-muted-foreground",
              hasActiveFilter ? "mb-3 flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1" : "sr-only",
            )}
          >
            <p aria-live="polite">
              {hasActiveFilter
                ? `${shownCount} of ${data.length} ${tokensText}`
                : `${data.length} ${tokensText}, ${ORDER_PHRASES[order]}`}
            </p>
            {canClear && <ClearFiltersLink onClick={clearFiltersAndFocus} />}
          </div>

          {(shownCount > 0 || ticked.length > 0) && (
            <TokenList
              ticked={ticked}
              picked={picked}
              others={others}
              listKey={JSON.stringify([table.state.columnFilters, order])}
              onToggle={toggle}
              usdOf={usdOf}
              isPricePending={isPricePending}
              canSelectMore={canSelectMore}
              isSafe={isSafe}
              renderField={renderField}
              isInvalid={isInvalid}
            />
          )}
          {shownCount === 0 && (
            <div className="flex flex-col items-center gap-4 px-5 py-14 text-center">
              <p className="text-lg font-semibold">No tokens match</p>
              <Button size="lg" onClick={clearFiltersAndFocus}>
                Clear filters
              </Button>
            </div>
          )}
        </section>
      )}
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
