import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Pencil } from "lucide-react";
import { type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import { formatUnits, maxUint256, parseUnits } from "viem";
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
import { EMPTY_FORM, type RunRequest } from "~/lib/run-record";
import { fiatFormat, getChainName, getTokenBalance, getTokenId, toEditableAmount } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";

/** Changing how much of a token is used, one at a time, while a consolidation is reviewed. */
export interface AmountEditing {
  /** The one being changed, see `getTokenId`. */
  tokenId: string | null;
  setTokenId: (tokenId: string | null) => void;
  onStatus: (status: AmountStatus) => void;
  onSave: (tokenId: string, amount: string) => void;
}

/**
 * The request with another amount of one of its tokens, also for the dashboard after "Back". One with 0 stays in the
 * request, so that the review can still change it, but it isn't planned.
 */
export function withAmount(request: RunRequest, tokenId: string, amount: string): RunRequest {
  const form = request.form ?? EMPTY_FORM;
  // On the dashboard an empty field leaves the token out.
  const entered = isZero(amount) ? "" : amount;
  return {
    ...request,
    sourceTokens: request.sourceTokens.map((token) =>
      getTokenId(token) === tokenId ? { ...token, amount: parseUnits(amount, token.decimals) } : token,
    ),
    form: { ...form, amounts: { ...form.amounts, [tokenId]: entered } },
  };
}

/** "0", "0.00" or ".0". */
const isZero = (text: string) => /^(0+\.?0*|\.0+)$/.test(text.trim());

interface EditButtonProps {
  token: TokenAmount;
  ref: RefObject<HTMLButtonElement | null>;
  onClick: () => void;
}

export function EditAmountButton({ token, ref, onClick }: EditButtonProps) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={`Change the amount of ${token.symbol} on ${getChainName(token.chainId)}, ${formatAddress(token.walletAddress)}`}
      onClick={onClick}
      // A finger needs more room than the icon has.
      className="relative -my-1 -mr-1 -ml-0.5 shrink-0 cursor-pointer rounded-md p-1 text-pink-700 outline-none transition-colors after:absolute after:-inset-1.5 hover:bg-pink-500/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring dark:text-pink-400"
    >
      <Pencil aria-hidden className="size-3.5" />
    </button>
  );
}

/** What is typed: `same` as what is planned, something that can be saved, or something that can't. */
export type AmountStatus = "same" | "changed" | "invalid";

interface EditAmountProps {
  /** With the amount that was asked for. */
  token: TokenAmount;
  /** What the row shows of it: without what is kept for network fees. */
  shown: bigint;
  /** Of one whole token. Without it, the amount can only be entered in tokens. */
  usdPrice?: number;
  /** Another token has an amount, so this one can be left out with 0. */
  canBeZero: boolean;
  onStatus: (status: AmountStatus) => void;
  onSave: (amount: string) => void;
  /** With `isByKey` the focus was still here. */
  onClose: (isByKey: boolean) => void;
}

/**
 * The amount as text that can be typed in, where it was. Enter or going elsewhere saves, Escape cancels. The arrow
 * switches to the currency of the header.
 */
