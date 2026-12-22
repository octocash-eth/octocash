import { Check, SlidersHorizontal } from "lucide-react";
import * as React from "react";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenIcon } from "~/components/token";
import { useFormatFiat } from "~/context/currency-provider";
import { formatExactAmount, type PaymentForm } from "~/hooks/use-payment-form";
import { getChainName, getTokenIconUrl } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { cn } from "~/lib/utils";
import { formatTokenUnits, PaymentSliders } from "./payment-sliders";

/** One color per picked token, in the bar and next to the token. */
export const SEGMENT_CLASSES = ["bg-chart-3", "bg-chart-1", "bg-chart-2", "bg-chart-4", "bg-primary"] as const;

export function TokenWithChain({ token }: { token: TokenAmount }) {
  const chain = getChainName(token.chainId);
  return (
    <span className="relative size-7 shrink-0">
      <TokenIcon token={token.symbol} iconUrl={getTokenIconUrl(token.chainId, token.token)} className="size-7" />
      <ChainIcon chain={chain} className="absolute -right-0.5 -bottom-0.5 size-3.5 ring-2 ring-card" />
    </span>
  );
}

interface PaymentBoxProps {
  form: PaymentForm;
  /** The money comes from a Safe. */
  isSafe?: boolean;
  isAdjusting: boolean;
  onAdjustingChange: (isAdjusting: boolean) => void;
  /** Under the sliders: how to add a token here (desktop: tick it in the list; mobile: open the list). */
  addToken: React.ReactNode;
}

/**
 * "You use": what the app picked to pay the amount, as a bar that only shows, and a list. "Adjust" turns the list into
 * linked sliders.
 */
export function PaymentBox({ form, isSafe = false, isAdjusting, onAdjustingChange, addToken }: PaymentBoxProps) {
  const formatFiat = useFormatFiat();
  const headingId = React.useId();
  const listId = React.useId();
  const { decimals, symbol } = form.fields.token;
  const isCovered = form.pick.missing === 0n && form.amountRaw !== null;
  const enough = form.amountRaw !== null ? `Enough for ${formatExactAmount(form.amountRaw, decimals)} ${symbol}` : "";

  return (
    <section aria-labelledby={headingId}>
      <div className="flex min-h-11 items-center gap-2.5 md:min-h-9">
        <h3 id={headingId} className="text-sm font-medium">
          {isSafe ? "From this Safe" : "You use"}
        </h3>
        <span className="flex-1 text-[13px] text-muted-foreground">{form.isAdjusted ? "" : "Picked for you"}</span>
        <button
          type="button"
          aria-expanded={isAdjusting}
          aria-controls={listId}
          onClick={() => onAdjustingChange(!isAdjusting)}
          className="inline-flex h-11 items-center gap-1.5 rounded-md text-xs font-medium whitespace-nowrap text-pink-700 focus-visible:outline-2 focus-visible:outline-ring md:h-9 dark:text-pink-400"
        >
          {!isAdjusting && <SlidersHorizontal className="size-3" aria-hidden="true" />}
          {isAdjusting ? "Done" : "Adjust"}
        </button>
      </div>
      <div
        role="img"
        aria-label={isCovered ? enough : "Not enough yet"}
        className="flex h-3.5 gap-0.5 overflow-hidden rounded-full bg-[repeating-linear-gradient(135deg,var(--muted)_0_5px,var(--card)_5px_10px)] shadow-[inset_0_0_0_1px_var(--border)]"
      >
        {form.rows.map((row, i) => (
          <span
            key={row.id}
            className={cn("h-full", SEGMENT_CLASSES[i % SEGMENT_CLASSES.length])}
            style={{ width: `${Math.min(row.share, 1) * 100}%` }}
          />
        ))}
      </div>
      {isCovered && (
        <p className="mt-1.5 mb-1 flex items-center gap-1.5 text-[13px] leading-[18px] text-muted-foreground">
          <Check className="size-3.5 text-green-700 dark:text-green-500" aria-hidden="true" />
          {enough}
        </p>
      )}
      <div id={listId}>
        {isAdjusting ? (
          <>
            <PaymentSliders form={form} />
            <div className="flex min-h-11 items-center justify-between gap-3 pt-1">
              {addToken}
              {form.isAdjusted && (
                <button
                  type="button"
                  onClick={form.reset}
                  className="h-11 shrink-0 rounded-md px-1 text-sm font-medium text-pink-700 focus-visible:outline-2 focus-visible:outline-ring md:h-9 dark:text-pink-400"
                >
                  Pick for me
                </button>
              )}
            </div>
          </>
        ) : (
          <ul className="mt-1">
            {form.rows.map((row, i) => {
              const usd = form.usdOf({ ...row.token, amount: row.amount });
              return (
                <li key={row.id} className="flex items-center gap-3 py-1.5">
                  <span
                    aria-hidden="true"
                    className={cn("size-2 shrink-0 rounded-[2px]", SEGMENT_CLASSES[i % SEGMENT_CLASSES.length])}
                  />
                  <TokenWithChain token={row.token} />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm leading-5 font-semibold whitespace-nowrap">
                      {formatTokenUnits(row.amount, row.token.decimals)} {row.token.symbol}
                      {form.added.has(row.id) && (
                        <span
                          title="Added for you"
                          className="ml-1.5 rounded-md bg-muted px-1.5 py-px text-xs leading-4 font-normal"
                        >
                          Added
                        </span>
                      )}
                    </div>
                    <div className="text-xs leading-4 text-muted-foreground">{getChainName(row.token.chainId)}</div>
                  </div>
                  <span className="text-sm tabular-nums">{usd !== undefined ? formatFiat(usd) : ""}</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
