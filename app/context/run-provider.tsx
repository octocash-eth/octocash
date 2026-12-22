import * as React from "react";
import type { Address } from "viem";
import { useWalletClient } from "wagmi";
import { usePriceMap, useRegisterPrices } from "~/context/token-price-provider";
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import { useConsolidationExecution } from "~/hooks/use-consolidation-execution";
import { useConsolidationPlanning } from "~/hooks/use-consolidation-planning";
import { useEnabledSafes } from "~/hooks/use-enabled-safes";
import { capabilitiesOf, detectSmartAccounts } from "~/hooks/use-smart-accounts";
import {
  findRecord,
  getSnapshot as getRecords,
  getServerSnapshot as getServerRecords,
  subscribe as subscribeToRecords,
} from "~/lib/consolidation-store";
import { getErrorMessage } from "~/lib/errors";
import { PaymentShortfallError } from "~/lib/payment";
import { balanceShortfall } from "~/lib/run-balances";
import { ACTIVE_RUN_KEY } from "~/lib/run-lock";
import { type DashboardForm, EMPTY_FORM, involvedTokens, type RunRequest } from "~/lib/run-record";
import { type RunScope, scopeKey } from "~/lib/run-scope";
import { type ConsolidationState, ERROR_CODES } from "~/lib/types";
import { type PausedRun, pausedRunOf, type RunSnapshot, type RunView, unseenRunOf, viewOf } from "./run-store";
import { getTabRuns, type RunActions, saveRun, type TabRuns, type WalletStatus } from "./tab-runs";

export type { RunPhase, RunView } from "./run-store";

/** How often to check that another tab is still running. Closing that tab gives no event. */
const ELSEWHERE_POLL_MS = 3_000;

const NO_FORMS: RunSnapshot["forms"] = {};

/** Its value never changes: what does change is in the store. */
const RunContext = React.createContext<TabRuns | null>(null);

/**
 * Plans and runs consolidations above the pages, so a run goes on while the
 * person looks at another one. Pages read it with {@link useRun}. The run even
 * goes on without this component; see {@link getTabRuns}.
 */
export function RunProvider({ children }: { children: React.ReactNode }) {
  const [context] = React.useState(getTabRuns);
  const { store, followOtherRun, onMount, onUnmount } = context;

  React.useLayoutEffect(() => {
    onMount();
    return onUnmount;
  }, [onMount, onUnmount]);

  // Follows a run in another tab: its start and end write to storage, and a tab that closes only lets go of the lock.
  React.useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const pollWhileElsewhere = () => {
      const { elsewhereId, startError } = store.get();
      const isNeeded = elsewhereId !== null || startError?.cause === "other-run";
      if (isNeeded && timer === undefined) timer = setInterval(() => void followOtherRun(), ELSEWHERE_POLL_MS);
      if (!isNeeded) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === ACTIVE_RUN_KEY || event.key === null) void followOtherRun();
    };
    const unsubscribe = store.subscribe(pollWhileElsewhere);
    window.addEventListener("storage", onStorage);
    pollWhileElsewhere();
    void followOtherRun();
    return () => {
      unsubscribe();
      window.removeEventListener("storage", onStorage);
      clearInterval(timer);
    };
  }, [store, followOtherRun]);

  return (
    <RunContext.Provider value={context}>
      {children}
      <FormKeeper />
      <RunEngine />
    </RunContext.Provider>
  );
}

function useRunContext(): TabRuns {
  const context = React.useContext(RunContext);
  if (!context) throw new Error("Run hooks must be used within <RunProvider>");
  return context;
}

/** Keeps the hooks that plan and execute mounted, apart from the pages. */
function RunEngine() {
  const { store } = useRunContext();
  const isOn = React.useSyncExternalStore(
    store.subscribe,
    () => store.get().isEngineOn,
    () => false,
  );
  const draft = React.useSyncExternalStore(
    store.subscribe,
    () => store.get().draft,
    () => null,
  );
  if (!isOn) return null;
  return (
    <>
      <RunExecutor />
      {/* Unmounted once the run starts, so a wallet change can't plan that one again. */}
      {draft && <DraftPlanner key={draft.revision} request={draft.request} revision={draft.revision} />}
    </>
  );
}

