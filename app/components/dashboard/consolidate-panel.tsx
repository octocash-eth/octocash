import { ChevronLeft } from "lucide-react";
import * as React from "react";
import { Link, useNavigate } from "react-router";
import type { Address } from "viem";
import { Button } from "~/components/ui/button";
import { useFormatFiat } from "~/context/currency-provider";
import { useActiveRun, usePausedRun, useRunActions } from "~/context/run-provider";
import type { PausedRun } from "~/context/run-store";
import type { ConsolidationForm } from "~/hooks/use-consolidation-form";
import type { AccountsMap } from "~/lib/accounts";
import { isRailgunAddress } from "~/lib/railgun";
import type { RunRequest } from "~/lib/run-record";
import { cn } from "~/lib/utils";
import { DestinationFields, RailgunBetaBox } from "./destination-fields";
import { OwnersMustSign } from "./owners-must-sign";
import { BottomBar } from "./selection-bar";

/** The dashboard's main button, 48 px high. It leaves room for its shadow, which a disabled button doesn't have. */
export const ACTION_BUTTON_CLASS =
  "h-12 w-[calc(100%-3px)] text-base font-semibold disabled:w-full disabled:border-neutral-400 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100 md:h-[46px] dark:disabled:border-input dark:disabled:bg-transparent dark:disabled:opacity-60";

interface PanelProps {
  form: ConsolidationForm;
  /** The Safe whose money it is; none for the connected wallets. */
  safe?: Address;
  accounts?: AccountsMap;
}

interface Reviewable {
  request: RunRequest | null;
  blockedReason: string | null;
  /** Makes the request again just before it is opened, from what is true then; null when it can't. */
  prepare?: () => Promise<RunRequest | null>;
  /** What Review says while `prepare` runs. */
  preparingLabel?: string;
}

/** "A consolidation has tokens to claim.", and whose it is when it isn't of the page's scope. */
function pausedText({ kind, scope }: PausedRun, safe: Address | undefined): string {
  const what = kind === "payment" ? "A payment" : "A consolidation";
  const isHere = scope.kind === "safe" ? scope.safe.toLowerCase() === safe?.toLowerCase() : safe === undefined;
  if (isHere) return `${what} has tokens to claim.`;
  if (scope.kind === "accounts") return `${what} from your wallets has tokens to claim.`;
  return `${what} from ${safe ? "another" : "a"} Safe has tokens to claim.`;
}

/** Review: opens the plan on its own page. It doesn't wait for anything there. `safe`: the page is that Safe's. */
export function useReview(form: Reviewable, safe?: Address) {
  const activeRun = useActiveRun();
  const pausedRun = usePausedRun();
  const { openDraft } = useRunActions();
  const navigate = useNavigate();
  const reasonId = React.useId();
  const [isPreparing, setIsPreparing] = React.useState(false);
  const latestRun = React.useRef(activeRun);
  latestRun.current = activeRun;
  const isEnabled = form.request !== null && activeRun === null && !isPreparing;
  const open = (request: RunRequest) => {
    openDraft(request);
    navigate(`/run?id=${encodeURIComponent(request.id)}`);
  };
  const review = () => {
    if (!form.request || activeRun || isPreparing) return;
    if (!form.prepare) {
      open(form.request);
      return;
    }
    setIsPreparing(true);
    form
      .prepare()
      .then((request) => {
        if (request && !latestRun.current) open(request);
      })
      .finally(() => setIsPreparing(false));
  };
  const reason = activeRun ? (
    <>
      {activeRun.kind === "payment" ? "A payment is running." : "Another consolidation is running."}{" "}
      <Link
        to={`/run?id=${encodeURIComponent(activeRun.id)}`}
        className="font-medium text-pink-700 underline-offset-4 hover:underline dark:text-pink-400"
      >
        View it
      </Link>
    </>
  ) : (
    <>
      {form.blockedReason}
      {form.blockedReason && pausedRun?.toClaim && " "}
      {/* It doesn't keep another from starting, but money that waits in a bridge shouldn't be forgotten. */}
      {pausedRun?.toClaim && (
        <>
          {pausedText(pausedRun, safe)}{" "}
          <Link
            to={`/run?id=${encodeURIComponent(pausedRun.id)}`}
            className="font-medium text-pink-700 underline-offset-4 hover:underline dark:text-pink-400"
          >
            View it
          </Link>
        </>
      )}
    </>
  );
  const label = isPreparing && form.preparingLabel ? form.preparingLabel : "Review";
  return { isEnabled, review, reason, reasonId, label };
}

