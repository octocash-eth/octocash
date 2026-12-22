import { ChevronDown, CircleCheck, Clock, Trash2 } from "lucide-react";
import { lazy, type ReactNode, Suspense, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { AddressLink } from "~/components/address/address-link";
import { ChainIcon } from "~/components/chain/chain-icon";
import { CopyLinkButton } from "~/components/run/copy-link-button";
import { receivedText } from "~/components/run/run-summary";
import { TokenIcon } from "~/components/token";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Pill } from "~/components/ui/pill";
import { Skeleton } from "~/components/ui/skeleton";
import { SolidArrow } from "~/components/ui/solid-arrow";
import { useFormatFiat } from "~/context/currency-provider";
import { useActiveRun } from "~/context/run-provider";
import type { NoRoom } from "~/lib/earlier-sends";
import { type HistoryEntry, type HistoryStatus, STATUS_LABELS } from "~/lib/history-entry";
import { formatExactAmount } from "~/lib/payment";
import { currentRunLock } from "~/lib/run-lock";
import { tokenText, usdValue } from "~/lib/run-totals";
import { isOver } from "~/lib/safe-wait";
import { getChainName, getTokenIconUrl, getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { cn, dateText } from "~/lib/utils";
import { EntryBoundary } from "./entry-boundary";

// The amounts and steps need more code than the list, so it loads when a card opens.
const HistoryDetails = lazy(() => import("./history-details").then((m) => ({ default: m.HistoryDetails })));

const SHOWN_SOURCES = 2;
const SHOWN_ICONS = 3;

/** The colors of the label, and of the line it is in. */
const STATUS_COLORS: Record<Exclude<HistoryStatus, "completed">, { label: string; line: string }> = {
  running: {
    label: "bg-blue-100 text-blue-700 dark:bg-blue-400/20 dark:text-blue-200",
    line: "bg-blue-50 dark:bg-blue-400/5",
  },
  "ready-to-continue": {
    label: "bg-green-100 text-green-800 dark:bg-green-400/20 dark:text-green-200",
    line: "bg-green-50 dark:bg-green-400/5",
  },
  "waiting-signatures": {
    label: "bg-purple-100 text-purple-800 dark:bg-purple-400/25 dark:text-purple-100",
    line: "bg-purple-50 dark:bg-purple-400/10",
  },
  paused: {
    label: "bg-orange-100 text-orange-800 dark:bg-orange-400/20 dark:text-orange-200",
    line: "bg-orange-50 dark:bg-orange-400/5",
  },
  partial: {
    label: "bg-yellow-200 text-yellow-900 dark:bg-yellow-500/20 dark:text-yellow-200",
    line: "bg-yellow-50 dark:bg-yellow-500/5",
  },
  unsure: {
    label: "bg-yellow-200 text-yellow-900 dark:bg-yellow-500/20 dark:text-yellow-200",
    line: "bg-yellow-50 dark:bg-yellow-500/5",
  },
  "not-sent": {
    label: "bg-neutral-200 text-neutral-600 dark:bg-white/15 dark:text-neutral-100",
    line: "bg-neutral-50 dark:bg-white/5",
  },
};

const STATUS_ICONS: Partial<Record<HistoryStatus, typeof Clock>> = {
  "ready-to-continue": CircleCheck,
  "waiting-signatures": Clock,
};

const count = (amount: number, one: string) => `${amount} ${one}${amount === 1 ? "" : "s"}`;

/** What arrived or will, in the words of the run page. Of a payment that wasn't sent: what they would have got. */
function resultText({ status, state, result, resultIsActual }: HistoryEntry): string {
  if (status === "not-sent" && state.payment) {
    return `${formatExactAmount(state.payment.amount, result.decimals)} ${result.symbol}`;
  }
  return receivedText(state, resultIsActual ? "did" : "will");
}

/** What the result is worth, or else what went in. Only what really arrived is `isFinal`. */
function valueText(
  entry: HistoryEntry,
  formatFiat: (usd: number) => string,
): { text: string; isFinal: boolean } | null {
  const { state, status, totals, result, resultIsActual, kind, hasValues } = entry;
  if (!hasValues) return null;
  const resultUsd =
    status === "not-sent" && state.payment
      ? usdValue(state, { ...result, amount: state.payment.amount })
      : totals.receivedUsd;
  if (resultUsd !== undefined) {
    const isEstimate = !resultIsActual && kind === "consolidation";
    return {
      text: `${isEstimate ? "~" : ""}${formatFiat(resultUsd)}`,
      isFinal: resultIsActual && status !== "not-sent",
    };
  }
  return totals.usedUsd === undefined ? null : { text: `${formatFiat(totals.usedUsd)} used`, isFinal: false };
}

interface HistoryCardProps {
  entry: HistoryEntry;
  /** The Safe of the page, which the card calls "This Safe". */
  safe?: string;
  isOpen: boolean;
  onToggle: () => void;
  /** Null when it is gone. */
  onDelete: () => NoRoom | null;
  /** After the question closed and gave up the focus, which then has to go somewhere else. */
  onDeleted: () => void;
}

/** One run. Closed it says what went in and out, its value and the date; open also how. */
export function HistoryCard({ entry, safe, isOpen, onToggle, onDelete, onDeleted }: HistoryCardProps) {
  const formatFiat = useFormatFiat();
  const detailsId = useId();
  const toggleId = useId();
  const { kind, status, sources, result, recipient, finishedAt } = entry;
  const date = dateText(finishedAt);
  const value = valueText(entry, formatFiat);
  const output = resultText(entry);
  const deleteRun = <DeleteRun entry={entry} onDelete={onDelete} onDeleted={onDeleted} />;

  return (
    <article
      aria-label={`${kind === "payment" ? "Payment" : "Consolidation"}, ${date}`}
      className={cn(
        "overflow-hidden rounded-xl border border-secondary/30 bg-card text-card-foreground shadow-sm transition-colors hover:border-secondary/60",
        isOpen && "border-secondary/60",
      )}
    >
      {/* One column on narrow screens, with the date first; from lg on one row, with the date below the value. */}
      <div className="relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-5 px-4 py-3.5 lg:grid-cols-[minmax(0,1.15fr)_auto_minmax(0,1fr)_190px_auto] lg:py-4 lg:pr-5 lg:pl-5">
        <div className="flex min-w-0 items-center gap-4 max-lg:col-span-2 max-lg:row-start-2 max-lg:mt-2 lg:row-span-2">
          {sources.length > 0 && (
            // The left one on top: the chain is in the bottom right corner, where the next one would cover it.
            <span aria-hidden className="isolate flex shrink-0 -space-x-2">
              {sources.slice(0, SHOWN_ICONS).map((token, index) => (
                <span key={getTokenId(token)} className="relative" style={{ zIndex: SHOWN_ICONS - index }}>
                  <TokenOnChain token={token} />
                </span>
              ))}
            </span>
          )}
          <div className="min-w-0">
            <p className="leading-6 font-semibold">
              <Sources tokens={sources} toggleId={toggleId} />
            </p>
            <div className="flex flex-wrap items-center gap-x-1.5 text-[13px] leading-5 text-muted-foreground">
              <SourcePlace entry={entry} safe={safe} />
            </div>
          </div>
        </div>

        <span className="flex w-8 justify-center text-primary max-lg:col-span-2 max-lg:row-start-3 max-lg:py-1.5 lg:row-span-2 lg:w-5">
          <SolidArrow label="to" className="size-4 max-lg:rotate-90 lg:size-5" />
        </span>

        <div className="flex min-w-0 items-center gap-3 max-lg:col-span-2 max-lg:row-start-4 lg:row-span-2">
          <span aria-hidden className="shrink-0">
            <TokenOnChain token={result} />
          </span>
          <div className="min-w-0">
            <p className="flex leading-6 font-semibold">
              <CutText toggleId={toggleId}>{output}</CutText>
            </p>
            <div className="flex flex-wrap items-center gap-x-1.5 text-[13px] leading-5 text-muted-foreground">
              <Place chainId={result.chainId} address={recipient} safe={safe} />
              {entry.owner === "external" && <Pill>External</Pill>}
            </div>
          </div>
        </div>

        <div className="flex items-baseline justify-between gap-3 tabular-nums max-lg:col-span-2 max-lg:row-start-5 max-lg:mt-3 max-lg:border-t max-lg:border-border/60 max-lg:pt-2.5 lg:justify-end lg:self-end">
          <span className="text-[13px] text-muted-foreground lg:sr-only">Value</span>
          {value ? (
            <span className={cn("text-lg leading-[26px] font-bold", !value.isFinal && "text-muted-foreground")}>
              {value.text}
            </span>
          ) : (
            <span className="text-[13px] leading-[26px] text-muted-foreground">Value not saved</span>
          )}
        </div>

        <p className="flex items-center gap-1.5 text-[13px] leading-5 whitespace-nowrap text-muted-foreground max-lg:row-start-1 lg:col-start-4 lg:row-start-2 lg:justify-end lg:self-start">
          {status === "completed" && (
            <CircleCheck role="img" aria-label="Completed" className="size-3.5 text-green-700 dark:text-green-500" />
          )}
          {kind === "payment" && <span className="font-semibold text-foreground">Payment</span>}
          <time dateTime={new Date(finishedAt).toISOString()}>{date}</time>
        </p>

        <ChevronDown
          aria-hidden
          className={cn(
            "size-[18px] transition-transform max-lg:col-start-2 max-lg:row-start-1 lg:col-start-5 lg:row-span-2 lg:row-start-1",
            isOpen && "rotate-180",
          )}
        />

        {/* Over all of the above but the names, and beside everything in the card that is a button or a link itself. */}
        <button
          id={toggleId}
          type="button"
          aria-label={`Details of ${kind}, ${date}`}
          aria-expanded={isOpen}
          aria-controls={isOpen ? detailsId : undefined}
          onClick={onToggle}
          className="absolute inset-0 cursor-pointer rounded-xl outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset"
        />
      </div>

      {status !== "completed" && <StatusLine entry={entry} status={status} />}

      {isOpen && (
        <div id={detailsId}>
          {/* Offline, or in an old tab after a deploy, they can't be loaded. The run can still be finished then. */}
          <EntryBoundary entry={entry} fallback={<DetailsFailed>{deleteRun}</DetailsFailed>}>
            <Suspense fallback={<DetailsSkeleton />}>
              <HistoryDetails entry={entry}>{deleteRun}</HistoryDetails>
            </Suspense>
          </EntryBoundary>
        </div>
      )}
    </article>
  );
}

/**
 * Anyone can name a token, so a long name is cut. It lies above the card's toggle, or the mouse could never show all of
 * it; as the toggle's label, a click on it still opens the card.
 */
function CutText({ toggleId, className, children }: { toggleId: string; className?: string; children: string }) {
  return (
    <label htmlFor={toggleId} title={children} className={cn("relative z-10 cursor-pointer truncate", className)}>
      {children}
    </label>
  );
}

/** The first tokens that went in, and how many more there are. */
function Sources({ tokens, toggleId }: { tokens: TokenAmount[]; toggleId: string }) {
  const more = tokens.length - SHOWN_SOURCES;
  return (
    <>
      {tokens.slice(0, SHOWN_SOURCES).map((token, index) => (
        <span key={getTokenId(token)}>
          {index > 0 && " + "}
          <CutText toggleId={toggleId} className="inline-block max-w-[min(100%,26ch)] align-bottom">
            {tokenText(token, 2)}
          </CutText>
        </span>
      ))}
      {more > 0 && <span className="whitespace-nowrap"> + {more} more</span>}
      {tokens.length === 0 && "No tokens"}
    </>
  );
}

/** The chain and wallet it came from, or how many of them. */
function SourcePlace({ entry: { chainIds, wallets }, safe }: { entry: HistoryEntry; safe?: string }) {
  if (chainIds.length === 0) return null;
  if (chainIds.length === 1 && wallets.length === 1) {
    return <Place chainId={chainIds[0]} address={wallets[0]} safe={safe} />;
  }
  // In a Safe it is always the same one.
  if (safe) return <span>From {count(chainIds.length, "chain")}</span>;
  return (
    <span>
      From {count(chainIds.length, "chain")}, {count(wallets.length, "wallet")}
    </span>
  );
}

function Place({ chainId, address, safe }: { chainId: number; address: string; safe?: string }) {
  const isThisSafe = safe !== undefined && safe.toLowerCase() === address.toLowerCase();
  return (
    <>
      <span>{getChainName(chainId)}</span> <span aria-hidden>·</span>{" "}
      {isThisSafe ? (
        <span>This Safe</span>
      ) : (
        // Above the card's toggle, or a click would open the card.
        <AddressLink address={address} chainId={chainId} avatarClassName="size-3.5" className="relative z-10" />
      )}
    </>
  );
}

function TokenOnChain({ token }: { token: TokenAmount }) {
  return (
    <span className="relative block rounded-full bg-card ring-2 ring-card">
      <TokenIcon
        token={token.symbol}
        iconUrl={getTokenIconUrl(token.chainId, token.token)}
        size="small"
        className="size-8"
      />
      <ChainIcon
        chain={getChainName(token.chainId)}
        className="absolute -right-0.5 -bottom-0.5 size-3.5 bg-card ring-2 ring-card"
      />
    </span>
  );
}

/** What stopped or is going on, and the one thing to do about it. */
function StatusLine({ entry, status }: { entry: HistoryEntry; status: Exclude<HistoryStatus, "completed"> }) {
  const lineId = useId();
  const isActive = useActiveRun()?.id === entry.id;
  const action =
    isActive || status === "running"
      ? "View"
      : !entry.isUnfinished
        ? null
        : entry.wait
          ? status === "ready-to-continue"
            ? "Continue"
            : "View"
          : entry.kind === "payment"
            ? "Finish payment"
            : "Resume";
  const Icon = STATUS_ICONS[status];
  const signLink = !isActive && entry.wait?.kind === "waiting" ? entry.wait.link : undefined;
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2.5 border-t border-border px-4 py-3 lg:px-5",
        STATUS_COLORS[status].line,
      )}
    >
      <span
        className={cn(
          "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold",
          STATUS_COLORS[status].label,
        )}
      >
        {Icon && <Icon aria-hidden className="size-3.5" />}
        {STATUS_LABELS[status]}
      </span>
      <p id={lineId} className="min-w-0 flex-1 text-sm wrap-anywhere max-lg:basis-full">
        {entry.statusLine}
      </p>
      {signLink && (
        <CopyLinkButton
          url={signLink}
          label="Copy link to sign"
          copiedLabel="Link copied"
          // The button's shadow is outside its box.
          className="px-5 max-lg:h-11 max-lg:w-[calc(100%-3px)] lg:mb-[3px]"
        />
      )}
      {action && (
        <Button
          asChild
          variant={action === "View" ? "outline" : "default"}
          // The button's shadow is outside its box.
          className="px-5 max-lg:h-11 max-lg:w-[calc(100%-3px)] lg:mb-[3px]"
        >
          <Link to={`/run?id=${encodeURIComponent(entry.id)}`} aria-describedby={lineId}>
            {action}
          </Link>
        </Button>
      )}
    </div>
  );
}

