import * as React from "react";
import type { TokenAmount } from "~/lib/types";
import type { UsdOf } from "./columns";
import type { WalletTable } from "./features";
import { TokenRowCard, TokenRowCardSkeleton } from "./token-row-card";

const INITIAL_VISIBLE = 10;
const VISIBLE_INCREMENT = 10;
const SKELETON_KEYS = ["a", "b", "c", "d", "e"];

interface TokenListProps {
  table: WalletTable;
  usdOf: UsdOf;
  isPricePending: (token: TokenAmount) => boolean;
  canSelectMore: boolean;
  /** Reveals more cards while scrolling instead of showing the table's current page. */
  endless: boolean;
  isSafe: boolean;
  /** Extra content of a card, such as the amount field of a selected token. */
  renderField?: (token: TokenAmount) => React.ReactNode;
  /** Whether that content needs fixing. */
  isInvalid?: (token: TokenAmount) => boolean;
}

/** The cards of the table's current page, or of an endless list on mobile. */
export function TokenList({
  table,
  usdOf,
  isPricePending,
  canSelectMore,
  endless,
  isSafe,
  renderField,
  isInvalid,
}: TokenListProps) {
  const [visibleCount, setVisibleCount] = React.useState(INITIAL_VISIBLE);
  const sentinelRef = React.useRef<HTMLDivElement | null>(null);

  // Start at the top again when the user changes what is listed or its order. New prices and refreshed balances
  // also change the rows, but must not collapse the list.
  const { columnFilters, sorting } = table.state;
  const listKey = JSON.stringify([columnFilters, sorting]);
  React.useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE);
  }, [listKey]);

  const allRows = table.getSortedRowModel().rows;
  const rows = endless ? allRows.slice(0, visibleCount) : table.getRowModel().rows;
  const hasMore = endless && visibleCount < allRows.length;

  // `visibleCount` re-observes after each step, so a sentinel that is still in view reveals the next cards too.
  React.useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!hasMore || !sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount(visibleCount + VISIBLE_INCREMENT);
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, visibleCount]);

  return (
    <div className="flex flex-col gap-2.5 md:gap-2">
      {rows.map((row) => (
        <TokenRowCard
          key={row.id}
          row={row}
          usd={usdOf(row.original)}
          pricePending={isPricePending(row.original)}
          canSelectMore={canSelectMore}
          isSafe={isSafe}
          isInvalid={isInvalid?.(row.original)}
        >
          {renderField?.(row.original)}
        </TokenRowCard>
      ))}
      {hasMore && <div ref={sentinelRef} aria-hidden="true" className="h-1" />}
    </div>
  );
}

export function TokenListSkeleton() {
  return (
    <div role="status" aria-label="Loading tokens" className="flex flex-col gap-2.5 md:gap-2">
      {SKELETON_KEYS.map((key) => (
        <TokenRowCardSkeleton key={key} />
      ))}
    </div>
  );
}