export function ReviewButton({ review, isEnabled, reasonId, label }: ReturnType<typeof useReview>) {
  return (
    <Button
      className={ACTION_BUTTON_CLASS}
      disabled={!isEnabled}
      aria-describedby={isEnabled ? undefined : reasonId}
      onClick={review}
    >
      {label}
    </Button>
  );
}

export function Reason({ reason, reasonId, className }: ReturnType<typeof useReview> & { className?: string }) {
  // Always there, so that a new reason is announced.
  return (
    <p id={reasonId} aria-live="polite" className={cn("text-sm text-muted-foreground empty:mt-0", className)}>
      {reason}
    </p>
  );
}

function SelectedValue({ usd, className }: { usd: number; className?: string }) {
  const formatFiat = useFormatFiat();
  return (
    <div className={cn("flex items-baseline justify-between gap-3 text-sm", className)}>
      <span className="text-muted-foreground">Selected</span>
      <span className="font-semibold tabular-nums">{formatFiat(usd)}</span>
    </div>
  );
}

/** The networks where the plan of this form does something for certain. */
const chainsOf = ({ planned, destination }: ConsolidationForm): number[] => [
  ...planned.filter(({ amount }) => amount > 0n).map(({ chainId }) => chainId),
  ...(destination.chainId === undefined ? [] : [destination.chainId]),
];

/**
 * Where the selection goes, in the sidebar: wallet, chain, token, the value of the amounts on the cards, and Review.
 * No estimate of what arrives: real quotes only exist on the review page.
 */
export function ConsolidatePanel({ form, safe, accounts }: PanelProps) {
  const review = useReview(form, safe);
  return (
    <div className="mt-4 border-t border-border/60 pt-4">
      <DestinationFields
        value={form.destination}
        onChange={form.setDestination}
        betaAccepted={form.betaAccepted}
        onBetaAcceptedChange={form.setBetaAccepted}
        accounts={accounts}
        allowedChainIds={form.allowedChainIds}
        note={form.destinationNote}
        isSafeLoading={form.isSafeLoading}
        thisSafe={safe}
        hideBeta
      />
      <SelectedValue usd={form.selectedUsd} className="mt-5 border-t border-border/60 pt-4" />
      <OwnersMustSign safe={safe} accounts={accounts} chainIds={chainsOf(form)} className="mt-4" />
      {/* On a low screen the sidebar scrolls, and Review stays in view at its bottom, above the support button, with
          what it waits for. */}
      <div data-slot="review-bar" className="sticky bottom-14 z-10 -mx-5 lg:bottom-0 mt-4 space-y-3 bg-card px-5 pt-1">
        {isRailgunAddress(form.destination.walletAddress) && (
          <RailgunBetaBox checked={form.betaAccepted} onCheckedChange={form.setBetaAccepted} />
        )}
        <ReviewButton {...review} />
        <Reason {...review} />
      </div>
    </div>
  );
}

/** On mobile, the step after the tokens. Dashboard state, not a page: its back link returns with everything kept. */
export function DestinationStep({ form, safe, accounts, onBack }: PanelProps & { onBack: () => void }) {
  const review = useReview(form, safe);
  const formatFiat = useFormatFiat();
  const headingRef = React.useRef<HTMLHeadingElement>(null);
  React.useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    // Room for the bar.
    <div>
      <Button
        variant="link"
        onClick={onBack}
        className="-ml-1 h-9 gap-1 px-1 text-sm font-medium text-pink-700 dark:text-pink-400"
      >
        <ChevronLeft className="size-4" aria-hidden="true" />
        Tokens
      </Button>
      <h2 ref={headingRef} tabIndex={-1} className="mt-1 mb-5 text-2xl font-bold outline-none">
        Where should it go?
      </h2>
      <DestinationFields
        value={form.destination}
        onChange={form.setDestination}
        betaAccepted={form.betaAccepted}
        onBetaAcceptedChange={form.setBetaAccepted}
        accounts={accounts}
        allowedChainIds={form.allowedChainIds}
        note={form.destinationNote}
        isSafeLoading={form.isSafeLoading}
        thisSafe={safe}
      />
      <OwnersMustSign safe={safe} accounts={accounts} chainIds={chainsOf(form)} className="mt-5" />
      <Reason {...review} className="mt-5" />
      <BottomBar label="Review" action={<ReviewButton {...review} />}>
        <span className="flex-1 text-sm text-muted-foreground">Selected</span>
        <span className="text-xl font-bold tabular-nums">{formatFiat(form.selectedUsd)}</span>
      </BottomBar>
    </div>
  );
}
