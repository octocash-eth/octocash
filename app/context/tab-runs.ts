import { flushSync } from "react-dom";
import type { Address } from "viem";
import type { usePriceMap } from "~/context/token-price-provider";
import type { useConsolidationExecution } from "~/hooks/use-consolidation-execution";
import { accountFor } from "~/lib/accounts";
import {
  canReadRecords,
  findRecord,
  getSnapshot as getRecords,
  saveConsolidationRecord,
  storeConsolidation,
} from "~/lib/consolidation-store";
import { getErrorMessage, RUNS_UNREADABLE } from "~/lib/errors";
import { balanceShortfall } from "~/lib/run-balances";
import { acquireRunLock, currentRunLock } from "~/lib/run-lock";
import { type DashboardForm, EMPTY_FORM, missingSigners, type RunRequest, snapshotPrices } from "~/lib/run-record";
import { type ConsolidationState, ERROR_CODES } from "~/lib/types";
import { missingToGoOn, NO_PLAN, type RunSnapshot, RunStore, startablePlan } from "./run-store";

const ANOTHER_RUN = "Another consolidation is running";
const NO_WALLET = "Connect your wallet to continue.";
const WALLET_UNREACHABLE =
  "Your wallet is connected, but we can't reach it. Unlock it or switch it to another network, then try again.";
const CRASHED = "Something unexpected stopped this run. Check your wallet's activity, then resume it.";
const PLAN_CHANGED = "The plan has changed. Check it, then start again.";
const ALREADY_STARTED = "This plan was already started.";
const FAILED = "Something went wrong. Please try again.";
const NOT_SAVED = getErrorMessage(ERROR_CODES.RUN_NOT_SAVED).join(". ");
const UNREADABLE = `${getErrorMessage(ERROR_CODES.RUN_NOT_SAVED)[0]}. ${RUNS_UNREADABLE}`;

/** How long a connected wallet gets to answer. */
const WALLET_TIMEOUT_MS = 10_000;

export interface RunActions {
  /** Plans a new run. Replaces an earlier draft that wasn't started. */
  openDraft(request: RunRequest): void;
  /** Starts the plan on screen. Like the next three, it resolves when the run ends or didn't start. */
  start(): Promise<void>;
  /** Goes on with a stored run. With a failed step it is the same as `retry`, never a silent skip of that step. */
  resume(id: string): Promise<void>;
  retry(id: string): Promise<void>;
  /** Leaves the last failed step out and goes on. */
  skip(id: string): Promise<void>;
  /** Makes the draft's plan again. */
  replan(): void;
  /** Changes what is chosen on the dashboard. */
  /**
   * A change by the person makes the form one for the wallets and Safes of now. One the dashboard makes by itself, like
   * storing what it shows, doesn't.
   */
  updateForm(update: (form: DashboardForm) => DashboardForm, options?: { isAutomatic?: boolean }): void;
  /** Forgets what is chosen on the dashboard. A draft stays. */
  forgetForm(): void;
}

interface RunContextValue {
  store: RunStore;
  actions: RunActions;
  engine: EngineLink;
}

/** What a run needs from the mounted components, as of the last render. */
interface Engine {
  connected: readonly Address[];
  wallet: WalletStatus;
  priceFor: ReturnType<typeof usePriceMap>["priceFor"];
  execution: ReturnType<typeof useConsolidationExecution>;
}

/** How far wagmi is with the wallet client, which it asks the connector for after mounting and after every switch. */
export interface WalletStatus {
  isReady: boolean;
  /** Also while wagmi reconnects after a reload, before it can ask. */
  isWaiting: boolean;
  hasFailed: boolean;
  failures: number;
  retry: () => unknown;
}

interface EngineLink {
  /** Whether there is a provider that can mount it. */
  canMount: boolean;
  current: Engine | null;
  waiting: (() => void)[];
  replan: (() => Promise<void>) | null;
}

/** False when the state couldn't be stored; then it waits in memory until there is room. */
export function saveRun(state: ConsolidationState): boolean {
  if (storeConsolidation(state)) return true;
  saveConsolidationRecord(state);
  return false;
}

function askBeforeLeaving(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true; // older browsers
}

/** Left out for a 0zk address: nobody can tell whose that is. */
export function ownDestination(request: RunRequest, connected: readonly Address[]): { destinationIsOwn?: boolean } {
  const { walletAddress, railgunAddress } = request.destinationToken;
  if (railgunAddress) return {};
  const isConnected = connected.some((address) => address.toLowerCase() === walletAddress.toLowerCase());
  return { destinationIsOwn: isConnected || accountFor(request.accounts, walletAddress).kind === "safe" };
}

export interface TabRuns extends RunContextValue {
  followOtherRun: () => Promise<void>;
  onWalletChange: () => void;
  onCrash: () => void;
  onMount: () => void;
  onUnmount: () => void;
}

