import * as React from "react";
import { type Address, getAddress, isAddressEqual } from "viem";
import { ChainIcon } from "~/components/chain/chain-icon";
import { getDefaultTokenOptions, TokenIcon } from "~/components/token";
import { parseTokenValue } from "~/components/token/token-selector";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { useFormatFiat } from "~/context/currency-provider";
import { supportedChains } from "~/data/supported-chains";
import {
  defaultToken,
  formatExactAmount,
  formatPaymentAmount,
  type PaymentForm,
  type TokenOption,
} from "~/hooks/use-payment-form";
import type { AccountsMap } from "~/lib/accounts";
import { getTokenIconUrl } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";
import { Reason, ReviewButton, useReview } from "./consolidate-panel";
import { OwnersMustSign } from "./owners-must-sign";
import { PaymentBox } from "./payment-box";
import { RecipientField } from "./recipient-field";
import { BottomBar } from "./selection-bar";

interface PaymentPanelProps {
  form: PaymentForm;
  /** The Safe that pays; none for the connected wallets. */
  safe?: Address;
  accounts?: AccountsMap;
  /** The person's own tokens, or the Safe's, for the tokens offered to pay in. */
  tokens: TokenAmount[];
  isMobile?: boolean;
  /** Mobile only: shows the token list, to tick a token in it. */
  onAddToken?: () => void;
}

/** The tokens to pay in on a chain: the usual ones, and those the person holds there. */
function tokenOptions(chainId: number, tokens: TokenAmount[]): TokenOption[] {
  const options: TokenOption[] = [];
  const add = (option: TokenOption) => {
    if (!options.some((o) => isAddressEqual(o.address, option.address))) options.push(option);
  };
  add(defaultToken(chainId));
  for (const { value } of getDefaultTokenOptions(chainId)) {
    const parsed = parseTokenValue(value);
    if (parsed) add({ address: parsed.address, decimals: parsed.decimals, symbol: parsed.symbol });
  }
  for (const t of tokens) {
    if (t.chainId === chainId) add({ address: getAddress(t.token), decimals: t.decimals, symbol: t.symbol });
  }
  return options;
}

const labelClass = "mb-1.5 block text-sm font-medium";

/**
 * "Send exact amount": recipient, amount, token and chain, what the app picks to pay it, and Review. The amount is what
 * the recipient gets; what is left over stays in the wallet that gathers the money.
 */
