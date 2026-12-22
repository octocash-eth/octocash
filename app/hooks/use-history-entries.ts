import { useMemo } from "react";
import { useActiveRun } from "~/context/run-provider";
import { type HistoryEntry, toHistoryEntry } from "~/lib/history-entry";
import { useConnectedAddresses } from "./use-connected-addresses";
import { useConsolidationRecords } from "./use-consolidation-records";
import { useSafeWaits } from "./use-safe-wait";

/** Every saved run, newest first, with where its request stands in a Safe now. */
export function useHistoryEntries(): HistoryEntry[] {
  const { consolidations } = useConsolidationRecords();
  const connected = useConnectedAddresses();
  const activeId = useActiveRun()?.id;
  const saved = useMemo(
    () =>
      consolidations
        .map((state) => toHistoryEntry(state, { connected, isRunning: (id) => id === activeId }))
        .filter((entry) => entry !== null),
    [consolidations, connected, activeId],
  );
  const waiting = useMemo(() => saved.filter(({ wait }) => wait).map(({ state }) => state), [saved]);
  const waits = useSafeWaits(waiting);
  return useMemo(
    () =>
      saved.map((entry) =>
        entry.wait ? (toHistoryEntry(entry.state, { connected, isRunning: () => false, waits }) ?? entry) : entry,
      ),
    [saved, connected, waits],
  );
}
