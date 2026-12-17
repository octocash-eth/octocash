import {
  columnFilteringFeature,
  constructFilterFn,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  type ReactTable,
  type Row,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  sortFn_basic,
  sortFn_text,
  tableFeatures,
} from "@tanstack/react-table";
import { matchesTokenQuery } from "~/lib/token-search";
import type { TokenAmount } from "~/lib/types";

/**
 * Keeps rows whose column value (stringified, so numeric chain ids work too)
 * is one of the selected filter values. Filters with no selected values are
 * removed rather than hiding every row.
 */
const filterFn_isAnyOf = constructFilterFn({
  filter: (dataValue: unknown, filterValue: readonly string[]) => filterValue.includes(String(dataValue)),
  autoRemove: (filterValue: readonly string[] | undefined) => !filterValue?.length,
});

/** Keeps tokens that match every word of the search text. A blank search is removed. */
const filterFn_matchesQuery = constructFilterFn({
  filter: (token: TokenAmount, query: string) => matchesTokenQuery(token, query),
  autoRemove: (query: string | undefined) => !query?.trim(),
});

/**
 * Everything the token list registers with TanStack Table v9: the features it
 * calls into, the client-side row models, and the filter and sort functions
 * its columns refer to.
 */
export const walletTableFeatures = tableFeatures({
  columnFilteringFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  filterFns: { isAnyOf: filterFn_isAnyOf, matchesQuery: filterFn_matchesQuery },
  sortFns: { basic: sortFn_basic, text: sortFn_text },
});

export type WalletTableFeatures = typeof walletTableFeatures;
export type WalletTable = ReactTable<WalletTableFeatures, TokenAmount>;
export type WalletRow = Row<WalletTableFeatures, TokenAmount>;
