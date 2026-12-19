import { Ellipsis, Inbox, Trash2 } from "lucide-react";
import { type RefObject, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { UNKNOWN_RUN } from "~/components/history/history-card";
import { HistoryList } from "~/components/history/history-list";
import { SiteHeader } from "~/components/site";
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
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import { useConsolidationRecords } from "~/hooks/use-consolidation-records";
import { type HistoryEntry, toHistoryEntry } from "~/lib/history-entry";
import { currentRunLock } from "~/lib/run-lock";
import { generateMeta } from "~/utils/meta";

export function meta() {
  return generateMeta({
    title: "History",
    description: "View your consolidation transaction history",
    url: "/history",
    noIndex: true,
  });
}

export default function History() {
  const { consolidations, clearAll } = useConsolidationRecords();
  const connected = useConnectedAddresses();
  const activeId = useActiveRun()?.id;
  const title = useRef<HTMLHeadingElement>(null);
  const entries = useMemo(
    () =>
      consolidations
        .map((state) => toHistoryEntry(state, { connected, isRunning: (id) => id === activeId }))
        .filter((entry) => entry !== null),
    [consolidations, connected, activeId],
  );

  return (
    <div className="flex min-h-svh flex-col bg-linear-to-br from-background to-accent/10">
      <SiteHeader />
      <main className="flex-1 p-4 pb-20">
        <div className="mx-auto w-full max-w-7xl">
          <div className="flex items-center justify-between py-4 max-md:pt-2">
            <h1
              ref={title}
              tabIndex={-1}
              className="font-grotesque text-2xl font-semibold tracking-[0.01em] outline-none"
            >
              History
            </h1>
            {entries.length > 0 && (
              <HistoryMenu entries={entries} activeId={activeId} clearAll={clearAll} title={title} />
            )}
          </div>
          <HistoryList entries={entries} emptyState={<NoHistory />} />
        </div>
      </main>
    </div>
  );
}

function NoHistory() {
  return (
    <div className="rounded-lg border border-border/50 bg-card/70 px-5 py-20 text-center">
      <Inbox aria-hidden className="mx-auto mb-4 size-16 text-muted-foreground/50" />
      <p className="mb-2 text-lg font-medium">No consolidations yet</p>
      <p className="mb-6 text-sm text-muted-foreground">Run a consolidation to see it here.</p>
      <Button asChild className="max-md:h-11">
        <Link to="/dashboard">Start consolidating</Link>
      </Button>
    </div>
  );
}

interface HistoryMenuProps {
  entries: HistoryEntry[];
  activeId: string | undefined;
  clearAll: (keepIds: string[]) => void;
  /** Gets the focus when the menu is gone. */
  title: RefObject<HTMLHeadingElement | null>;
}

function HistoryMenu({ entries, activeId, clearAll, title }: HistoryMenuProps) {
  const menuButton = useRef<HTMLButtonElement>(null);
  const [isAsking, setIsAsking] = useState(false);
  const [isRefused, setIsRefused] = useState(false);
  const unfinished = entries.filter(({ id, needsAttention }) => needsAttention && id !== activeId).length;
  const isRunning = entries.some(({ id }) => id === activeId);

  const clear = async () => {
    // Another tab may have started a run, and this one only hears of it after a while.
    const lock = await currentRunLock();
    if (lock.held && lock.id === null && activeId === undefined) {
      setIsRefused(true);
      return;
    }
    const runIds = [activeId, lock.held ? lock.id : undefined];
    clearAll(runIds.filter((id) => typeof id === "string"));
    setIsAsking(false);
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
              setIsRefused(false);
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
              This will permanently delete all runs saved in this browser. This can't be undone.
            </DialogDescription>
          </DialogHeader>
          {unfinished > 0 && (
            <p className="text-sm font-medium">
              {unfinished === 1
                ? "1 unfinished run will be lost, and you won't be able to finish it."
                : `${unfinished} unfinished runs will be lost, and you won't be able to finish them.`}
            </p>
          )}
          {isRunning && <p className="text-sm">The run in progress stays.</p>}
          {isRefused && (
            <p role="alert" className="text-sm font-medium">
              {UNKNOWN_RUN}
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
