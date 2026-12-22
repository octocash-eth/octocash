import { Check, Loader2 } from "lucide-react";
import * as React from "react";
import { formatUnits } from "viem";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenIcon } from "~/components/token";
import { Pill } from "~/components/ui/pill";
import { useFormatFiat } from "~/context/currency-provider";
import { formatExactAmount, type PaymentForm } from "~/hooks/use-payment-form";
import { getChainName, getTokenIconUrl } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { cn } from "~/lib/utils";

/** One color per token that is used, in the bar and next to the token. */
const SEGMENT_CLASSES = ["bg-chart-3", "bg-chart-1", "bg-chart-2", "bg-chart-4", "bg-primary"] as const;

function formatTokenUnits(raw: bigint, decimals: number): string {
  const value = Number(formatUnits(raw, decimals));
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: value >= 1 ? 2 : 6 });
}

function TokenWithChain({ token }: { token: TokenAmount }) {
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
}

/** "You use": how much of each selected token the payment needs, and whether that is enough, as a bar and a list. */
export function PaymentBox({ form, isSafe = false }: PaymentBoxProps) {
  const formatFiat = useFormatFiat();
  const headingId = React.useId();
  const { decimals, symbol } = form.fields.token;
  const isCovered = form.pick.missing === 0n && form.amountRaw !== null && !form.isChecking;
  const enough = form.amountRaw !== null ? `Enough for ${formatExactAmount(form.amountRaw, decimals)} ${symbol}` : "";

  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} className="mb-2 text-sm font-medium">
        {isSafe ? "From this Safe" : "You use"}
      </h3>
      <div
        role="img"
        aria-label={isCovered ? enough : form.isChecking ? "Checking" : "Not enough yet"}
        className="flex h-3.5 gap-0.5 overflow-hidden rounded-full bg-[repeating-linear-gradient(135deg,var(--muted)_0_5px,var(--card)_5px_10px)] shadow-[inset_0_0_0_1px_var(--border)]"
      >
        {form.rows.map((row, i) => (
          <span
            key={row.id}
            className={cn("h-full", SEGMENT_CLASSES[i % SEGMENT_CLASSES.length], form.isChecking && "opacity-50")}
            style={{ width: `${Math.min(row.share, 1) * 100}%` }}
          />
        ))}
      </div>
      {(isCovered || form.isChecking) && (
        <p
          role="status"
          className="mt-1.5 mb-1 flex items-center gap-1.5 text-[13px] leading-[18px] text-muted-foreground"
        >
          {isCovered ? (
            <Check className="size-3.5 text-green-700 dark:text-green-500" aria-hidden="true" />
          ) : (
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          )}
          {isCovered ? enough : "Checking what they sell for…"}
        </p>
      )}
      {/* Four and a half rows, so that a cut one shows that there is more. */}
      <ul
        aria-label="Tokens for this payment"
        className="mt-1 -mr-2 max-h-54 overflow-y-auto pr-2 [scrollbar-width:thin]"
      >
        {form.rows.map((row, i) => (
          <li key={row.id} className="flex items-center gap-3 py-1.5">
            <span
              aria-hidden="true"
              className={cn("size-2 shrink-0 rounded-[2px]", SEGMENT_CLASSES[i % SEGMENT_CLASSES.length])}
            />
            <TokenWithChain token={row.token} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 text-sm leading-5 font-semibold">
                {formatTokenUnits(row.amount, row.token.decimals)} {row.token.symbol}
                {row.isLowLiquidity && <Pill tone="warning">Low liquidity</Pill>}
              </div>
              <div className="text-xs leading-4 text-muted-foreground">{getChainName(row.token.chainId)}</div>
            </div>
            <span className="text-sm tabular-nums">{formatFiat(row.usd)}</span>
          </li>
        ))}
        {form.unused.map(({ id, token, why }) => (
          <li key={id} className="flex items-center gap-3 py-1.5 text-muted-foreground">
            <span aria-hidden="true" className="size-2 shrink-0" />
            <TokenWithChain token={token} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm leading-5">{token.symbol}</div>
              <div className="text-xs leading-4">{getChainName(token.chainId)}</div>
            </div>
            <span className="text-right text-[13px]">{why}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
