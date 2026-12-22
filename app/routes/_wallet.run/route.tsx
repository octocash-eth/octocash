import { ChevronLeft } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useAccount } from "wagmi";
import { ChangeDestination } from "~/components/run/change-destination";
import { withAmount } from "~/components/run/edit-amount";
import { homeOf, usedText, useOtherRun } from "~/components/run/run-layout";
import { RunMissing } from "~/components/run/run-missing";
import { type PaymentActions, paymentText } from "~/components/run/run-payment";
import { RunPaused, RunProgress } from "~/components/run/run-progress";
import { hasAllArrived, RunResult, resultTitle } from "~/components/run/run-result";
import { RunReview } from "~/components/run/run-review";
import { GasDeposit } from "~/components/run/run-steps";
import { type OctoScene, RunTitle } from "~/components/run/run-title";
import { RunSafeBar } from "~/components/run/safe-bar";
import { SeaMain, SeaPage } from "~/components/site/sea-page";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "~/components/ui/dialog";
import { useFormatFiat } from "~/context/currency-provider";
import { type RunView, useRun, useRunActions } from "~/context/run-provider";
import { ownDestination } from "~/context/tab-runs";
import { usePriceMap } from "~/context/token-price-provider";
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import { useIsHydrated } from "~/hooks/use-is-hydrated";
import { useLookedUp } from "~/hooks/use-looked-up";
import { withMore, withPaymentRaised } from "~/hooks/use-payment-form";
import { useRestoredDraft } from "~/hooks/use-restored-draft";
import { useSafeWait } from "~/hooks/use-safe-wait";
import { toAccountsRecord } from "~/lib/accounts";
import { snapshotPrices } from "~/lib/run-record";
import { runScope } from "~/lib/run-scope";
import { currentPhase, runTotals } from "~/lib/run-totals";
import { isOver, type SafeWait, safeRequestOf, waitTitle } from "~/lib/safe-wait";
import type { ConsolidationState, TransactionStep } from "~/lib/types";
import { generateMeta } from "~/utils/meta";

export function meta() {
  return generateMeta({
    title: "Consolidation",
    description: "Review a consolidation and follow it until it is done",
    url: "/run",
    noIndex: true,
  });
}

/** What the page shows of a run. Everything that only exists after the start is filled in for a draft. */
function useShownState({ state, request }: RunView): ConsolidationState | null {
  const { priceFor } = usePriceMap();
  const connected = useConnectedAddresses();
  if (request && !state?.prices) {
    // A plan is without the tokens that were set to 0, but their rows are needed to change that.
    const planned = state && { ...state, sourceTokens: request.sourceTokens };
    const plan: ConsolidationState = planned ?? {
      id: request.id,
      status: "planning",
      plan: [],
      currentStepIndex: 0,
      results: {},
      sourceTokens: request.sourceTokens,
      destinationToken: request.destinationToken,
      kind: request.kind,
      ...(request.payment ? { payment: request.payment } : {}),
      // Whose money it is, for the bar of a Safe and the way back.
      ...(request.accounts ? { accounts: toAccountsRecord(request.accounts) } : {}),
      createdAt: 0,
      updatedAt: 0,
    };
    return { ...plan, prices: snapshotPrices(plan, priceFor), ...ownDestination(request, connected) };
  }
  if (!state || state.destinationIsOwn !== undefined || state.destinationToken.railgunAddress) return state;
  // An older record doesn't say whose wallet it was. A connected one is the person's own; of another one we can't tell.
  const destination = state.destinationToken.walletAddress.toLowerCase();
  return connected.some((address) => address.toLowerCase() === destination)
    ? { ...state, destinationIsOwn: true }
    : state;
}

/** A draft that is still being planned has no accounts yet, but its request says whose money it is. */
const isOfSafe = ({ request }: RunView, state: ConsolidationState | null) =>
  (request?.scope ?? (state && runScope(state)))?.kind === "safe";

