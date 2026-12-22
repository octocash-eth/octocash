import { useState } from "react";
import { cn } from "~/lib/utils";
import { withViewTransition } from "~/lib/view-transition";

export type DashboardMode = "consolidate" | "payment";

interface ModeSwitchProps {
  mode: DashboardMode;
  onChange: (mode: DashboardMode) => void;
}

const MODES: [DashboardMode, string][] = [
  ["consolidate", "Consolidate"],
  ["payment", "Send exact amount"],
];

/**
 * Consolidate, or send an exact amount. Both forms are kept when switching. What is selected is one drop that flows to
 * the other side (see app.css), so this has to stay the same element in both modes.
 */
export function ModeSwitch({ mode, onChange }: ModeSwitchProps) {
  // The drop only wobbles after a click, not when the page opens.
  const [hasMoved, setHasMoved] = useState(false);

  const change = (value: DashboardMode) => {
    if (value === mode) return;
    withViewTransition(() => {
      setHasMoved(true);
      onChange(value);
    });
  };

  return (
    <fieldset
      aria-label="What do you want to do?"
      className="mode-switch relative grid min-w-0 grid-cols-2 gap-1 rounded-full bg-muted p-1 dark:bg-field dark:ring-1 dark:ring-border"
    >
      <span
        aria-hidden
        data-slot="mode-drop"
        data-side={mode === "consolidate" ? "left" : "right"}
        data-moved={hasMoved ? "" : undefined}
        className="mode-drop absolute inset-y-1 rounded-[20px] bg-drop"
      />
      {MODES.map(([value, label]) => {
        const isOn = mode === value;
        return (
          <button
            key={value}
            type="button"
            aria-pressed={isOn}
            onClick={() => change(value)}
            className={cn(
              "relative h-10 rounded-full px-1 text-sm font-medium whitespace-nowrap transition-colors duration-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:h-9",
              isOn ? "text-background dark:text-white" : "text-foreground hover:bg-background/70 dark:hover:bg-muted",
            )}
          >
            {label}
          </button>
        );
      })}
    </fieldset>
  );
}