export function PaymentPanel({ form, safe, accounts, tokens, isMobile = false, onAddToken }: PaymentPanelProps) {
  const formatFiat = useFormatFiat();
  // What a field or the status box already says isn't said again under Review.
  const shownElsewhere = [
    form.recipientNote?.kind === "error" ? form.recipientNote.text : null,
    form.amountError,
    form.message,
  ];
  const blockedReason = shownElsewhere.includes(form.blockedReason) ? null : form.blockedReason;
  const review = useReview(
    {
      request: form.request,
      blockedReason,
      prepare: form.review,
      preparingLabel: "Checking network fees…",
    },
    safe,
  );
  const [isAdjusting, setIsAdjusting] = React.useState(false);
  const ids = { amount: React.useId(), amountError: React.useId(), token: React.useId(), chain: React.useId() };
  const { fields } = form;
  const options = React.useMemo(() => tokenOptions(fields.chainId, tokens), [fields.chainId, tokens]);
  const hasPick = form.amountRaw !== null && (form.rows.length > 0 || form.pick.missing > 0n);
  const amountText =
    form.amountRaw !== null ? `${formatExactAmount(form.amountRaw, fields.token.decimals)} ${fields.token.symbol}` : "";

  const addToken = isMobile ? (
    <button
      type="button"
      onClick={onAddToken}
      className="h-11 rounded-md text-sm font-medium text-pink-700 focus-visible:outline-2 focus-visible:outline-ring dark:text-pink-400"
    >
      + Add a token
    </button>
  ) : (
    <p className="text-[13px] text-muted-foreground">Tick a token in the list to add it.</p>
  );

  return (
    <div className={cn("flex flex-col gap-4", isMobile && "pb-36")}>
      <RecipientField
        value={fields.recipient}
        onChange={(recipient) => form.set({ recipient })}
        address={form.recipientAddress}
        name={form.recipientName}
        isResolving={form.isResolving}
        note={form.recipientNote}
      />

      <div>
        <label htmlFor={ids.amount} className={labelClass}>
          They receive exactly
        </label>
        <div
          className={cn(
            "flex h-14 items-center rounded-lg border border-input bg-background px-3 shadow-xs dark:bg-input/30",
            "focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
            form.amountError && "border-destructive",
          )}
        >
          <input
            id={ids.amount}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            aria-label="Amount they receive"
            placeholder="0.00"
            value={fields.amount}
            onChange={(event) => form.set({ amount: event.target.value })}
            // Written out once it's left: "2000" reads "2,000.00", every decimal kept.
            onBlur={() => {
              if (form.amountRaw !== null)
                form.set({ amount: formatExactAmount(form.amountRaw, fields.token.decimals) });
            }}
            aria-invalid={form.amountError !== null || undefined}
            aria-describedby={ids.amountError}
            className="w-0 min-w-0 flex-1 bg-transparent text-2xl leading-8 font-bold tabular-nums outline-none"
          />
          {form.amountUsd !== undefined && (
            <span className="text-[13px] text-muted-foreground tabular-nums">{formatFiat(form.amountUsd)}</span>
          )}
        </div>
        <p id={ids.amountError} aria-live="polite" className="mt-1 text-xs text-destructive empty:mt-0">
          {form.amountError}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        <div className="min-w-0">
          <label htmlFor={ids.token} className={labelClass}>
            Token
          </label>
          <Select
            value={fields.token.address}
            onValueChange={(address) => {
              const token = options.find((o) => o.address === address);
              if (token) form.set({ token });
            }}
          >
            <SelectTrigger id={ids.token} className="h-11 w-full md:h-10">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {options.map((option) => (
                <SelectItem key={option.address} value={option.address}>
                  <span className="flex items-center gap-2">
                    <TokenIcon
                      token={option.symbol}
                      iconUrl={getTokenIconUrl(fields.chainId, option.address as Address)}
                      className="size-4"
                    />
                    {option.symbol}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="min-w-0">
          <label htmlFor={ids.chain} className={labelClass}>
            Chain
          </label>
          <Select value={String(fields.chainId)} onValueChange={(chainId) => form.set({ chainId: Number(chainId) })}>
            <SelectTrigger id={ids.chain} className="h-11 w-full md:h-10">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {supportedChains
                .filter(({ id }) => form.chainIds.includes(id) || id === fields.chainId)
                .map((chain) => (
                  <SelectItem key={chain.id} value={String(chain.id)}>
                    <span className="flex items-center gap-2">
                      <ChainIcon chain={chain.name} className="size-4" />
                      {chain.name}
                    </span>
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {hasPick && (
        <PaymentBox
          form={form}
          isSafe={safe !== undefined}
          isAdjusting={isAdjusting}
          onAdjustingChange={setIsAdjusting}
          addToken={addToken}
        />
      )}

      {form.message && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-amber-50 px-3.5 py-3 text-sm leading-5 font-medium text-foreground dark:bg-amber-950/40"
        >
          <span className="flex-[1_1_140px]">{form.message}</span>
          {form.isShort && form.isAdjusted && (
            <button
              type="button"
              onClick={form.reset}
              className="h-11 rounded-full border border-foreground bg-background px-3.5 text-sm font-medium text-pink-700 focus-visible:outline-2 focus-visible:outline-ring md:h-9 dark:text-pink-400"
            >
              Pick for me
            </button>
          )}
        </div>
      )}

      {form.request && form.holding && form.staysEstimate > 0n && (
        <div className="flex flex-col gap-1.5 text-sm leading-5">
          <div className="flex justify-between gap-4 font-semibold">
            <span>Stays in {safe ? "this Safe" : formatAddress(form.holding)}</span>
            <span className="text-right tabular-nums">
              ~{formatPaymentAmount(form.staysEstimate, fields.token.decimals, undefined, "down")} {fields.token.symbol}
            </span>
          </div>
          <p className="text-xs leading-4 text-muted-foreground">A small margin in case prices move.</p>
        </div>
      )}

      {form.request && (
        <OwnersMustSign
          safe={safe}
          accounts={accounts}
          chainIds={[fields.chainId, ...form.rows.map(({ token }) => token.chainId)]}
        />
      )}

      {isMobile ? (
        <>
          <Reason {...review} />
          <BottomBar label="Review" action={<ReviewButton {...review} />}>
            <span className="flex-1 text-sm text-muted-foreground">They receive exactly</span>
            <span className="text-base font-bold tabular-nums">{amountText}</span>
          </BottomBar>
        </>
      ) : (
        <div data-slot="review-bar" className="sticky bottom-14 z-10 -mx-5 lg:bottom-0 space-y-3 bg-card px-5 pt-1">
          <ReviewButton {...review} />
          <Reason {...review} />
        </div>
      )}
    </div>
  );
}