function createTabRuns(): TabRuns {
  const store = new RunStore();
  const engine: EngineLink = { canMount: false, current: null, waiting: [], replan: null };
  let revision = 0;
  // Goes up when this tab takes or gives up the lock, which makes an answer about it from before worthless.
  let lockChanges = 0;

  const fail = (id: string, message: string, cause?: "wallet" | "other-run") =>
    store.set({ startError: { id, message, cause } });
  const clearErrorAbout = (cause: "wallet" | "other-run") => {
    if (store.get().startError?.cause === cause) store.set({ startError: null });
  };

  /** Looks up whether another tab has a run going on; null when this tab got in between. */
  const refreshLock = async (): Promise<boolean | null> => {
    const before = lockChanges;
    const { id, held } = await currentRunLock();
    if (store.busyId !== null || before !== lockChanges) return null;
    const elsewhereId = held ? id : null;
    const { elsewhereId: known, isElsewhereKnown } = store.get();
    if (known !== elsewhereId || !isElsewhereKnown) store.set({ elsewhereId, isElsewhereKnown: true });
    return held;
  };
  const followOtherRun = async () => {
    if ((await refreshLock()) === false) clearErrorAbout("other-run");
  };

  /** False when the provider is gone: nothing should start later, when the person happens to come back. */
  const mountEngine = async (): Promise<boolean> => {
    if (!engine.current) {
      await null; // out of any React effect this was called from, where flushSync does nothing
      if (engine.canMount) flushSync(() => store.set({ isEngineOn: true }));
    }
    while (!engine.current && engine.canMount) {
      await new Promise<void>((resolve) => engine.waiting.push(resolve));
    }
    return engine.current !== null;
  };

  /**
   * Waits until a connected wallet has answered. Returns at once when there is nothing to wait for, also when none is
   * connected. Whether there is a wallet is judged afterwards, by {@link hasWallet}.
   */
  const waitForWallet = async () => {
    const deadline = Date.now() + WALLET_TIMEOUT_MS;
    // It failed before this click, so ask again and don't count that one.
    const old = engine.current?.wallet;
    const oldFailures = old?.hasFailed ? old.failures : 0;
    if (old?.hasFailed) void old.retry();
    while (engine.current && engine.current.connected.length > 0) {
      const { isReady, isWaiting, hasFailed, failures } = engine.current.wallet;
      const left = deadline - Date.now();
      if (isReady || left <= 0 || !(isWaiting || (hasFailed && failures === oldFailures))) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        engine.waiting.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  /** Says so when there isn't one. */
  const hasWallet = (id: string): boolean => {
    if (!engine.current) return false;
    const { connected, wallet } = engine.current;
    if (wallet.isReady) return true;
    const isUnreachable = connected.length > 0 && (wallet.isWaiting || wallet.hasFailed);
    fail(id, isUnreachable ? WALLET_UNREACHABLE : NO_WALLET, "wallet");
    return false;
  };

  const onMount = () => {
    engine.canMount = true;
  };
  /** A run goes on. A draft is dropped, since nothing would plan it again when the wallets change. */
  const onUnmount = () => {
    engine.canMount = false;
    for (const resolve of engine.waiting.splice(0)) resolve();
    store.set({ isEngineOn: false, draft: null, plan: NO_PLAN, form: null, isElsewhereKnown: false, startError: null });
  };

  /** The run to execute for the plan on screen, stored; null when it can't start. */
  const prepareStart = async (id: string, shown: ConsolidationState): Promise<PreparedRun | null> => {
    const isReady = (): boolean => {
      const snapshot = store.get();
      if (startablePlan(snapshot) !== shown) {
        if (snapshot.draft?.request.id === id) fail(id, PLAN_CHANGED);
        return false;
      }
      // Storing it again would write over what that run has sent.
      if (findRecord(getRecords(), id)) fail(id, ALREADY_STARTED);
      else if (missingSigners(shown, engine.current?.connected ?? []).length > 0)
        return false; // shown by useRun
      else return hasWallet(id);
      return false;
    };
    await waitForWallet();
    if (!isReady()) return null;
    const shortfall = await balanceShortfall(shown.sourceTokens);
    await waitForWallet(); // the chain or account may have been switched meanwhile
    if (!isReady()) return null;
    if (shortfall) {
      fail(id, shortfall);
      return null;
    }

    const { draft, plan } = store.get();
    if (!draft || !engine.current) return null;
    const { connected, priceFor, execution } = engine.current;
    const state: ConsolidationState = {
      ...shown,
      kind: draft.request.kind,
      prices: snapshotPrices(shown, priceFor),
      ...ownDestination(draft.request, connected),
      updatedAt: Date.now(),
    };
    return {
      isNew: true,
      run: { state, request: draft.request, warnings: plan.warnings },
      execution,
      execute: execution.executeOrResume,
    };
  };

  /** The run to go on with, as it is stored now; null when it can't go on. */
  const prepareContinue = async (id: string, action: "continue" | "skip"): Promise<PreparedRun | null> => {
    await waitForWallet();
    // Reads storage again, with what this tab couldn't store yet on top: that may have a hash that isn't stored.
    const state = findRecord(getRecords(), id);
    if (!state || state.status === "completed" || state.status === "partial" || !engine.current) return null;
    const { connected, execution } = engine.current;
    const missing = missingToGoOn(state, action, connected);
    if (missing === null || missing.length > 0) return null; // shown by useRun
    if (!hasWallet(id)) return null;
    const { run } = store.get();
    const own = run?.state.id === id ? run : null;
    const { executeOrResume, retryFailedStep, skipFailedStep } = execution;
    const hasFailed = state.plan.some((step) => step.status === "failed");
    const execute = action === "skip" ? skipFailedStep : hasFailed ? retryFailedStep : executeOrResume;
    return {
      isNew: false,
      run: { state, request: own?.request ?? null, warnings: own?.warnings ?? [] },
      execution,
      execute,
    };
  };

  /** The one way to run anything: guard, lock, check, run, release. */
  const perform = async (id: string, prepare: () => Promise<PreparedRun | null>) => {
    if (store.busyId !== null) {
      if (store.busyId !== id) fail(id, ANOTHER_RUN, "other-run");
      return;
    }
    store.busyId = id;
    store.set({ startError: null, startingId: id });

    let release: (() => void) | null = null;
    let ended: ConsolidationState | null = null;
    try {
      if (!(await mountEngine())) return;
      release = await acquireRunLock(id);
      if (!release) {
        fail(id, ANOTHER_RUN, "other-run");
        return;
      }
      lockChanges++;
      const prepared = await prepare();
      if (!prepared) return;
      const { isNew, run, execution, execute } = prepared;
      // Nothing is awaited from here until it runs, so nobody sees a stored run that isn't running yet.
      if (isNew && !storeConsolidation(run.state)) {
        fail(id, canReadRecords() ? NOT_SAVED : UNREADABLE);
        return;
      }
      const { draft, plan } = store.get();
      store.set({
        run,
        startingId: null,
        runningId: id,
        liveProgress: {},
        elsewhereId: null,
        isElsewhereKnown: true,
        // It isn't a draft anymore, which also unmounts its planner.
        ...(draft?.request.id === id ? { draft: null, plan: NO_PLAN, form: null } : { draft, plan }),
      });
      window.addEventListener("beforeunload", askBeforeLeaving);
      execution.load(run.state);
      try {
        await execute();
      } finally {
        ended = execution.currentState();
      }
    } catch (error) {
      console.error("[run] failed", error);
      fail(id, FAILED);
    } finally {
      window.removeEventListener("beforeunload", askBeforeLeaving);
      release?.();
      lockChanges++;
      store.busyId = null;
      store.set({ startingId: null, runningId: null, liveProgress: {} });
      // This run was the other one for whoever clicked in the meantime.
      if (store.get().startError?.id !== id) clearErrorAbout("other-run");
      void refreshLock();
    }
    if (!ended) return;
    for (const listener of [...store.endListeners]) {
      try {
        listener(ended);
      } catch (error) {
        console.error("[run] a listener failed", error);
      }
    }
  };

  const goOn = (id: string) => perform(id, () => prepareContinue(id, "continue"));
  const actions: RunActions = {
    openDraft: (request) => {
      if (store.get().draft?.request === request) {
        store.set({ startError: null });
        return;
      }
      store.set({
        isEngineOn: true,
        draft: { request, revision: ++revision },
        plan: NO_PLAN,
        form: request.form ?? null,
        startError: null,
      });
    },
    start: async () => {
      const shown = startablePlan(store.get());
      if (shown) await perform(shown.id, () => prepareStart(shown.id, shown));
    },
    resume: goOn,
    retry: goOn,
    skip: (id) => perform(id, () => prepareContinue(id, "skip")),
    replan: () => {
      store.set({ startError: null });
      void engine.replan?.();
    },
    updateForm: (update, { isAutomatic = false } = {}) => {
      const form = store.get().form;
      const next = update(form ?? EMPTY_FORM);
      if (next === form) return;
      // Made for the wallets of now: the form's guard writes which those are.
      store.set({ form: isAutomatic ? next : { ...next, madeFor: undefined } });
    },
    forgetForm: () => {
      if (store.get().form) store.set({ form: null });
    },
  };

  const onWalletChange = () => clearErrorAbout("wallet");
  const onCrash = () => {
    if (store.busyId !== null) fail(store.busyId, CRASHED);
  };

  return { store, actions, engine, followOtherRun, onWalletChange, onCrash, onMount, onUnmount };
}

/**
 * The runs of this tab. Outside React, because a run goes on when the person leaves the app pages, which unmounts the
 * provider, and it has to be found again when they come back.
 */
let tabRuns: TabRuns | null = null;

export function getTabRuns(): TabRuns {
  // While prerendering every render gets its own empty one, and nothing is kept.
  if (typeof window === "undefined") return createTabRuns();
  tabRuns ??= createTabRuns();
  return tabRuns;
}

/** Makes the next provider start from nothing, for tests. An execution that is going on isn't stopped. */
export function forgetTabRuns() {
  window.removeEventListener("beforeunload", askBeforeLeaving);
  tabRuns = null;
}

interface PreparedRun {
  /** It still has to be stored. */
  isNew: boolean;
  run: NonNullable<RunSnapshot["run"]>;
  execution: Engine["execution"];
  execute: () => Promise<void>;
}
