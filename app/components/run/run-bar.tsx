import { CircleAlert, CircleCheck, Loader2, Maximize2, TriangleAlert, Wallet } from "lucide-react";
import { type ReactNode, useSyncExternalStore } from "react";
import { Link, useLocation } from "react-router";
import { useFormatFiat } from "~/context/currency-provider";
import { useActiveRun, useRun, useUnseenRun } from "~/context/run-provider";
import { runOutcome } from "~/lib/run-outcome";
import { runTotals, type StepTense, stepText } from "~/lib/run-totals";
import { getChainName } from "~/lib/tokens";
import type { ConsolidationState } from "~/lib/types";
import { isWalletAsking, subscribeToWallet } from "~/lib/wallet-request";
import { usedText } from "./run-layout";
import { paymentText } from "./run-payment";
import { hasAllArrived, resultTitle } from "./run-result";
import { receivedText } from "./run-summary";

/**
 * The minimized run, under the header of every page but its own: the one that is going on, or else this tab's last run
 * when it paused or ended out of sight, until its page is opened. After that, it is in History.
 */
export function RunBar() {
  const { pathname, search } = useLocation();
  const isItsPage = (id: string) =>
    pathname.replace(/\/+$/, "") === "/run" && new URLSearchParams(search).get("id") === id;
  const active = useActiveRun();
  const unseen = useUnseenRun(isItsPage);
  const id = (active ?? unseen)?.id;
  return id === undefined || isItsPage(id) ? null : <Bar id={id} />;
}

function Bar({ id }: { id: string }) {
  const { state, phase } = useRun(id);
  const formatFiat = useFormatFiat();
  const isAsking = useSyncExternalStore(subscribeToWallet, isWalletAsking, () => false);
  if (!state) return null;
  const { icon, title, detail } = contentOf(state, phase, isAsking, formatFiat);
  const isDone = phase === "done";
  const passed = state.plan.filter(({ status }) => status === "success" || status === "skipped").length;
  const share = isDone ? 1 : passed / Math.max(state.plan.length, 1);

  return (
    <div
      role="status"
      data-slot="run-bar"
      // Its height is also `--run-bar` in SeaPage. The header above it is 61 px on mobile and 73 px on desktop.
      className="sticky top-[61px] z-40 h-[61px] w-full shrink-0 bg-card text-card-foreground shadow-[0_6px_16px_rgba(18,4,38,0.12)] md:top-[73px] md:h-[55px] dark:shadow-[0_6px_16px_rgba(18,4,38,0.28)]"
    >
      <Link
        to={`/run?id=${encodeURIComponent(id)}`}
        className="block h-full px-4 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset sm:px-6 lg:px-8"
      >
        <span className="mx-auto flex h-full w-full max-w-7xl items-center gap-3 pb-[3px] [&>svg]:size-5 [&>svg]:shrink-0">
          {icon}
          <span className="flex min-w-0 flex-1 flex-col md:flex-row md:items-baseline md:gap-3">
            <span className="truncate text-sm font-semibold md:shrink-0 md:text-base">{title}</span>{" "}
            {detail && (
              <span className="truncate text-[13px] leading-[18px] text-muted-foreground md:text-sm">{detail}</span>
            )}
          </span>
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-pink-700 dark:text-pink-400">
            {isDone ? "View" : "Open"}
            <Maximize2 aria-hidden className="size-4" />
          </span>
        </span>
      </Link>
      <span aria-hidden className="absolute inset-x-0 bottom-0 h-[3px] bg-border">
        <span
          data-testid="run-bar-progress"
          className="block h-full bg-pink-500 transition-[width] motion-reduce:transition-none"
          style={{ width: `${share * 100}%` }}
        />
      </span>
    </div>
  );
}

interface Content {
  icon: ReactNode;
  title: string;
  detail?: ReactNode;
}

const warning = "text-yellow-700 dark:text-yellow-500";

function contentOf(
  state: ConsolidationState,
  phase: string,
  isAsking: boolean,
  formatFiat: (usd: number) => string,
): Content {
  if (phase === "done") {
    const isWhole = hasAllArrived(state);
    return {
      icon: isWhole ? (
        <CircleCheck aria-hidden className="text-green-700 dark:text-green-400" />
      ) : (
        <CircleAlert aria-hidden className={warning} />
      ),
      title: resultTitle(state),
      detail: isWhole ? `${receivedText(state, "did")} on ${getChainName(state.destinationToken.chainId)}` : undefined,
    };
  }
  if (phase === "running" || phase === "running-elsewhere") {
    // A wallet that asks something in this tab does so for the run of this tab.
    if (isAsking && phase === "running") {
      return {
        icon: <Wallet aria-hidden className={warning} />,
        title: "Confirm in your wallet",
        detail: stepLine(state, "will"),
      };
    }
    return {
      icon: <Loader2 aria-hidden className="animate-spin text-primary motion-reduce:animate-none" />,
      title:
        state.kind === "payment"
          ? `Sending ${paymentText(state)}`
          : `Consolidating ${usedText(state, runTotals(state).usedUsd, formatFiat)}`,
      detail: stepLine(state, "doing") ?? "Preparing the next step",
    };
  }
  const stopped = stepLine(state, "will");
  return {
    icon: <TriangleAlert aria-hidden className={warning} />,
    title: state.kind === "payment" ? "Payment paused" : "Consolidation paused",
    detail: stopped && <>Stopped at: {stopped}</>,
  };
}

/** The step that is going on or where it stopped. On mobile there is only room for what it does, not where. */
function stepLine(state: ConsolidationState, tense: StepTense): ReactNode {
  const step = state.plan.find(({ status }) => status === "executing" || status === "failed");
  const outcome = step && runOutcome(state).steps.get(step.id);
  if (!outcome) return undefined;
  const { what, where } = stepText(outcome, tense);
  return (
    <>
      {what} <span className="max-md:hidden">{where}</span>
    </>
  );
}
