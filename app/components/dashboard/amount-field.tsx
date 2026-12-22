import { ChevronDown } from "lucide-react";
import * as React from "react";
import { formatUnits, parseUnits } from "viem";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { useFormatFiat, useSelectedCurrency, useUsdToFiat } from "~/context/currency-provider";
import { checkAmount } from "~/hooks/use-consolidation-form";
import { isOverBalance, toFiatText, toTokenText } from "~/lib/fiat-amount";
import { fiatFormat, getChainName } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";

interface AmountFieldProps {
  token: TokenAmount;
  /** What is planned for this token, see `useConsolidationForm`. Always in tokens. */
  value: string;
  /** Why the value can't be used; null when it can. */
  error: string | null;
  onChange: (value: string) => void;
  /** Of one whole token. Without it, the amount can only be entered in tokens. */
  usdPrice?: number;
}

/** Only a value that can be sent counts: "1.4999995" of a 1.5 balance would round to it. */
function isWholeBalance(value: string, token: TokenAmount): boolean {
  return checkAmount(value, token) === null && parseUnits(value.trim(), token.decimals) === token.amount;
}

/**
 * How much of a selected token to send, in the token or in the currency of the header. What is planned is always the
 * amount in tokens, so switching changes nothing. "Max" puts in the exact balance, not a rounded one.
 */
export function AmountField({ token, value, error, onChange, usdPrice }: AmountFieldProps) {
  const id = React.useId();
  const errorId = `${id}-error`;
  const { currency } = useSelectedCurrency();
  const usdToFiat = useUsdToFiat();
  const formatFiat = useFormatFiat();
  const [prefersFiat, setPrefersFiat] = React.useState(false);
  // What is being typed in the currency, and the value it gave: that value written back would change what is typed.
  const [typed, setTyped] = React.useState<{ text: string; value: string } | null>(null);

  const { sign, decimals } = fiatFormat(currency.code);
  const rate = usdPrice ? { perToken: usdToFiat(usdPrice), decimals } : null;
  const fiat = prefersFiat ? rate : null;
  const unit = fiat ? currency.code : token.symbol;
  const text = !fiat ? value : typed?.value === value ? typed.text : toFiatText(value, fiat);
  const label = `Amount of ${token.symbol} on ${getChainName(token.chainId)}, ${formatAddress(token.walletAddress)}${fiat ? `, in ${currency.code}` : ""}`;
  const isMax = value.trim() !== "" && isWholeBalance(value, token);
  const balance = formatUnits(token.amount, token.decimals);
  const shownError =
    error && fiat && usdPrice && isOverBalance(value, token)
      ? `More than your balance of ${formatFiat(Number(balance) * usdPrice)}`
      : error;

  const change = (next: string) => {
    if (!fiat) {
      onChange(next);
      return;
    }
    const inTokens = toTokenText(next, token, fiat);
    setTyped({ text: next, value: inTokens });
    onChange(inTokens);
  };

  return (
    <div className="min-w-0">
      <div
        className={cn(
          "flex h-10 items-center rounded-md border border-input bg-background pr-1 shadow-xs transition-[color,box-shadow] dark:bg-field",
          "focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
          error && "border-destructive focus-within:border-destructive focus-within:ring-destructive/20",
        )}
      >
        <label htmlFor={id} className="sr-only">
          {label}
        </label>
        {fiat && sign && (
          <span aria-hidden="true" className="shrink-0 pl-3 text-base md:text-sm">
            {sign}
          </span>
        )}
        <input
          id={id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={text}
          onChange={(event) => change(event.target.value)}
          onBlur={() => setTyped(null)}
          aria-invalid={error !== null}
          aria-describedby={errorId}
          placeholder="0"
          className={cn(
            "h-full min-w-0 flex-1 bg-transparent text-base tabular-nums outline-none md:text-sm",
            fiat && sign ? "pl-px" : "pl-3",
          )}
        />
        {rate ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={`Amount in ${unit}. Change.`}
              className="flex h-8 shrink-0 items-center gap-1 rounded px-1.5 text-xs text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="max-w-20 truncate">{unit}</span>
              <ChevronDown aria-hidden="true" className="size-3.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup
                value={fiat ? "fiat" : "token"}
                onValueChange={(next) => {
                  setTyped(null);
                  setPrefersFiat(next === "fiat");
                }}
              >
                <DropdownMenuRadioItem value="token">
                  <span className="max-w-40 truncate">{token.symbol}</span>
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="fiat">{currency.code}</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span aria-hidden="true" className="max-w-20 shrink-0 truncate px-1.5 text-xs text-muted-foreground">
            {token.symbol}
          </span>
        )}
        {!isMax && (
          <button
            type="button"
            onClick={() => onChange(balance)}
            aria-label={`Max, ${balance} ${token.symbol}`}
            className="h-8 shrink-0 rounded px-2 text-xs font-medium text-pink-700 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring dark:text-pink-400"
          >
            Max
          </button>
        )}
      </div>
      {/* Always there, so that screen readers announce an error when it appears. */}
      <p id={errorId} aria-live="polite" className="mt-1 text-xs text-destructive empty:mt-0">
        {shownError}
      </p>
    </div>
  );
}
