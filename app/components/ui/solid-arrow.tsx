import { cn } from "~/lib/utils";

/** The arrow between two places, from → to. Screen readers hear `label`; without one it is decoration. */
export function SolidArrow({ className, label }: { className?: string; label?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={cn("inline-block size-3 shrink-0", className)}
      role="img"
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <path d="M4 4.5 21 12 4 19.5 7.5 12z" />
    </svg>
  );
}
