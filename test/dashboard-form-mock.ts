import { useSyncExternalStore } from "react";
import { type DashboardForm, EMPTY_FORM } from "~/lib/run-record";

/**
 * Stands in for the run provider's dashboard form in tests that mock `~/context/run-provider`:
 * `vi.mock("~/context/run-provider", async () => ({ ...(await import("test/dashboard-form-mock")).dashboardForm }))`.
 * Call {@link resetDashboardForm} before each test.
 */
let form: DashboardForm = EMPTY_FORM;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const updateForm = (update: (current: DashboardForm) => DashboardForm) => {
  form = update(form);
  for (const listener of listeners) listener();
};

export function resetDashboardForm() {
  form = EMPTY_FORM;
}

export const dashboardForm = {
  useDashboardForm: () => [useSyncExternalStore(subscribe, () => form), updateForm] as const,
  useActiveRun: () => null,
  usePausedRun: () => null,
  useRunActions: () => ({ openDraft: () => {}, updateForm, forgetForm: () => updateForm(() => EMPTY_FORM) }),
  useOnRunEnd: () => {},
};
