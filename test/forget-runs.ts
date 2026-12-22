import { forgetUnsavedConsolidations } from "~/lib/consolidation-store";
import { forgetUnsavedSends } from "~/lib/open-sends";

/** Between tests: otherwise a run is asked about what an earlier test sent. */
export function forgetRuns() {
  localStorage.clear();
  forgetUnsavedSends();
  forgetUnsavedConsolidations();
}
