import { useSyncExternalStore } from "react";
import {
  clearConsolidationRecords,
  getServerSnapshot,
  getSnapshot,
  removeConsolidationRecord,
  saveConsolidationRecord,
  subscribe,
} from "~/lib/consolidation-store";
import type { ConsolidationState } from "~/lib/types";

export { readStoredConsolidation, storeConsolidation } from "~/lib/consolidation-store";

export function useConsolidationRecords() {
  const records = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  // Get all consolidations sorted by most recent
  const getAllConsolidations = (): ConsolidationState[] => {
    return Object.values(records).sort((a, b) => b.updatedAt - a.updatedAt);
  };

  // Get a single consolidation by ID
  const getConsolidation = (id: string): ConsolidationState | undefined => {
    return records[id];
  };

  // Get incomplete consolidations (for recovery)
  const getIncompleteConsolidations = (): ConsolidationState[] => {
    return Object.values(records).filter(
      (state) => state.status === "executing" || state.status === "paused" || state.status === "ready",
    );
  };

  return {
    consolidations: getAllConsolidations(),
    saveConsolidation: saveConsolidationRecord,
    getConsolidation,
    removeConsolidation: removeConsolidationRecord,
    clearAll: () => clearConsolidationRecords(Object.keys(records)),
    getIncompleteConsolidations,
  };
}
