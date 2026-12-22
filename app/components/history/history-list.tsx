import { type ReactNode, type Ref, useId, useMemo, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Pagination } from "~/components/ui/pagination";
import { useConsolidationRecords } from "~/hooks/use-consolidation-records";
import type { HistoryEntry } from "~/lib/history-entry";
import { countLine, filterHistory, groupHistory, type HistoryFilters, NO_FILTERS } from "~/lib/history-filter";
import { EntryBoundary } from "./entry-boundary";
import { BrokenCard, HistoryCard } from "./history-card";
import { HistoryToolbar } from "./history-toolbar";

const PAGE_SIZE = 10;

interface HistoryListProps {
  entries: HistoryEntry[];
  /** The Safe whose runs these are: its address is "This Safe", and there are no wallets to filter by. */
  safe?: string;
  /** Shown when there are no entries at all, instead of the search and filters. */
  emptyState: ReactNode;
}

/** Saved runs with their search, filters, groups and pages. */
export function HistoryList({ entries, safe, emptyState }: HistoryListProps) {
  const { removeConsolidation } = useConsolidationRecords();
  const [filters, setFilters] = useState(NO_FILTERS);
  const [pageIndex, setPageIndex] = useState(0);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const list = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => filterHistory(entries, filters, Date.now()), [entries, filters]);

  if (entries.length === 0) return <Runs ref={list}>{emptyState}</Runs>;

  const { attention, months } = groupHistory(shown);
  const finished = months.flatMap((month) => month.entries);
  const pageCount = Math.max(1, Math.ceil(finished.length / PAGE_SIZE));
  // Fewer entries can leave fewer pages.
  const page = Math.min(pageIndex, pageCount - 1);
  const onPage = groupHistory(finished.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)).months;

  const changeFilters = (next: HistoryFilters) => {
    setFilters(next);
    setPageIndex(0);
  };
  const toggle = (id: string) => {
    const next = new Set(openIds);
    if (!next.delete(id)) next.add(id);
    setOpenIds(next);
  };
  const group = (title: string, items: HistoryEntry[]) => (
    <HistoryGroup key={title} title={title}>
      {items.map((entry) => {
        const deletion = {
          entry,
          onDelete: () => removeConsolidation(entry.id),
          // The button that had the focus went away with the card.
          onDeleted: () => list.current?.focus(),
        };
        return (
          <EntryBoundary key={entry.id} entry={entry} fallback={<BrokenCard {...deletion} />}>
            <HistoryCard {...deletion} safe={safe} isOpen={openIds.has(entry.id)} onToggle={() => toggle(entry.id)} />
          </EntryBoundary>
        );
      })}
    </HistoryGroup>
  );

  return (
    <>
      <HistoryToolbar
        entries={entries}
        isSafe={safe !== undefined}
        filters={filters}
        onChange={changeFilters}
        shownCount={shown.length}
      />
      <p role="status" className="mt-3 mb-5 text-sm text-muted-foreground max-md:mb-4">
        {countLine(entries, shown)}
      </p>
      <Runs ref={list}>
        {shown.length === 0 && (
          <div className="rounded-xl border border-border bg-card px-5 py-16 text-center">
            <p className="mb-1.5 text-lg font-semibold">Nothing matches</p>
            <p className="mb-5 text-sm text-muted-foreground">Try another token, chain, address or transaction.</p>
            <Button onClick={() => changeFilters(NO_FILTERS)} className="max-md:h-11">
              Clear filters
            </Button>
          </div>
        )}
        {/* All on the first page, however many there are. One that is only running needs nothing from the person. */}
        {page === 0 &&
          attention.length > 0 &&
          group(attention.some((entry) => entry.needsAttention) ? "Needs attention" : "In progress", attention)}
        {onPage.map((month) => group(month.label, month.entries))}
        {pageCount > 1 && (
          <Pagination pageIndex={page} pageSize={PAGE_SIZE} pageCount={pageCount} onPageChange={setPageIndex} />
        )}
      </Runs>
    </>
  );
}

/** Takes the focus when the card that had it is deleted. */
function Runs({ ref, children }: { ref: Ref<HTMLDivElement>; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a <fieldset> is for form fields
    <div ref={ref} role="group" aria-label="Runs" tabIndex={-1} className="space-y-7 outline-none max-md:space-y-6">
      {children}
    </div>
  );
}

function HistoryGroup({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h2 id={id} className="text-sm font-semibold text-muted-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}
