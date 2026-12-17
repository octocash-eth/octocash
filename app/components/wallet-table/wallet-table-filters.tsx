import type { LucideIcon } from "lucide-react";
import type { WalletTable } from "./features";
import { FilterDropdown, type FilterOption } from "./filter-dropdown";

export interface WalletTableFilterConfig {
  /** Column whose `isAnyOf` filter this filter drives. */
  columnId: string;
  label: string;
  icon: LucideIcon;
  emptyMessage: string;
  options: readonly FilterOption[];
}

/**
 * The table is the single source of truth for what's filtered. Every change
 * also sends the user back to page 1, since the table keeps
 * `autoResetPageIndex` off.
 */
export function setFilter(table: WalletTable, columnId: string, value: unknown) {
  // An empty value is dropped by the filter's `autoRemove`.
  table.getColumn(columnId)?.setFilterValue(value);
  table.setPageIndex(0);
}

/** Clears the search and every filter. */
export function clearFilters(table: WalletTable) {
  table.resetColumnFilters(true);
  table.setPageIndex(0);
}

/** The values currently selected in a column's `isAnyOf` filter. */
export function selectedValues(table: WalletTable, columnId: string): readonly string[] {
  const value = table.state.columnFilters.find((filter) => filter.id === columnId)?.value;
  return Array.isArray(value) ? value : [];
}

export function toggleFilterValue(table: WalletTable, columnId: string, value: string) {
  const current = selectedValues(table, columnId);
  setFilter(table, columnId, current.includes(value) ? current.filter((item) => item !== value) : [...current, value]);
}

interface WalletTableFiltersProps {
  table: WalletTable;
  filterConfigs: readonly WalletTableFilterConfig[];
}

/** One multi-select dropdown per filterable column. */
export function WalletTableFilters({ table, filterConfigs }: WalletTableFiltersProps) {
  return filterConfigs.map(({ columnId, ...config }) => (
    <FilterDropdown
      key={columnId}
      {...config}
      selectedValues={selectedValues(table, columnId)}
      onToggle={(value) => toggleFilterValue(table, columnId, value)}
      onClear={() => setFilter(table, columnId, [])}
    />
  ));
}
