import type { ReactNode } from "react";
import { MAX_SOURCE_TOKENS } from "~/lib/planning";
import type { TokenAmount } from "~/lib/types";
import { ClearSelectionButton, SelectionCount, SelectionValue } from "./selection-card";
import type { TokenSum } from "./token-sum";

interface BottomBarProps {
  /** Names the region. */
  label: string;
  /** The line above the button, 44 px high. */
  children: ReactNode;
  /** The button, 48 px high. */
  action: ReactNode;
}

/**
 * A bar at the bottom of the screen on mobile. The support button finds it by its `data-slot` and sits in it, to the right
 * of the action.
 */
export function BottomBar({ label, children, action }: BottomBarProps) {
  return (
    <section
      aria-label={label}
      data-slot="selection-bar"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-card px-4 pt-2.5 pb-[18px] shadow-[0_-6px_16px_rgba(40,4,61,0.06)]"
    >
      <div className="mb-1 flex h-11 items-center gap-2.5">{children}</div>
      {/* 48 px for the support button and 12 px between them. */}
      <div className="pr-[60px]">{action}</div>
    </section>
  );
}

interface SelectionBarProps {
  tokens: readonly TokenAmount[];
  sum: TokenSum;
  onClear: () => void;
  /** The button that goes on, 48 px high. */
  action: ReactNode;
}

/** The selection on mobile, at the bottom of the screen. */
export function SelectionBar({ tokens, sum, onClear, action }: SelectionBarProps) {
  const symbols = [...new Set(tokens.map(({ symbol }) => symbol))];
  // What the count adds goes first: together they don't fit.
  const hasRoom = tokens.length < MAX_SOURCE_TOKENS && (sum.unpricedCount === 0 || sum.pricedCount === 0);
  return (
    <BottomBar label="Selection" action={action}>
      <SelectionValue sum={sum} className="text-xl whitespace-nowrap" />
      <div className="min-w-0 flex-1 *:leading-4">
        <SelectionCount count={tokens.length} unpricedCount={sum.unpricedCount} />
        {hasRoom && <p className="truncate text-xs text-muted-foreground">{symbols.join(", ")}</p>}
      </div>
      <ClearSelectionButton onClick={onClear} className="-mr-2 h-11 px-2" />
    </BottomBar>
  );
}
