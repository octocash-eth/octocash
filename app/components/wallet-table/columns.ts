import { createColumnHelper, type SortingState } from "@tanstack/react-table";
import { getChainName } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import type { WalletTableFeatures } from "./features";

/** USD value of a token, undefined without a price. */
export type UsdOf = (token: TokenAmount) => number | undefined;

export type TokenOrder = "value-desc" | "value-asc" | "symbol" | "chain" | "wallet";

export const ORDER_LABELS: Record<TokenOrder, string> = {
  "value-desc": "Highest value",
  "value-asc": "Lowest value",
  symbol: "Token, A to Z",
  chain: "Chain, A to Z",
  wallet: "Wallet",
};

const HIGHEST_VALUE = { id: "value", desc: true };

/** The table's sorting for an order. Equal tokens, chains or wallets fall back to highest value first. */
export function sortingFor(order: TokenOrder): SortingState {
  switch (order) {
    case "value-desc":
      return [HIGHEST_VALUE];
    case "value-asc":
      return [{ id: "value", desc: false }];
    case "symbol":
      return [{ id: "symbol", desc: false }, HIGHEST_VALUE];
    case "chain":
      return [{ id: "chainId", desc: false }, HIGHEST_VALUE];
    case "wallet":
      return [{ id: "walletAddress", desc: false }, HIGHEST_VALUE];
  }
}

const columnHelper = createColumnHelper<WalletTableFeatures, TokenAmount>();

/**
 * The columns the token list filters and orders by. They are never rendered:
 * each row is a `TokenRowCard`.
 */
export function buildColumns(usdOf: UsdOf) {
  return columnHelper.columns([
    columnHelper.accessor((row) => row, { id: "search", filterFn: "matchesQuery", enableSorting: false }),
    columnHelper.accessor("symbol", { filterFn: "isAnyOf", sortFn: "text" }),
    columnHelper.accessor("chainId", {
      filterFn: "isAnyOf",
      // The filter compares ids, but people read names.
      sortFn: (a, b) => getChainName(a.original.chainId).localeCompare(getChainName(b.original.chainId)),
    }),
    columnHelper.accessor("walletAddress", { filterFn: "isAnyOf", sortFn: "text" }),
    columnHelper.accessor((row) => usdOf(row), { id: "value", sortFn: "basic", sortUndefined: "last" }),
  ]);
}