function RunExecutor() {
  const { store, engine, onWalletChange, onCrash } = useRunContext();
  const connected = useConnectedAddresses();
  const { data: walletClient, status, isFetching, errorUpdateCount, refetch } = useWalletClient();
  const wallet: WalletStatus = {
    // While it is asked again, the client is the one of the account from before.
    isReady: walletClient !== undefined && status !== "error" && !isFetching,
    isWaiting: status === "pending" || isFetching,
    hasFailed: status === "error",
    failures: errorUpdateCount,
    retry: refetch,
  };
  const { priceFor } = usePriceMap();
  // The plan goes in through `load`, so a new draft can't replace a run that is going on.
  const execution = useConsolidationExecution({
    state: null,
    save: saveRun,
    // Not through an effect: the execution goes on after this unmounts, and the store has to follow it.
    onChange: ({ state, liveProgress }) => {
      const { run, runningId } = store.get();
      if (!run || run.state.id !== runningId) return;
      if (state?.id === runningId) store.set({ run: { ...run, state } });
      if (liveProgress) store.set({ liveProgress });
    },
    onError: onCrash,
  });

  React.useLayoutEffect(() => {
    const detectSmart = (addresses: readonly Address[]) => detectSmartAccounts(addresses, capabilitiesOf(walletClient));
    engine.current = { connected, wallet, priceFor, execution, detectSmart };
    for (const resolve of engine.waiting.splice(0)) resolve();
  });
  React.useLayoutEffect(
    () => () => {
      engine.current = null;
    },
    [engine],
  );

  const isConnected = connected.length > 0;
  React.useLayoutEffect(onWalletChange, [onWalletChange, wallet.isReady, isConnected]);

  return null;
}

/** Watches the wallets while something is chosen on the dashboard, so pages that never choose don't need wagmi. */
function FormKeeper() {
  const { store } = useRunContext();
  const hasForm = React.useSyncExternalStore(
    store.subscribe,
    () => Object.keys(store.get().forms).length > 0,
    () => false,
  );
  return hasForm ? <FormGuard /> : null;
}

/**
 * What is chosen on the dashboard is about the wallets and Safes of that moment. But not while a run goes on: switching
 * accounts in the wallet is part of a run with several wallets, and the next one may be prepared meanwhile. Once it is
 * over, a form made for other wallets than those of now is cleared; one the person changed since is theirs.
 */
function FormGuard() {
  const { store } = useRunContext();
  const connected = useConnectedAddresses();
  const [enabledSafes] = useEnabledSafes();
  const key = [
    connected.map((address) => address.toLowerCase()).sort(),
    enabledSafes.map((address) => address.toLowerCase()).sort(),
  ]
    .map((addresses) => addresses.join(","))
    .join("|");
  const isRunning = React.useSyncExternalStore(
    store.subscribe,
    () => {
      const { startingId, runningId, elsewhereId } = store.get();
      return store.busyId !== null || startingId !== null || runningId !== null || elsewhereId !== null;
    },
    () => false,
  );
  const forms = React.useSyncExternalStore(
    store.subscribe,
    () => store.get().forms,
    () => NO_FORMS,
  );
  React.useLayoutEffect(() => {
    const next: Record<string, DashboardForm> = {};
    for (const [scope, form] of Object.entries(forms)) {
      // Just changed by the person: made for the wallets and Safes of now.
      if (form.madeFor === undefined) next[scope] = { ...form, madeFor: key };
      else if (form.madeFor === key || isRunning) next[scope] = form;
    }
    if (Object.keys(forms).some((scope) => next[scope] !== forms[scope])) store.set({ forms: next });
  }, [store, forms, key, isRunning]);
  return null;
}

function DraftPlanner({ request, revision }: { request: RunRequest; revision: number }) {
  const { store, engine } = useRunContext();
  const { destinationToken, accounts, scope } = request;
  // One with 0 is left out, and only the review still shows it.
  const sourceTokens = React.useMemo(() => request.sourceTokens.filter(({ amount }) => amount > 0n), [request]);

  // Planning itself never compares amounts with balances.
  const beforePlanning = React.useCallback(async () => {
    const shortfall = await balanceShortfall(sourceTokens);
    if (shortfall) throw new Error(shortfall);
  }, [sourceTokens]);

  const planning = useConsolidationPlanning({
    planId: request.id,
    sourceTokens,
    destinationToken,
    accounts,
    scope,
    revision,
    beforePlanning,
    payment: request.payment,
  });
  const {
    state,
    isPlanning,
    isFetching,
    planningPhase,
    hasError,
    planError,
    planFailure,
    planWarnings,
    attemptCount,
    generatePlan,
  } = planning;
  const missing = planFailure instanceof PaymentShortfallError ? planFailure.missing : null;

  // From the click on, so the old plan can't be started in the moment before the query reports it.
  const [isReplanning, setIsReplanning] = React.useState(false);

  React.useLayoutEffect(() => {
    if (store.get().draft?.revision !== revision) return;
    store.set({
      plan: {
        state,
        isPlanning: isReplanning || isPlanning || isFetching || (!state && !hasError),
        phase: planningPhase,
        error: hasError ? planError || getErrorMessage(ERROR_CODES.PLANNING_ERROR)[0] : "",
        missing: hasError ? missing : null,
        warnings: planWarnings,
        attemptCount,
      },
    });
  }, [
    store,
    revision,
    state,
    isReplanning,
    isPlanning,
    isFetching,
    planningPhase,
    hasError,
    planError,
    missing,
    planWarnings,
    attemptCount,
  ]);

  React.useLayoutEffect(() => {
    const replan = async () => {
      setIsReplanning(true);
      try {
        await generatePlan();
      } finally {
        setIsReplanning(false);
      }
    };
    engine.replan = replan;
    return () => {
      if (engine.replan === replan) engine.replan = null;
    };
  }, [engine, generatePlan]);

  // Their prices are saved when the run starts, also when no page shows these tokens.
  const tokens = React.useMemo(
    () => involvedTokens({ sourceTokens, destinationToken, plan: state?.plan ?? [] }),
    [sourceTokens, destinationToken, state],
  );
  useRegisterPrices(tokens);

  return null;
}