export default function RunPage() {
  const [searchParams] = useSearchParams();
  const isHydrated = useIsHydrated();
  const id = isHydrated ? searchParams.get("id") : null;
  const found = useRun(id);
  const restored = useRestoredDraft(id, found.phase);
  // Its wallets have to come back before it can be planned. To the person that is a part of planning.
  const view = useMemo<RunView>(
    () => (restored ? { ...found, phase: "planning", request: restored } : found),
    [found, restored],
  );
  const isLoading = !isHydrated || view.isChecking;
  const shown = useShownState(view);
  const ended = useMemo(
    () => (!isLoading && view.phase === "done" && shown ? [shown] : []),
    [isLoading, view.phase, shown],
  );
  const [lookedUp] = useLookedUp(ended);
  const state = lookedUp ?? shown;
  // A tab of an older version may still be busy with it: then the page asks for that first.
  const stopped = !isLoading && view.phase === "paused" && !view.mayRunInOlderTab ? state : null;
  const wait = useSafeWait(stopped);

  return (
    <SeaPage isInSafe={!isLoading && isOfSafe(view, state)}>
      {!isLoading && view.phase !== "missing" && (
        <RunSafeBar state={state} wait={wait} request={safeRequestOf(stopped)} />
      )}
      <SeaMain>
        {isLoading ? (
          // Only for a moment, so there is nothing to see.
          <p role="status" className="sr-only">
            Loading…
          </p>
        ) : (
          // A new page for every run, so that focus goes to its heading.
          <Run key={id} id={id ?? ""} view={view} state={state} wait={wait} isRestoring={restored !== null} />
        )}
      </SeaMain>
    </SeaPage>
  );
}

/** What had focus last, also when it was removed from the page since. Null once the person left it. */
function useLastFocused() {
  const last = useRef<Element | null>(null);
  useEffect(() => {
    const onFocus = ({ target }: FocusEvent) => {
      last.current = target as Element;
    };
    const onBlur = ({ target }: FocusEvent) =>
      // Some browsers also say this for an element that is being removed, so look right after that.
      queueMicrotask(() => {
        if (last.current === target && last.current?.isConnected && document.activeElement !== target)
          last.current = null;
      });
    document.addEventListener("focusin", onFocus);
    document.addEventListener("focusout", onBlur);
    return () => {
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("focusout", onBlur);
    };
  }, []);
  return last;
}

interface RunProps {
  id: string;
  view: RunView;
  /** As {@link useShownState} gives it. */
  state: ConsolidationState | null;
  wait: SafeWait | null;
  /** Its plan is asked for again as soon as the wallets are back. */
  isRestoring: boolean;
}

