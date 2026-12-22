import * as React from "react";
import { getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";

/** Without news for this long, what came in is shown. */
export const QUIET_MS = 350;
/** Or this long after the first news, when it keeps coming. */
export const MAX_WAIT_MS = 1000;

interface Options {
  tokens: TokenAmount[];
  usdOf: (token: TokenAmount) => number | undefined;
  /** Balances or prices are still coming in. */
  isReading: boolean;
  /** Whose tokens these are. What was shown of others is never kept. */
  owner: string;
}

/**
 * The tokens for the list. While they are read, every chain and every batch of prices changes them, several times in a
 * second. The list then takes those changes together, so that it doesn't shuffle all the time.
 */
export function useCalmTokens({ tokens, usdOf, isReading, owner }: Options): TokenAmount[] {
  const [, showAgain] = React.useReducer((n: number) => n + 1, 0);
  const news = isReading ? tokens.map((t) => `${getTokenId(t)} ${t.amount} ${usdOf(t)}`).join() : "";
  const shown = React.useRef({ tokens, news, owner });
  const waitingSince = React.useRef<number | null>(null);
  const isHeld = isReading && shown.current.owner === owner;

  const latest = React.useRef({ tokens, news, owner });
  React.useLayoutEffect(() => {
    latest.current = { tokens, news, owner };
    if (isHeld) return;
    shown.current = latest.current;
    waitingSince.current = null;
  });

  React.useEffect(() => {
    if (!isHeld || news === shown.current.news) return;
    waitingSince.current ??= Date.now();
    const left = waitingSince.current + MAX_WAIT_MS - Date.now();
    const timer = setTimeout(
      () => {
        shown.current = latest.current;
        waitingSince.current = null;
        showAgain();
      },
      Math.max(0, Math.min(QUIET_MS, left)),
    );
    return () => clearTimeout(timer);
  }, [isHeld, news]);

  return isHeld ? shown.current.tokens : tokens;
}
