import { Info, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useActiveRun } from "~/context/run-provider";
import { SAFES_ENABLED } from "~/data/features";
import { runScope } from "~/lib/run-scope";
import type { ConsolidationState } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";

/**
 * The steps and below them what needs attention, with the summary beside them. When there is no room the summary goes
 * first. On mobile the support button floats on the right, so the values keep clear of it, unless a bar at the bottom
 * holds that button.
 */
export function RunLayout({
  children,
  steps,
  aside,
  hasBottomBar = false,
}: {
  /** What needs attention, below the steps. Without steps it is first. */
  children?: ReactNode;
  steps?: ReactNode;
  aside: ReactNode;
  hasBottomBar?: boolean;
}) {
  return (
    <div
      data-slot="run-layout"
      className={cn(
        "grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_368px]",
        !hasBottomBar && "max-md:pr-10",
      )}
    >
      <div className="contents lg:block lg:min-w-0 lg:space-y-6">
        {steps && <div className="min-w-0 max-lg:order-2">{steps}</div>}
        <div className={cn("min-w-0 space-y-6 empty:hidden", steps && "max-lg:order-3")}>{children}</div>
      </div>
      <aside aria-label="Summary and next step" className="space-y-4 max-lg:order-1">
        {aside}
      </aside>
    </div>
  );
}

/** The page of a Safe. */
export const safePage = (safe: string) => `/safe?address=${safe}`;

/** The History of a Safe. */
export const safeHistory = (safe: string) => `${safePage(safe)}&tab=history`;

/** Where a run was made, where the person goes back to, and the History it is in. */
export function homeOf(state: ConsolidationState | null): { to: string; name: string; back: string; history: string } {
  const scope = state && runScope(state);
  // With Safes off, a Safe has no page of its own.
  if (SAFES_ENABLED && scope?.kind === "safe") {
    return { to: safePage(scope.safe), name: "This Safe", back: "Back to this Safe", history: safeHistory(scope.safe) };
  }
  return { to: "/dashboard", name: "Dashboard", back: "Back to dashboard", history: "/history" };
}

export function InfoCard({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex gap-2.5 rounded-xl border border-border bg-card px-4 py-3.5 text-sm leading-5 text-muted-foreground">
      <Info aria-hidden className="mt-0.5 size-4 shrink-0 text-pink-700 dark:text-pink-400" />
      <div className="min-w-0 flex-1">
        <p>{children}</p>
        {action && <div className="mt-3">{action}</div>}
      </div>
    </div>
  );
}

/** Another run than this one that is going on. */
export function useOtherRun(id: string): { id: string } | null {
  const active = useActiveRun();
  return active && active.id !== id ? active : null;
}

interface ObstaclesProps {
  otherRun: { id: string } | null;
  missingSigners: string[];
  /** What the missing wallets are needed for. */
  neededTo?: string;
  startError: string | null;
  /** The History the run is in. */
  history?: string;
}

/** Makes "History" in "… in History" a link to it: to the History of `to`, a Safe's for a run of a Safe. */
export function withHistoryLink(text: string, to = "/history"): ReactNode {
  const at = text.indexOf("in History");
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}in{" "}
      <Link to={to} className="font-medium underline underline-offset-4">
        History
      </Link>
      {text.slice(at + "in History".length)}
    </>
  );
}

/** Why it can't start or go on. */
export function Obstacles({ otherRun, missingSigners, neededTo = "continue", startError, history }: ObstaclesProps) {
  // The link already says it.
  const error = otherRun && startError?.startsWith("Another consolidation is running") ? null : startError;
  return (
    <>
      {error && (
        <p role="alert" className="flex gap-2 text-sm font-medium">
          <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-yellow-900 dark:text-yellow-500" />
          <span className="min-w-0 wrap-break-word">{withHistoryLink(error, history)}</span>
        </p>
      )}
      {otherRun && (
        <p className="text-sm">
          Another consolidation is running.{" "}
          <Link
            to={`/run?id=${encodeURIComponent(otherRun.id)}`}
            className="text-pink-700 underline underline-offset-4 dark:text-pink-400"
          >
            View it
          </Link>
        </p>
      )}
      {missingSigners.length > 0 && (
        <p className="text-sm font-medium">
          Connect {new Intl.ListFormat("en").format(missingSigners.map(formatAddress))} to {neededTo}.
        </p>
      )}
    </>
  );
}

/** "$5,276.42", or how many tokens when a price isn't known. */
export function usedText(state: ConsolidationState, usedUsd: number | undefined, formatFiat: (usd: number) => string) {
  if (usedUsd !== undefined) return formatFiat(usedUsd);
  return state.sourceTokens.length === 1 ? "1 token" : `${state.sourceTokens.length} tokens`;
}