/** In place of a card that can't be drawn. It can still be deleted. */
export function BrokenCard({ entry, onDelete, onDeleted }: Pick<HistoryCardProps, "entry" | "onDelete" | "onDeleted">) {
  return (
    <article
      aria-label="Record that can't be shown"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-card-foreground shadow-sm lg:px-5"
    >
      <p className="text-sm text-muted-foreground">This record can't be shown.</p>
      <DeleteRun entry={entry} onDelete={onDelete} onDeleted={onDeleted} />
    </article>
  );
}

/** Asks first. A run in progress stays, also when it started while the question was open. */
function DeleteRun({ entry, onDelete, onDeleted }: Pick<HistoryCardProps, "entry" | "onDelete" | "onDeleted">) {
  const deleteButton = useRef<HTMLButtonElement>(null);
  const isDeleted = useRef(false);
  const [isAsking, setIsAsking] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const activeId = useActiveRun()?.id;
  const isInSafe =
    entry.wait !== null && !["executed", "not-in-queue"].includes(entry.wait.kind) && !isOver(entry.wait);
  const isInProgress = activeId === entry.id || entry.status === "running";

  const confirm = async () => {
    // Another tab may have started it, and this one only hears of it after a while.
    const lock = await currentRunLock();
    const runId = lock.id ?? activeId;
    if (lock.held && (runId === undefined || runId === entry.id)) {
      setRefusal(runId === undefined ? UNKNOWN_RUN : IN_PROGRESS);
      return;
    }
    isDeleted.current = true;
    const noRoom = onDelete();
    if (!noRoom) return;
    isDeleted.current = false;
    setRefusal(NO_ROOM[noRoom]);
  };

  let action: ReactNode = (
    <Button
      ref={deleteButton}
      variant="ghost"
      onClick={() => {
        setRefusal(null);
        setIsAsking(true);
      }}
      className="px-3 text-destructive hover:bg-destructive/10 hover:text-destructive max-md:h-11 dark:hover:bg-destructive/20 dark:hover:text-red-300"
    >
      <Trash2 />
      Delete
    </Button>
  );
  if (isInProgress) action = <p className="text-xs text-muted-foreground">{IN_PROGRESS}</p>;

  const message = isInProgress ? IN_PROGRESS : refusal;
  return (
    <>
      {action}
      <Dialog open={isAsking} onOpenChange={setIsAsking}>
        <DialogContent
          showCloseButton={false}
          // Until now the question held the focus, and nothing else could take it.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (isDeleted.current) onDeleted();
            else deleteButton.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Delete {entry.kind}?</DialogTitle>
            <DialogDescription>
              This will permanently delete this {entry.kind} from your history. This can't be undone.
              {entry.isUnfinished && " You won't be able to finish it."}
              {isInSafe && " The request stays in the Safe, where the owners can still execute it."}
            </DialogDescription>
          </DialogHeader>
          {message && (
            <p role="alert" className="text-sm font-medium">
              {message}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" className="max-md:h-11" onClick={() => setIsAsking(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="max-md:h-11"
              disabled={message === IN_PROGRESS}
              onClick={() => void confirm()}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const IN_PROGRESS = "A run in progress can't be deleted.";
/** Another tab runs something, but couldn't save what: it may be any of them. */
export const UNKNOWN_RUN = "A run is in progress. Try again when it's done.";
/** What a run sent is kept when it is deleted, and that needs a little room. */
const NOT_DELETED = "This run wasn't deleted. Your browser's storage is full, so we can't remember what it sent";
const NO_ROOM: Record<NoRoom, string> = {
  "delete-finished": `${NOT_DELETED}. Delete a finished run first, then try again.`,
  "delete-other": `${NOT_DELETED}. Delete another run first, then try again.`,
  "nothing-to-delete": `${NOT_DELETED}, and that may still go through.`,
};

function DetailsFailed({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/30 p-4 lg:px-5">
      <p role="alert" className="text-sm text-muted-foreground">
        The details couldn't be loaded. Reload the page to try again.
      </p>
      {children}
    </div>
  );
}

function DetailsSkeleton() {
  return (
    <div className="space-y-6 border-t border-border bg-muted/30 p-4 lg:p-5">
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
}
