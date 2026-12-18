import { useSyncExternalStore } from "react";
import {
  clearConsolidationRecords,
  findRecord,
  getServerSnapshot,
  getSnapshot,
  removeConsolidationRecord,
  saveConsolidationRecord,
  subscribe,
} from "~/lib/consolidation-store";
import type { ConsolidationState } from "~/lib/types";

export { storeConsolidation } from "~/lib/consolidation-store";

export function useConsolidationRecords() {
  const records = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  // Get all consolidations sorted by most recent
  const getAllConsolidations = (): ConsolidationState[] => {
    return Object.values(records).sort((a, b) => b.updatedAt - a.updatedAt);
  };

  // Get a single consolidation by ID
  const getConsolidation = (id: string): ConsolidationState | undefined => {
    return findRecord(records, id);
  };

  return {
    consolidations: getAllConsolidations(),
    saveConsolidation: saveConsolidationRecord,
    getConsolidation,
    removeConsolidation: removeConsolidationRecord,
    clearAll: () => clearConsolidationRecords(Object.keys(records)),
  };
}
