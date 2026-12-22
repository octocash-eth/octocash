import { ArrowUpDown, ChevronDown } from "lucide-react";
import { Button } from "../ui/button";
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
import {
  clearFilters,
  selectedValues,
  setFilter,
  toggleFilterValue,
  type WalletTableFilterConfig,
  WalletTableFilters,
} from "./wallet-table-filters";

const ORDERS = Object.entries(ORDER_LABELS) as [TokenOrder, string][];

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
    <div className="flex items-center gap-2 md:flex-wrap">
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
    </div>
  );
}

const ordersFor = (isSafe: boolean) => ORDERS.filter(([order]) => !isSafe || order !== "wallet");

function OrderDropdown({
  order,
  onOrderChange,
  isSafe,
}: Pick<TokenToolbarProps, "order" | "onOrderChange" | "isSafe">) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="lg" aria-label={`Order by: ${ORDER_LABELS[order]}`}>
          <ArrowUpDown />
          Order by
          <ChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuRadioGroup value={order} onValueChange={(value) => onOrderChange(value as TokenOrder)}>
          {ordersFor(isSafe).map(([value, label]) => (
            <DropdownMenuRadioItem key={value} value={value}>
              {label}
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
        {ordersFor(isSafe).map(([value, label]) => (
          <Chip key={value} pressed={value === order} onClick={() => onOrderChange(value)}>
            {label}
          </Chip>
        ))}
      </ChipGroup>
    </FiltersPanel>
  );
}
