import type { ReactNode } from "react";
import { cn } from "~/lib/utils";

const TONES = {
  neutral: "bg-violet-50 text-violet-500 dark:bg-violet-400 dark:text-white",
  warning: "bg-yellow-200 text-yellow-900 dark:bg-yellow-500/20 dark:text-yellow-200",
};

/** A word about what it stands next to, such as "External". `warning` is for what didn't go as planned. */
export function Pill({ tone = "neutral", children }: { tone?: keyof typeof TONES; children: ReactNode }) {
  return (
    <span className={cn("rounded-md px-1.5 py-px text-xs font-semibold whitespace-nowrap", TONES[tone])}>
      {children}
    </span>
  );
}
