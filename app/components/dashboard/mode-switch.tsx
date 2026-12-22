import { cn } from "~/lib/utils";

export type DashboardMode = "consolidate" | "payment";

interface ModeSwitchProps {
  mode: DashboardMode;
  onChange: (mode: DashboardMode) => void;
}

const MODES: [DashboardMode, string][] = [
  ["consolidate", "Consolidate"],
  ["payment", "Send exact amount"],
];

/** Consolidate, or send an exact amount. Both forms are kept when switching. */
export function ModeSwitch({ mode, onChange }: ModeSwitchProps) {
  return (
    <fieldset aria-label="What do you want to do?" className="flex min-w-0 gap-1 rounded-full bg-muted p-1">
      {MODES.map(([value, label]) => {
        const isOn = mode === value;
        return (
          <button
            key={value}
            type="button"
            aria-pressed={isOn}
            onClick={() => onChange(value)}
            className={cn(
              "h-10 flex-1 rounded-full px-3 text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:h-9",
              isOn ? "bg-foreground text-background" : "text-foreground hover:bg-background/70",
            )}
          >
            {label}
          </button>
        );
      })}
    </fieldset>
  );
}
