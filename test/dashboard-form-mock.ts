import { useSyncExternalStore } from "react";
import { type DashboardForm, EMPTY_FORM } from "~/lib/run-record";
import { type RunScope, scopeKey } from "~/lib/run-scope";

/**
 * Stands in for the run provider's dashboard forms in tests that mock `~/context/run-provider`:
 * `vi.mock("~/context/run-provider", async () => ({ ...(await import("test/dashboard-form-mock")).dashboardForm }))`.
 * Call {@link resetDashboardForm} before each test.
 */
type Update = (current: DashboardForm) => DashboardForm;
let forms: Record<string, DashboardForm> = {};
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const updateForm = (scope: RunScope, update: Update) => {
  const key = scopeKey(scope);
  forms = { ...forms, [key]: update(forms[key] ?? EMPTY_FORM) };
  for (const listener of listeners) listener();
};
const updaters = new Map<string, (update: Update) => void>();
/** The same function for the same scope, as the real one. */
const updaterOf = (scope: RunScope) => {
  const key = scopeKey(scope);
  const updater = updaters.get(key) ?? ((update: Update) => updateForm(scope, update));
  updaters.set(key, updater);
  return updater;
};

export function resetDashboardForm() {
  forms = {};
}

export const dashboardForm = {
  useDashboardForm: (scope: RunScope) =>
    [useSyncExternalStore(subscribe, () => forms[scopeKey(scope)] ?? EMPTY_FORM), updaterOf(scope)] as const,
  useActiveRun: () => null,
  usePausedRun: () => null,
  useRunActions: () => ({ openDraft: () => {}, updateForm, forgetForms: resetDashboardForm }),
  useOnRunEnd: () => {},
};