function Run({ id, view, state, wait, isRestoring }: RunProps) {
  const actions = useRunActions();
  const { start, resume, retry, askAgain, goOnAnyway, skip, replan } = actions;
  const { status: walletStatus } = useAccount();
  const otherRun = useOtherRun(id);
  const formatFiat = useFormatFiat();
  const home = homeOf(state);
  const { phase, request } = view;
  const isPayment = state?.payment !== undefined;
  const [deposits, setDeposits] = useState<TransactionStep[]>([]);
  const pending = useRef<((approved: boolean) => void) | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.current?.(false);
      pending.current = null;
    };
  }, []);
  const reviewDeposits = (steps: TransactionStep[]) =>
    new Promise<boolean>((resolve) => {
      if (!mounted.current || pending.current) return resolve(false);
      pending.current = resolve;
      setDeposits(steps);
    });
  const answer = (approved: boolean) => {
    pending.current?.(approved);
    pending.current = null;
    setDeposits([]);
  };
  const payment: PaymentActions = {
    addTopUp: (source) => void actions.addTopUp(id, source, reviewDeposits),
    keepMoney: () => void actions.keepMoney(id),
    sendAgain: () => void actions.sendPaymentAgain(id),
    confirmPaid: (hash) => actions.confirmPaid(id, hash),
    closeWithoutOutcome: () => void actions.closeWithoutOutcome(id),
    closeAsPaid: () => void actions.closeAsPaid(id),
  };

  const heading = useRef<HTMLHeadingElement>(null);
  // Also when the button that had focus went away with the phase.
  useEffect(() => {
    if (document.activeElement === null || document.activeElement === document.body) heading.current?.focus();
  }, [phase]);
  useEffect(() => heading.current?.focus(), []);
  const hadFocus = useLastFocused();
  const waitKind = wait?.kind;
  // While a request waits the page changes by itself, so focus only moves when it was on something that went away.
  useEffect(() => {
    if (hadFocus.current?.isConnected === false && document.activeElement === document.body) {
      heading.current?.focus({ preventScroll: true });
    }
  }, [waitKind]);

  const titled = (
    title: string,
    content: React.ReactNode,
    { now, scene }: { now?: string; scene?: OctoScene } = {},
  ) => (
    <>
      <p aria-live="polite" data-testid="run-announcement" className="sr-only">
        {now ? `${title}. ${now}.` : title}
      </p>
      <Link
        to={home.to}
        className="inline-flex items-center gap-1 text-sm font-medium text-pink-700 hover:underline dark:text-pink-300"
      >
        <ChevronLeft aria-hidden className="-ml-1 size-4" />
        {home.name}
      </Link>
      <RunTitle ref={heading} title={title} scene={scene} />
      {content}
      <Dialog
        open={deposits.length > 0}
        onOpenChange={(open) => {
          if (!open) answer(false);
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogTitle>Review additional gas</DialogTitle>
          <DialogDescription>Adding funds to this payment needs more gas.</DialogDescription>
          {state && deposits.map((step) => <GasDeposit key={step.id} step={step} state={state} />)}
          <DialogFooter>
            <Button variant="secondary" onClick={() => answer(false)}>
              Cancel
            </Button>
            <Button onClick={() => answer(true)}>Approve and continue</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );

  if (!state || phase === "missing") return titled("This plan is no longer open", <RunMissing />);

  const goingOn = isPayment
    ? `Sending ${paymentText(state)}`
    : `Consolidating ${usedText(state, runTotals(state).usedUsd, formatFiat)}`;

  switch (phase) {
    case "planning":
    case "plan-error":
    case "review":
      return titled(
        isPayment ? "Review payment" : "Review consolidation",
        <RunReview
          view={view}
          state={state}
          otherRun={otherRun}
          // It resolves when the run ends, and the view follows it.
          onStart={() => void start()}
          onReplan={replan}
          change={
            view.request?.kind === "consolidation" &&
            !view.isStarting &&
            !isRestoring && <ChangeDestination request={view.request} onChange={actions.openDraft} />
          }
          onChangeAmount={
            request?.kind === "consolidation" && !view.isStarting && !isRestoring
              ? (tokenId, amount) => actions.openDraft(withAmount(request, tokenId, amount))
              : undefined
          }
          onAddMore={(more, missing) => request && actions.openDraft(withMore(request, more, missing))}
          onRaise={(missing) =>
            actions.updateForm(view.request?.scope ?? runScope(state), (form) => withPaymentRaised(form, missing))
          }
        />,
        { scene: { state: "ready", text: "Check the steps and fees, then send Octo off." } },
      );
    case "running":
    case "running-elsewhere":
      return titled(
        goingOn,
        <RunProgress state={state} liveProgress={view.liveProgress} isElsewhere={phase === "running-elsewhere"} />,
        { now: currentPhase(state), scene: { state: "carrying", text: "Octo is carrying your tokens across." } },
      );
    case "paused":
      return titled(
        wait && !isOver(wait) ? goingOn : isPayment ? "Payment paused" : "Consolidation paused",
        <RunPaused
          state={state}
          missingSigners={view.missingSigners}
          canSkip={view.canSkip}
          startError={view.startError}
          isStarting={view.isStarting}
          isConnecting={walletStatus === "reconnecting"}
          mayRunInOlderTab={view.mayRunInOlderTab}
          otherRun={otherRun}
          onResume={() => void resume(id)}
          onRetry={() => void retry(id)}
          onAskAgain={(safeTxHash) => void askAgain(id, safeTxHash)}
          onGoOnAnyway={() => void goOnAnyway(id)}
          onForgetEarlier={() => void goOnAnyway(id, { forget: true })}
          onSkip={() => void skip(id)}
          payment={payment}
          wait={wait}
        />,
        {
          now: wait ? waitTitle(wait) : undefined,
          scene: {
            state: "stopped",
            text:
              wait && !isOver(wait)
                ? "Octo is waiting for the owners of this Safe."
                : "Octo is waiting. See below the steps.",
          },
        },
      );
    case "done":
      return titled(resultTitle(state), <RunResult state={state} />, {
        scene: hasAllArrived(state)
          ? { state: "arrived", text: isPayment ? "Your payment arrived." : "All in one place. Nice haul." }
          : { state: "stopped", text: "See below the steps." },
      });
  }
}
