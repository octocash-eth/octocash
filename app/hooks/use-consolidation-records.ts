import { useMemo, useSyncExternalStore } from "react";
import {
  clearConsolidationRecords,
  findRecord,
  getServerSnapshot,
  getSnapshot,
  removeConsolidationRecord,
  saveConsolidationRecord,
  subscribe,
} from "~/lib/consolidation-store";
import { isObject, warnLeftOut } from "~/lib/history-record";
import type { ConsolidationState } from "~/lib/types";

export { storeConsolidation } from "~/lib/consolidation-store";

/** When a record was saved. A damaged one can lack it, and then it comes last. */
const savedAt = ({ updatedAt }: ConsolidationState) => (Number.isFinite(updatedAt) ? updatedAt : 0);

/** The records, newest first. What isn't one at all is left out: one damaged record may not take a page down. */
function sortedRecords(records: Record<string, ConsolidationState>): ConsolidationState[] {
  return Object.entries(records)
    .filter(([id, record]) => {
      if (!isObject(record)) warnLeftOut(id, "It isn't a record.");
      return isObject(record);
    })
    .map(([, record]) => record)
    .sort((a, b) => savedAt(b) - savedAt(a));
}

export function useConsolidationRecords() {
  const records = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  // All consolidations sorted by most recent; the same array until a record changes.
  const consolidations = useMemo(() => sortedRecords(records), [records]);

  // Get a single consolidation by ID
  const getConsolidation = (id: string): ConsolidationState | undefined => {
    return findRecord(records, id);
  };

  return {
    consolidations,
    saveConsolidation: saveConsolidationRecord,
    getConsolidation,
    removeConsolidation: removeConsolidationRecord,
    /** Removes every record but the given ones, such as a run that is in progress. */
    clearAll: (keepIds: string[]) => clearConsolidationRecords(Object.keys(records), keepIds),
  };
}