export function EditAmount({ token, shown, usdPrice, canBeZero, onStatus, onSave, onClose }: EditAmountProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const { currency } = useSelectedCurrency();
  const usdToFiat = useUsdToFiat();
  const formatFiat = useFormatFiat();
  const planned = formatUnits(token.amount, token.decimals);
  const [plannedText] = useState(() => toEditableAmount(Number(formatUnits(shown, token.decimals))));
  // `text` is what is typed, in tokens or in the currency, and `value` what it is in tokens.
  const [{ text, value }, setTyped] = useState({ text: plannedText, value: planned });
  const [prefersFiat, setPrefersFiat] = useState(false);
  const isMenuOpen = useRef(false);
  const isClosed = useRef(false);

  const { data: balance } = useQuery({
    queryKey: ["balance-to-edit", getTokenId(token)],
    queryFn: () => getTokenBalance(token.chainId, token.walletAddress, token.token),
    retry: 1,
    staleTime: 0,
    gcTime: 0,
  });
  // Until it is read, or when it can't be, any amount will do here: planning compares it with the balance again.
  const held = { ...token, amount: balance ?? maxUint256 };

  const { sign, decimals } = fiatFormat(currency.code);
  const rate = usdPrice ? { perToken: usdToFiat(usdPrice), decimals } : null;
  const fiat = prefersFiat ? rate : null;
  const fiatUnit = `${sign ?? currency.code} worth of ${token.symbol}`;

  const isSame = value === planned;
  const problem =
    isSame || (canBeZero && isZero(value))
      ? null
      : value.trim() === ""
        ? "Enter an amount above 0"
        : checkAmount(value, held);
  const error =
    problem && fiat && usdPrice && balance !== undefined && isOverBalance(value, held)
      ? `More than your balance of ${formatFiat(Number(formatUnits(balance, token.decimals)) * usdPrice)}`
      : problem;
  const status: AmountStatus = isSame ? "same" : problem ? "invalid" : "changed";
  useLayoutEffect(() => onStatus(status), [onStatus, status]);

  const selectAmount = () => {
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  };
  useLayoutEffect(selectAmount, []);

  const type = (next: string) => {
    const inTokens = fiat ? toTokenText(next, held, fiat) : next;
    setTyped({ text: next, value: next === plannedText && !fiat ? planned : inTokens });
  };
  const switchTo = (isFiat: boolean) => {
    setPrefersFiat(isFiat);
    setTyped({ text: isFiat && rate ? toFiatText(value, rate) : isSame ? plannedText : value, value });
  };
  const close = (isByKey: boolean, isSaved: boolean) => {
    if (isClosed.current || (isSaved && status === "invalid")) return;
    // The field also loses the focus by going away.
    isClosed.current = true;
    const amount = value.trim();
    if (isSaved && status === "changed" && parseUnits(amount, token.decimals) !== token.amount) onSave(amount);
    onClose(isByKey);
  };

  return (
    <form
      className="flex min-w-0 items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        close(true, true);
      }}
      onKeyDown={(event) => {
        // The menu is in a portal: Escape there only closes that menu.
        if (event.key === "Escape" && event.currentTarget.contains(event.target as Node)) close(true, false);
      }}
      onBlur={({ currentTarget, target, relatedTarget }) => {
        // Not when only the menu opens, or when the person looks at another window.
        if (!currentTarget.contains(target) || currentTarget.contains(relatedTarget)) return;
        if (isMenuOpen.current || document.activeElement === target) return;
        close(false, true);
      }}
    >
      {/* The hidden copy gives the field the width of what is typed. */}
      <span className="relative inline-block min-w-[1ch] tabular-nums">
        <span aria-hidden className="invisible whitespace-pre">
          {text || "0"}
        </span>
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          enterKeyHint="done"
          autoComplete="off"
          spellCheck={false}
          value={text}
          placeholder="0"
          onChange={(event) => type(event.target.value)}
          aria-label={`Amount of ${token.symbol} on ${getChainName(token.chainId)}, ${formatAddress(token.walletAddress)}${fiat ? `, in ${currency.code}` : ""}`}
          aria-invalid={error !== null}
          aria-describedby={errorId}
          className={cn(
            "absolute inset-y-0 left-0 w-[calc(100%+2px)] bg-transparent p-0 caret-pink-600 outline-none dark:caret-pink-400",
            // iOS zooms in on a field with smaller text than 16 px, so it has that size and is shown at 14 px.
            "max-md:h-[calc(100%*16/14)] max-md:w-[calc((100%+2px)*16/14)] max-md:origin-top-left max-md:scale-[0.875] max-md:text-base",
            error && "text-destructive",
          )}
        />
      </span>
      {rate ? (
        <DropdownMenu
          onOpenChange={(isOpen) => {
            isMenuOpen.current = isOpen;
          }}
        >
          <DropdownMenuTrigger
            aria-label={`Amount in ${fiat ? fiatUnit : token.symbol}. Change.`}
            className="relative flex min-w-0 cursor-pointer items-center gap-1 rounded-sm outline-none after:absolute after:-inset-y-2.5 after:-right-2.5 after:left-0 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="truncate">{fiat ? fiatUnit : token.symbol}</span>
            <ChevronDown aria-hidden className="size-3.5 shrink-0 text-pink-700 dark:text-pink-400" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              selectAmount();
            }}
          >
            <DropdownMenuRadioGroup value={fiat ? "fiat" : "token"} onValueChange={(next) => switchTo(next === "fiat")}>
              <DropdownMenuRadioItem value="token">{token.symbol}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="fiat">{fiatUnit}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <span className="truncate">{token.symbol}</span>
      )}
      {/* Below the row, and always there, so that screen readers announce an error when it appears. */}
      <span id={errorId} aria-live="polite" className="sr-only">
        {error}
      </span>
      {error && (
        <span
          aria-hidden
          className="absolute top-full left-0 z-10 rounded-sm bg-card pr-2 text-xs font-normal whitespace-nowrap text-destructive"
        >
          {error}
        </span>
      )}
    </form>
  );
}
