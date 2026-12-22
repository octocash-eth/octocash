import { Ellipsis, Inbox, Trash2 } from "lucide-react";
import { type RefObject, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { UNKNOWN_RUN } from "~/components/history/history-card";
import { HistoryList } from "~/components/history/history-list";
import { HistorySearch } from "~/components/history/history-search";
import { ActiveFilters, HistoryFiltersButton, hasFilters } from "~/components/history/history-toolbar";
import { seaTitle } from "~/components/site/sea-page";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { useActiveRun } from "~/context/run-provider";
import { SAFES_ENABLED } from "~/data/features";
import { useConsolidationRecords } from "~/hooks/use-consolidation-records";
import { useHistoryEntries } from "~/hooks/use-history-entries";
import { useLookedUpEntries } from "~/hooks/use-looked-up";
import type { HistoryEntry } from "~/lib/history-entry";
import { filterHistory, NO_FILTERS } from "~/lib/history-filter";
import { currentRunLock } from "~/lib/run-lock";
import { type RunScope, runScope, scopeKey } from "~/lib/run-scope";
import { safeTodos } from "~/lib/safe-todo";
import type { ConsolidationState } from "~/lib/types";
import { cn } from "~/lib/utils";

/** Whose a saved run is. One that can't even say that belongs to the accounts, where it can at least be deleted. */
function scopeKeyOf(state: ConsolidationState): string {
  try {
    return scopeKey(runScope(state));
  } catch {
    return "accounts";
  }
}

/** With Safes off, a run of a Safe has no other place where it can be found and finished. */
function isOwn(state: ConsolidationState, scope: RunScope): boolean {
  return (!SAFES_ENABLED && scope.kind === "accounts") || scopeKeyOf(state) === scopeKey(scope);
}

interface RunsHistoryProps {
  /** The main History has the runs of the accounts, and with Safes off those of Safes too; a Safe only its own. */
  scope: RunScope;
  /** "h1" on the History page, "h2" under the bar of a Safe. */
  headingLevel: "h1" | "h2";
}

/** The saved runs of one scope, with the menu to delete them. */
export function RunsHistory({ scope, headingLevel: Heading }: RunsHistoryProps) {
  const { consolidations, clearAll } = useConsolidationRecords();
  const activeId = useActiveRun()?.id;
  const title = useRef<HTMLHeadingElement>(null);
  const all = useHistoryEntries();
  const own = useMemo(() => all.filter((entry) => isOwn(entry.state, scope)), [all, scope]);
  const entries = useLookedUpEntries(own);
  // Only what this list shows is deleted. A record that can't be read at all is the main History's.
  const otherIds = useMemo(
    () =>
      consolidations
        .filter((state) => {
          const isShown = entries.some((entry) => entry.id === state.id);
          return !isShown && (scope.kind === "safe" || scopeKeyOf(state) !== "accounts");
        })
        .map(({ id }) => id),
    [consolidations, entries, scope.kind],
  );
  // Runs of Safes are only in the main History with Safes off.
  const requests = [...safeTodos(entries).values()].map(({ request }) => request);
  const request = requests.includes("waits") ? "waits" : requests.includes("maybe") ? "maybe" : null;
  const isSafe = scope.kind === "safe";
  const [filters, setFilters] = useState(NO_FILTERS);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const shown = useMemo(() => filterHistory(entries, filters, Date.now()), [entries, filters]);
  // What hides something is never hidden itself.
  const canFilter = entries.length > 1 || hasFilters(filters);

  return (
    <>
      <div className="flex items-center justify-between py-4 max-md:pt-2">
        <Heading
          ref={title}
          tabIndex={-1}
          // The open search is over it on mobile.
          className={cn(seaTitle, "outline-none", canFilter && isSearchOpen && "max-md:opacity-0")}
        >
          History
        </Heading>
        {entries.length > 0 && (
          <div className="flex items-center gap-2">
            {canFilter && (
              <>
                <HistorySearch
                  query={filters.query}
                  onChange={(query) => setFilters({ ...filters, query })}
                  isOpen={isSearchOpen}
                  onOpenChange={setIsSearchOpen}
                />
                <HistoryFiltersButton
                  entries={entries}
                  filters={filters}
                  onChange={setFilters}
                  isSafe={isSafe}
                  shownCount={shown.length}
                />
              </>
            )}
            <HistoryMenu
              entries={entries}
              activeId={activeId}
              clearAll={(keepIds) => clearAll([...keepIds, ...otherIds])}
              title={title}
              isSafe={isSafe}
              request={request}
            />
          </div>
        )}
      </div>
      <ActiveFilters
        entries={entries}
        filters={filters}
        onChange={setFilters}
        isSafe={isSafe}
        onRemoved={() => title.current?.focus({ preventScroll: true })}
      />
      <HistoryList
        entries={entries}
        shown={shown}
        filters={filters}
        onClearFilters={() => {
          setFilters(NO_FILTERS);
          setIsSearchOpen(false);
        }}
        safe={isSafe ? scope.safe : undefined}
        emptyState={isSafe ? <NoSafeHistory /> : <NoHistory />}
      />
    </>
  );
}

function NoHistory() {
  return (
    <div className="rounded-lg border border-border/50 bg-card px-5 py-20 text-center">
      <Inbox aria-hidden className="mx-auto mb-4 size-16 text-muted-foreground/50" />
      <p className="mb-2 text-lg font-medium">No consolidations yet</p>
      <p className="mb-6 text-sm text-muted-foreground">Run a consolidation to see it here.</p>
      <Button asChild className="max-md:h-11">
        <Link to="/dashboard">Start consolidating</Link>
      </Button>
    </div>
  );
}

function NoSafeHistory() {
  return (
    <div className="rounded-[14px] border border-border bg-card px-5 py-16 text-center">
      <p className="mb-1.5 text-lg leading-[26px] font-semibold">Nothing here yet</p>
      <p className="text-sm text-muted-foreground">What you send or consolidate from this Safe will show up here.</p>
    </div>
  );
}

/** What they sent is kept when they are deleted, and there was no room for that. */
function stayedText(removed: number, left: number): string {
  const [stayed, it] = left === 1 ? ["1 run", "it"] : [`${left} runs`, "they"];
  const what = removed > 0 ? `${stayed} stayed, and the others are deleted.` : "Nothing was deleted.";
  return `${what} Your browser's storage is full, so we can't remember what ${it} sent, and that may still go through.`;
}

interface HistoryMenuProps {
  entries: HistoryEntry[];
  /** The runs are those of a Safe. */
  isSafe: boolean;
  /** Whether a request of one of them waits in the Safe. */
  request: "waits" | "maybe" | null;
  activeId: string | undefined;
  clearAll: (keepIds: string[]) => { removed: number; left: number };
  /** Gets the focus when the menu is gone. */
  title: RefObject<HTMLHeadingElement | null>;
}

function HistoryMenu({ entries, isSafe, request, activeId, clearAll, title }: HistoryMenuProps) {
  const menuButton = useRef<HTMLButtonElement>(null);
  const [isAsking, setIsAsking] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const unfinished = entries.filter(({ id, isUnfinished }) => isUnfinished && id !== activeId).length;
  const isRunning = entries.some(({ id }) => id === activeId);

  const clear = async () => {
    // Another tab may have started a run, and this one only hears of it after a while.
    const lock = await currentRunLock();
    if (lock.held && lock.id === null && activeId === undefined) {
      setRefusal(UNKNOWN_RUN);
      return;
    }
    const runIds = [activeId, lock.held ? lock.id : undefined];
    const { removed, left } = clearAll(runIds.filter((id) => typeof id === "string"));
    if (left === 0) setIsAsking(false);
    else setRefusal(stayedText(removed, left));
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={menuButton}
            variant="outline"
            size="icon"
            aria-label="More history options"
            className="max-md:size-10"
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            variant="destructive"
            // There is nothing to clear but the run in progress, which stays.
            disabled={isRunning && entries.length === 1}
            onSelect={() => {
              setRefusal(null);
              setIsAsking(true);
            }}
            className="max-md:min-h-10"
          >
            <Trash2 />
            Clear all history
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={isAsking} onOpenChange={setIsAsking}>
        <DialogContent
          showCloseButton={false}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (menuButton.current ?? title.current)?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Clear all history?</DialogTitle>
            <DialogDescription>
              {isSafe
                ? "This will permanently delete the runs of this Safe saved in this browser. This can't be undone."
                : `This will permanently delete the runs of your wallets saved in this browser. ${SAFES_ENABLED ? "The runs of your Safes stay. " : ""}This can't be undone.`}
            </DialogDescription>
          </DialogHeader>
          {unfinished > 0 && !refusal && (
            <p className="text-sm font-medium">
              {unfinished === 1
                ? "1 unfinished run will be lost, and you won't be able to finish it."
                : `${unfinished} unfinished runs will be lost, and you won't be able to finish them.`}
            </p>
          )}
          {isRunning && <p className="text-sm">The run in progress stays.</p>}
          {request && !refusal && (
            <p className="text-sm">
              {`A request ${request === "waits" ? "still waits" : "may still wait"} in ${isSafe ? "this" : "a"} Safe.`}{" "}
              Deleting the run doesn't take it out of the Safe. Reject it there if it shouldn't go through.
            </p>
          )}
          {refusal && (
            <p role="alert" className="text-sm font-medium">
              {refusal}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" className="max-md:h-11" onClick={() => setIsAsking(false)}>
              Cancel
            </Button>
            <Button variant="destructive" className="max-md:h-11" onClick={() => void clear()}>
              Clear all
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
