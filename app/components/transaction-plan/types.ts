import type { ConsolidationState } from "~/lib/types";

export interface ViewerProps {
  state: ConsolidationState;
}

export type ConsolidationStatusType = ConsolidationState["status"];
