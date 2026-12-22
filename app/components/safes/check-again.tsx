import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "~/lib/utils";

interface CheckAgainProps {
  isChecking: boolean;
  onClick: () => void;
  children?: ReactNode;
  className?: string;
}

/** Some network didn't answer, so something can be missing. Announcing it is up to the page. */
export function CheckAgain({
  isChecking,
  onClick,
  children = "We couldn't check every network.",
  className,
}: CheckAgainProps) {
  return (
    <div className={cn("flex items-start gap-2 text-sm", className)}>
      <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-pink-700 dark:text-pink-400" />
      <p>
        {children}{" "}
        <button
          type="button"
          // Not `disabled`: that would take the focus away.
          aria-disabled={isChecking}
          onClick={() => !isChecking && onClick()}
          className="relative cursor-pointer font-medium text-pink-700 underline underline-offset-4 after:absolute after:-inset-x-2 after:-inset-y-3 aria-disabled:cursor-default aria-disabled:opacity-50 dark:text-pink-400"
        >
          Try again.
        </button>
      </p>
    </div>
  );
}