/** What to show for the run with this id. */
export function useRun(id: string | null): RunView {
  const { store } = useRunContext();
  const snapshot = React.useSyncExternalStore(store.subscribe, store.get, store.getServer);
  const records = React.useSyncExternalStore(subscribeToRecords, getRecords, getServerRecords);
  const connected = useConnectedAddresses();
  return viewOf(id, snapshot, records, connected);
}

/** Stable: never causes a render. */
export function useRunActions(): RunActions {
  return useRunContext().actions;
}

export type UpdateForm = (update: (form: DashboardForm) => DashboardForm, options?: { isAutomatic?: boolean }) => void;

/**
 * What is chosen on the dashboard or in a Safe, and how to change it. Each has one copy per tab, which a draft's "Back"
 * also returns to. Nothing chosen in one shows in another.
 */
export function useDashboardForm(scope: RunScope): [DashboardForm, UpdateForm] {
  const { store, actions } = useRunContext();
  const key = scopeKey(scope);
  const form = React.useSyncExternalStore(
    store.subscribe,
    () => store.get().forms[key],
    () => undefined,
  );
  const latest = React.useRef(scope);
  latest.current = scope;
  const updateForm = React.useCallback<UpdateForm>(
    // The key is what tells scopes apart: the object can be new on every render.
    (update, options) => actions.updateForm(latest.current, update, options),
    [actions, key],
  );
  return [form ?? EMPTY_FORM, updateForm];
}

/** The run that is going on, in this tab or another one. */
export function useActiveRun(): { id: string; kind: "consolidation" | "payment" } | null {
  const { store } = useRunContext();
  const id = React.useSyncExternalStore(
    store.subscribe,
    () => store.get().runningId ?? store.get().elsewhereId,
    () => null,
  );
  const kind = React.useSyncExternalStore(
    subscribeToRecords,
    () => (id === null ? undefined : findRecord(getRecords(), id)?.kind) ?? "consolidation",
    () => "consolidation" as const,
  );
  return React.useMemo(() => (id === null ? null : { id, kind }), [id, kind]);
}

/** The last run of this tab when it paused or was interrupted. Another run can start meanwhile. */
export function usePausedRun(): PausedRun | null {
  const { store } = useRunContext();
  const subscribe = React.useCallback(
    (listener: () => void) => {
      const unsubscribe = [store.subscribe(listener), subscribeToRecords(listener)];
      return () => {
        for (const stop of unsubscribe) stop();
      };
    },
    [store],
  );
  // A string, so that progress doesn't render the components that read it.
  const key = React.useSyncExternalStore(
    subscribe,
    () => {
      const paused = pausedRunOf(store.get(), getRecords());
      return paused && JSON.stringify(paused);
    },
    () => null,
  );
  return React.useMemo(() => (key === null ? null : (JSON.parse(key) as PausedRun)), [key]);
}

/** The last run of this tab when it stopped, paused or over, and that wasn't seen yet. With `isOpen`, it is being looked at. */
export function useUnseenRun(isOpen: (id: string) => boolean): { id: string } | null {
  const { store } = useRunContext();
  const snapshot = React.useSyncExternalStore(store.subscribe, store.get, store.getServer);
  const records = React.useSyncExternalStore(subscribeToRecords, getRecords, getServerRecords);
  const id = unseenRunOf(snapshot, records);
  const isSeen = id !== null && isOpen(id);
  React.useEffect(() => {
    if (isSeen) store.set({ seenId: id });
  }, [store, id, isSeen]);
  return id === null || isSeen ? null : { id };
}

/** Calls back when a run of this tab is done, partly done, or stops before that. */
export function useOnRunEnd(callback: (state: ConsolidationState) => void): void {
  const { store } = useRunContext();
  const latest = React.useRef(callback);
  React.useEffect(() => {
    latest.current = callback;
  });
  React.useEffect(() => {
    const listener = (state: ConsolidationState) => latest.current(state);
    store.endListeners.add(listener);
    return () => {
      store.endListeners.delete(listener);
    };
  }, [store]);
}
