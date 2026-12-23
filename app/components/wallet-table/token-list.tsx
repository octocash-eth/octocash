import * as React from "react";
import { useMovingRows } from "~/hooks/use-moving-rows";
import type { TokenAmount } from "~/lib/types";
import type { UsdOf } from "./columns";
import type { WalletRow } from "./features";
import { TokenRowCard, TokenRowCardSkeleton } from "./token-row-card";

const INITIAL_VISIBLE = 10;
const VISIBLE_INCREMENT = 10;

/** The site header stays at the top of the screen, and on mobile the search below it too. */
function coveredUntil(): number {
  const bars = document.querySelectorAll("header, [data-slot=token-toolbar]");
  return Math.max(0, ...[...bars].map((bar) => bar.getBoundingClientRect().bottom));
}

interface TokenListProps {
  /** The selected tokens. They are together, a little apart from the others. */
  ticked: readonly WalletRow[];
  /** Those that the person ticked last, not the app: they stand out on their way to the others. */
  picked: ReadonlySet<string>;
  /** All the others. More of them appear while scrolling. */
  others: readonly WalletRow[];
  /** Changes when the user changes what is listed or its order. */
  listKey: string;
  /** Selects or deselects a token. The same function on every render. */
  onToggle: (tokenId: string) => void;
  usdOf: UsdOf;
  isPricePending: (token: TokenAmount) => boolean;
  canSelectMore: boolean;
  isSafe: boolean;
  /** Extra content of a card, such as the amount field of a selected token. */
  renderField?: (token: TokenAmount) => React.ReactNode;
  /** Whether that content needs fixing. */
  isInvalid?: (token: TokenAmount) => boolean;
}

/** The cards of the ticked tokens, and below them an endless list of the others. */
export function TokenList({
  ticked,
  picked,
  others,
  listKey,
  onToggle,
  usdOf,
  isPricePending,
  canSelectMore,
  isSafe,
  renderField,
  isInvalid,
}: TokenListProps) {
  const [visibleCount, setVisibleCount] = React.useState(INITIAL_VISIBLE);
  const sentinelRef = React.useRef<HTMLDivElement | null>(null);

  // Start at the top again with another `listKey`. New prices and refreshed balances also change the rows, but must not
  // collapse the list.
  React.useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE);
  }, [listKey]);

  const rows = [...ticked, ...others.slice(0, visibleCount)];
  const listRef = useMovingRows<HTMLDivElement>(
    rows.map((row) => row.id),
    ticked.map((row) => row.id),
    picked,
    coveredUntil,
  );
  const hasMore = visibleCount < others.length;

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
    // The browser would otherwise scroll along with the cards that make room for a ticked one.
    <div
      ref={listRef}
      className="isolate flex flex-col gap-2.5 [overflow-anchor:none] md:gap-2 [&>[data-state=selected]+[data-slot=token-card]:not([data-state=selected])]:mt-3"
    >
      {rows.map((row) => (
        <TokenRowCard
          key={row.id}
          token={row.original}
          isSelected={row.getIsSelected()}
          onToggle={onToggle}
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
      {Array.from({ length: INITIAL_VISIBLE }, (_, index) => (
        <TokenRowCardSkeleton key={index} index={index} />
      ))}
    </div>
  );
}
