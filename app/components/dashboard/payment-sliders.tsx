import * as SliderPrimitive from "@radix-ui/react-slider";
import { Lock, LockOpen } from "lucide-react";
import * as React from "react";
import { formatUnits, parseUnits } from "viem";
import type { PaymentForm, PaymentRow } from "~/hooks/use-payment-form";
import { getChainName } from "~/lib/tokens";
import { cn } from "~/lib/utils";
import { SEGMENT_CLASSES, TokenWithChain } from "./payment-box";

/** Slider positions in basis points of the balance: steps of 1%, and 10% with Page Up and Page Down. */
const SCALE = 10_000;
const STEP = 100;

export function formatTokenUnits(raw: bigint, decimals: number): string {
  const value = Number(formatUnits(raw, decimals));
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: value >= 1 ? 2 : 6 });
}

/** One slider per picked token. Moving or typing locks it; the others make up the rest. */
export function PaymentSliders({ form }: { form: PaymentForm }) {
  return (
    <ul className="mt-2">
      {form.rows.map((row, i) => (
        <SliderRow key={row.id} row={row} form={form} colorClass={SEGMENT_CLASSES[i % SEGMENT_CLASSES.length]} />
      ))}
    </ul>
  );
}

function SliderRow({ row, form, colorClass }: { row: PaymentRow; form: PaymentForm; colorClass: string }) {
  const { id, token, amount } = row;
  const name = `${token.symbol} on ${getChainName(token.chainId)}`;
  const isLocked = form.locked.has(id);
  const position = token.amount > 0n ? Number((amount * BigInt(SCALE)) / token.amount) : 0;
  const shown = formatUnits(amount, token.decimals);
  // While editing, the exact amount; otherwise the amount as it reads elsewhere.
  const [isEditing, setIsEditing] = React.useState(false);
  const [draft, setDraft] = React.useState<string | null>(null);

  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    if (draft.trim() === shown) return;
    const text = draft.trim().replaceAll(",", "");
    if (!/^\d*\.?\d*$/.test(text) || text === "" || text === ".") return;
    const [, fraction = ""] = text.split(".");
    if (fraction.length > token.decimals) return;
    form.setAmountOf(id, parseUnits(text, token.decimals));
  };

  return (
    <li className="border-t border-border/60 pt-3 pb-1.5">
      <div className="flex items-center gap-2.5">
        <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-[2px]", colorClass)} />
        <TokenWithChain token={token} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center text-sm leading-5 font-semibold whitespace-nowrap">
            {token.symbol}
            {form.added.has(id) && (
              <span
                title="Added for you"
                className="ml-1.5 rounded-md bg-muted px-1.5 py-px text-xs leading-4 font-normal"
              >
                Added
              </span>
            )}
          </div>
          <div className="text-xs leading-4 whitespace-nowrap text-muted-foreground">{getChainName(token.chainId)}</div>
        </div>
        <input
          type="text"
          inputMode="decimal"
          autoComplete="off"
          aria-label={`Exact amount of ${name}`}
          value={isEditing ? (draft ?? shown) : formatTokenUnits(amount, token.decimals)}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={() => setIsEditing(true)}
          onBlur={() => {
            setIsEditing(false);
            commit();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
          className="h-11 w-28 shrink-0 rounded-lg border border-input bg-background px-2.5 text-right text-base tabular-nums shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:h-9 md:text-sm dark:bg-input/30"
        />
        <button
          type="button"
          aria-label={isLocked ? `Let the app adjust ${name}` : `Keep ${name} at this amount`}
          onClick={() => (isLocked ? form.release(id) : form.setAmountOf(id, amount))}
          className={cn(
            "flex size-11 shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-ring md:size-9",
            isLocked ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-accent",
          )}
        >
          {isLocked ? (
            <Lock className="size-4" aria-hidden="true" />
          ) : (
            <LockOpen className="size-4" aria-hidden="true" />
          )}
        </button>
      </div>
      <div className="flex items-center gap-2.5 pl-[18px]">
        <SliderPrimitive.Root
          value={[position]}
          min={0}
          max={SCALE}
          step={STEP}
          onValueChange={([value]) =>
            form.setAmountOf(id, (token.amount * BigInt(value)) / BigInt(SCALE), { snap: true })
          }
          className="relative flex h-11 min-w-0 flex-1 touch-none items-center select-none md:h-9"
        >
          <SliderPrimitive.Track className="relative h-1.5 grow overflow-hidden rounded-full bg-muted">
            <SliderPrimitive.Range className="absolute h-full bg-primary" />
          </SliderPrimitive.Track>
          <SliderPrimitive.Thumb
            aria-label={`Amount of ${name}`}
            aria-valuetext={`${formatTokenUnits(amount, token.decimals)} ${token.symbol}`}
            className="block size-5 rounded-full border border-foreground bg-background shadow-[2px_2px_0_var(--foreground)] focus-visible:ring-4 focus-visible:ring-ring/50 focus-visible:outline-hidden"
          />
        </SliderPrimitive.Root>
        <button
          type="button"
          aria-label={`Use as much ${name} as possible`}
          onClick={() => form.setAmountOf(id, token.amount)}
          className="h-11 w-11 shrink-0 rounded-full text-[13px] font-medium text-pink-700 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring md:h-9 dark:text-pink-400"
        >
          Max
        </button>
      </div>
    </li>
  );
}
