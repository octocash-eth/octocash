import * as React from "react";
import { formatUnits, parseUnits } from "viem";
import { checkAmount } from "~/hooks/use-consolidation-form";
import { getChainName } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";

interface AmountFieldProps {
  token: TokenAmount;
  /** What is planned for this token, see `useConsolidationForm`. */
  value: string;
  /** Why the value can't be used; null when it can. */
  error: string | null;
  onChange: (value: string) => void;
}

/** Only a value that can be sent counts: "1.4999995" of a 1.5 balance would round to it. */
function isWholeBalance(value: string, token: TokenAmount): boolean {
  return checkAmount(value, token) === null && parseUnits(value.trim(), token.decimals) === token.amount;
}

/** How much of a selected token to send. "Max" puts in the exact balance, not a rounded one. */
export function AmountField({ token, value, error, onChange }: AmountFieldProps) {
  const id = React.useId();
  const errorId = `${id}-error`;
  const label = `Amount of ${token.symbol} on ${getChainName(token.chainId)}, ${formatAddress(token.walletAddress)}`;
  const isMax = value.trim() !== "" && isWholeBalance(value, token);

  return (
    <div className="min-w-0">
      <div
        className={cn(
          "flex h-10 items-center rounded-md border border-input bg-background pr-1 shadow-xs transition-[color,box-shadow] dark:bg-input/30",
          "focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
          error && "border-destructive focus-within:border-destructive focus-within:ring-destructive/20",
        )}
      >
        <label htmlFor={id} className="sr-only">
          {label}
        </label>
        <input
          id={id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-invalid={error !== null}
          aria-describedby={errorId}
          placeholder="0"
          className="h-full min-w-0 flex-1 bg-transparent pl-3 text-base tabular-nums outline-none md:text-sm"
        />
        <span aria-hidden="true" className="max-w-20 shrink-0 truncate px-1.5 text-xs text-muted-foreground">
          {token.symbol}
        </span>
        {!isMax && (
          <button
            type="button"
            onClick={() => onChange(formatUnits(token.amount, token.decimals))}
            aria-label={`Max, ${formatUnits(token.amount, token.decimals)} ${token.symbol}`}
            className="h-8 shrink-0 rounded px-2 text-xs font-medium text-pink-700 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring dark:text-pink-400"
          >
            Max
          </button>
        )}
      </div>
      {/* Always there, so that screen readers announce an error when it appears. */}
      <p id={errorId} aria-live="polite" className="mt-1 text-xs text-destructive empty:mt-0">
        {error}
      </p>
    </div>
  );
}
