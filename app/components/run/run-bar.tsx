import { CirclePause, Loader2 } from "lucide-react";
import { Link, useLocation } from "react-router";
import { buttonVariants } from "~/components/ui/button";
import { useActiveRun, usePausedRun } from "~/context/run-provider";
import { cn } from "~/lib/utils";

type Kind = "consolidation" | "payment";

const TEXT: Record<Kind, { running: string; paused: string }> = {
  consolidation: { running: "Consolidating…", paused: "Consolidation paused ·" },
  payment: { running: "Sending…", paused: "Payment paused ·" },
};

/**
 * Links to the run that is going on, or else to this tab's last run while it is paused, on every app page but the page
 * of that run itself.
 */
export function RunBar() {
  const active = useActiveRun();
  const paused = usePausedRun();
  const run = active ? { ...active, isPaused: false } : paused && { ...paused, isPaused: true };
  return run && <Bar {...run} />;
}

function Bar({ id, kind, isPaused }: { id: string; kind: Kind; isPaused: boolean }) {
  const { pathname, search } = useLocation();
  const isItsPage = pathname.replace(/\/+$/, "") === "/run" && new URLSearchParams(search).get("id") === id;
  if (isItsPage) return null;

  return (
    <div
      role="status"
      data-slot="run-bar"
      // On the left, because the support button is on the right. On mobile above the dashboard's selection bar (125 px)
      // and the review page's action bar.
      className="fixed bottom-4 left-4 z-40 flex h-12 items-center gap-2 rounded-full border border-border bg-card px-4 text-sm text-card-foreground shadow-lg md:h-10 max-md:[body:has([data-slot=selection-bar])_&]:bottom-[calc(125px+0.5rem)] max-md:[body:has([data-slot=run-action-bar])_&]:bottom-[calc(var(--run-action-bar,125px)+0.5rem)]"
    >
      {isPaused ? (
        <CirclePause aria-hidden className="size-4 text-yellow-700 dark:text-yellow-500" />
      ) : (
        <Loader2 aria-hidden className="size-4 animate-spin text-primary" />
      )}
      <p>
        {isPaused ? TEXT[kind].paused : TEXT[kind].running}{" "}
        <Link
          to={`/run?id=${encodeURIComponent(id)}`}
          className={cn(buttonVariants({ variant: "link" }), "h-auto p-0 underline underline-offset-4")}
        >
          View
        </Link>
      </p>
    </div>
  );
}
