import {
  ArrowDownWideNarrow,
  ArrowUpDown,
  ArrowUpNarrowWide,
  Coins,
  Link,
  type LucideIcon,
  Wallet,
} from "lucide-react";
import { cn } from "~/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { ORDER_LABELS, type TokenOrder } from "./columns";
import type { WalletTable } from "./features";
import { Chip, ChipGroup, FiltersPanel } from "./filters-panel";
import { SearchField } from "./search-field";
import { Toolbar, ToolbarButton } from "./toolbar";
import {
  clearFilters,
  selectedValues,
  setFilter,
  toggleFilterValue,
  type WalletTableFilterConfig,
  WalletTableFilters,
} from "./wallet-table-filters";

const ORDERS = Object.keys(ORDER_LABELS) as TokenOrder[];

/** Tokens, chains and wallets have the icons of their filters. */
const ORDER_ICONS: Record<TokenOrder, { Icon: LucideIcon; className: string }> = {
  "value-desc": { Icon: ArrowDownWideNarrow, className: "text-green-700 dark:text-green-400" },
  "value-asc": { Icon: ArrowUpNarrowWide, className: "text-orange-700 dark:text-orange-400" },
  symbol: { Icon: Coins, className: "text-amber-500 dark:text-amber-300" },
  chain: { Icon: Link, className: "text-blue-700 dark:text-blue-400" },
  wallet: { Icon: Wallet, className: "text-purple-500 dark:text-purple-300" },
};

function OrderLabel({ order }: { order: TokenOrder }) {
  const { Icon, className } = ORDER_ICONS[order];
  return (
    <span className="flex items-center gap-2">
      <Icon aria-hidden className={cn("size-4 shrink-0", className)} />
      {ORDER_LABELS[order]}
    </span>
  );
}

interface TokenToolbarProps {
  table: WalletTable;
  filterConfigs: readonly WalletTableFilterConfig[];
  order: TokenOrder;
  onOrderChange: (order: TokenOrder) => void;
  isMobile: boolean;
  /** The tokens are all in one Safe, so ordering by wallet makes no sense. */
  isSafe: boolean;
}

/** Search, filters and order. On mobile, filters and order share one panel. */
export function TokenToolbar({ isMobile, ...props }: TokenToolbarProps) {
  const query = String(props.table.state.columnFilters.find((filter) => filter.id === "search")?.value ?? "");
  return (
    <Toolbar>
      <SearchField
        label="Search tokens"
        placeholder={isMobile ? "Search tokens" : "Search token, chain or address"}
        value={query}
        onChange={(value) => setFilter(props.table, "search", value)}
      />
      {isMobile ? (
        <TokenFiltersPanel {...props} />
      ) : (
        <>
          <WalletTableFilters table={props.table} filterConfigs={props.filterConfigs} />
          <OrderDropdown order={props.order} onOrderChange={props.onOrderChange} isSafe={props.isSafe} />
        </>
      )}
    </Toolbar>
  );
}

const ordersFor = (isSafe: boolean) => ORDERS.filter((order) => !isSafe || order !== "wallet");

function OrderDropdown({
  order,
  onOrderChange,
  isSafe,
}: Pick<TokenToolbarProps, "order" | "onOrderChange" | "isSafe">) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ToolbarButton icon={ArrowUpDown} label="Order by" aria-label={`Order by: ${ORDER_LABELS[order]}`} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" updatePositionStrategy="always" className="w-48">
        <DropdownMenuRadioGroup value={order} onValueChange={(value) => onOrderChange(value as TokenOrder)}>
          {ordersFor(isSafe).map((value) => (
            <DropdownMenuRadioItem key={value} value={value}>
              <OrderLabel order={value} />
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TokenFiltersPanel({
  table,
  filterConfigs,
  order,
  onOrderChange,
  isSafe,
}: Omit<TokenToolbarProps, "isMobile">) {
  const activeCount = filterConfigs.reduce((sum, { columnId }) => sum + selectedValues(table, columnId).length, 0);
  const shownCount = table.getFilteredRowModel().rows.length;

  return (
    <FiltersPanel
      activeCount={activeCount}
      canClear={table.state.columnFilters.length > 0}
      onClear={() => clearFilters(table)}
      showLabel={`Show ${shownCount} ${shownCount === 1 ? "token" : "tokens"}`}
    >
      {filterConfigs.map(({ columnId, label, options, emptyMessage }) => (
        <ChipGroup key={columnId} label={label}>
          {options.length === 0 && <p className="text-sm text-muted-foreground">{emptyMessage}</p>}
          {options.map((option) => (
            <Chip
              key={option.value}
              pressed={selectedValues(table, columnId).includes(option.value)}
              onClick={() => toggleFilterValue(table, columnId, option.value)}
            >
              {option.label}
            </Chip>
          ))}
        </ChipGroup>
      ))}
      <ChipGroup label="Order by">
        {ordersFor(isSafe).map((value) => (
          <Chip key={value} pressed={value === order} onClick={() => onOrderChange(value)}>
            <OrderLabel order={value} />
          </Chip>
        ))}
      </ChipGroup>
    </FiltersPanel>
  );
}
