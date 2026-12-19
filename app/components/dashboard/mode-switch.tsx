import { cn } from "~/lib/utils";

export type DashboardMode = "consolidate" | "payment";

export const SAFE_PAYMENTS_NOTE = "Payments from a Safe aren't available yet.";

interface ModeSwitchProps {
  mode: DashboardMode;
  onChange: (mode: DashboardMode) => void;
  /** On the Safes tab: a payment can only come from the person's own wallets. */
  isPaymentDisabled?: boolean;
  className?: string;
}

const MODES: [DashboardMode, string][] = [
  ["consolidate", "Consolidate"],
  ["payment", "Send exact amount"],
];

/** Consolidate, or send an exact amount. Both forms are kept when switching. */
export function ModeSwitch({ mode, onChange, isPaymentDisabled = false, className }: ModeSwitchProps) {
  return (
    <div className={className}>
      <fieldset aria-label="What do you want to do?" className="flex min-w-0 gap-1 rounded-full bg-muted p-1">
        {MODES.map(([value, label]) => {
          const isOn = mode === value;
          const isDisabled = value === "payment" && isPaymentDisabled;
          return (
            <button
              key={value}
              type="button"
              aria-pressed={isOn}
              disabled={isDisabled}
              onClick={() => onChange(value)}
              className={cn(
                "h-10 flex-1 rounded-full px-3 text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:h-9",
                isOn
                  ? "bg-foreground text-background"
                  : "text-foreground hover:bg-background/70 disabled:cursor-not-allowed disabled:text-muted-foreground disabled:hover:bg-transparent",
              )}
            >
              {label}
            </button>
          );
        })}
      </fieldset>
      {isPaymentDisabled && <p className="mt-2 text-xs text-muted-foreground">{SAFE_PAYMENTS_NOTE}</p>}
    </div>
  );
}
