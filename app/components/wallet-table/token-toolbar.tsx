import { ArrowUpDown, ChevronDown, Filter, Search, X } from "lucide-react";
import { type ReactNode, useId } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "../ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { ORDER_LABELS, type TokenOrder } from "./columns";
import type { WalletTable } from "./features";
import { FilterCount } from "./filter-dropdown";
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
}

/** Search, filters and order. On mobile, filters and order share one panel. */
export function TokenToolbar({ isMobile, ...props }: TokenToolbarProps) {
  return (
    <div className="flex items-center gap-2 md:flex-wrap">
      <SearchField table={props.table} placeholder={isMobile ? "Search tokens" : "Search token, chain or address"} />
      {isMobile ? (
        <FiltersPanel {...props} />
      ) : (
        <>
          <WalletTableFilters table={props.table} filterConfigs={props.filterConfigs} />
          <OrderDropdown order={props.order} onOrderChange={props.onOrderChange} />
        </>
      )}
    </div>
  );
}

function SearchField({ table, placeholder }: { table: WalletTable; placeholder: string }) {
  const query = String(table.state.columnFilters.find((filter) => filter.id === "search")?.value ?? "");

  return (
    // Next to the sidebar there is room for one row only from `xl`; below that the search gets its own.
    <div className="relative min-w-0 flex-1 md:basis-full xl:max-w-[400px] xl:basis-[280px]">
      <Search
        aria-hidden
        className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="text"
        aria-label="Search tokens"
        placeholder={placeholder}
        value={query}
        onChange={(event) => setFilter(table, "search", event.target.value)}
        // 16 px on mobile, or iOS zooms in on focus.
        className="h-11 rounded-full border-neutral-400 bg-background px-10 text-base md:h-10 md:text-sm dark:border-input"
      />
      {query && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Clear search"
          onClick={() => setFilter(table, "search", "")}
          className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground"
        >
          <X />
        </Button>
      )}
    </div>
  );
}

function OrderDropdown({ order, onOrderChange }: Pick<TokenToolbarProps, "order" | "onOrderChange">) {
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
          {ORDERS.map(([value, label]) => (
            <DropdownMenuRadioItem key={value} value={value}>
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function FiltersPanel({ table, filterConfigs, order, onOrderChange }: Omit<TokenToolbarProps, "isMobile">) {
  const activeCount = filterConfigs.reduce((sum, { columnId }) => sum + selectedValues(table, columnId).length, 0);
  const shownCount = table.getFilteredRowModel().rows.length;

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" size="lg" className="h-11">
          <Filter />
          Filters
          <FilterCount count={activeCount} />
        </Button>
      </DialogTrigger>
      <DialogContent
        aria-describedby={undefined}
        // A bottom sheet, above the support button (z-100) that would cover "Show N tokens".
        className="top-auto bottom-0 left-0 z-[110] flex max-h-[92dvh] max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-t-2xl rounded-b-none border-0 border-t p-0 shadow-none sm:max-h-[92dvh] sm:max-w-none dark:shadow-none"
      >
        <DialogTitle className="px-5 pt-5 pb-3 text-xl">Filters</DialogTitle>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 pt-1 pb-4">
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
            {ORDERS.map(([value, label]) => (
              <Chip key={value} pressed={value === order} onClick={() => onOrderChange(value)}>
                {label}
              </Chip>
            ))}
          </ChipGroup>
        </div>
        <div className="flex gap-3 border-t border-border px-5 pt-3 pb-5">
          <Button
            variant="outline"
            className="h-11 flex-1"
            disabled={table.state.columnFilters.length === 0}
            onClick={() => clearFilters(table)}
          >
            Clear all
          </Button>
          <DialogClose asChild>
            <Button className="h-11 flex-2">
              Show {shownCount} {shownCount === 1 ? "token" : "tokens"}
            </Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ChipGroup({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a <fieldset> can't lay out its legend and chips like this
    <div role="group" aria-labelledby={id}>
      <h3 id={id} className="mb-2.5 text-sm font-semibold">
        {label}
      </h3>
      <div className="flex flex-wrap gap-2">{children}</div>
    </div>
  );
}

function Chip({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "inline-flex min-h-11 items-center rounded-full border px-3.5 text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
        pressed ? "border-foreground bg-foreground text-background" : "border-input",
      )}
    >
      {children}
    </button>
  );
}
