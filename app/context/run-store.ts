import type { Address } from "viem";
import { type LiveProgress, withRetry, withSkip } from "~/hooks/use-consolidation-execution";
import { findRecord } from "~/lib/consolidation-store";
import type { PlanningPhase } from "~/lib/planning-progress";
import { hasToClaim, runOutcome } from "~/lib/run-outcome";
import { type DashboardForm, missingSigners, type RunRequest } from "~/lib/run-record";
import { type RunScope, runScope } from "~/lib/run-scope";
import type { ConsolidationState } from "~/lib/types";

export type RunPhase =
  | "missing"
  | "planning"
  | "plan-error"
  | "review"
  | "running"
  | "running-elsewhere"
  | "paused"
  | "done";

export interface RunView {
  phase: RunPhase;
  /** The plan during review, and the run after that. */
  state: ConsolidationState | null;
  /** Null for a run that wasn't started in this tab. */
  request: RunRequest | null;
  planningPhase: PlanningPhase | null;
  planError: string;
  /** Planning found that the payment would get less than its amount: by this much, in its token's units. */
  planMissing: bigint | null;
  planWarnings: string[];
  attemptCount: number;
  liveProgress: LiveProgress;
  /** Wallets to connect before this can start or go on. */
  missingSigners: Address[];
  /** For a paused run: something failed, and without it no wallet is missing. */
  canSkip: boolean;
  startError: string | null;
  /** Its start, resume, retry or skip is being prepared. The phase is still the one from before. */
  isStarting: boolean;
  /** We don't know yet whether another tab is busy with it, so "paused" may turn out to be "running-elsewhere". */
  isChecking: boolean;
  /**
   * A paused run that a tab of the version before this one may still be running: that version doesn't take the lock.
   * It is executing, saved by that version (no `kind`), and not long ago.
   */
  mayRunInOlderTab: boolean;
}

/** How long after its last save a run of the version before may still be going on in a tab of its own. */
const OLDER_TAB_MS = 30 * 60_000;

/** The draft's plan as the planning hook has it. */
export interface DraftPlan {
  state: ConsolidationState | null;
  isPlanning: boolean;
  phase: PlanningPhase | null;
  error: string;
  /** With the error, when it is that a payment falls short: by how much, in its token's units. */
  missing: bigint | null;
  warnings: string[];
  attemptCount: number;
}

export interface RunSnapshot {
  /** Set once a wallet is needed, so pages that never open or run anything don't mount the machinery. */
  isEngineOn: boolean;
  /** The plan being made or reviewed. Gone once it has started. `revision` tells two drafts with the same id apart. */
  draft: { request: RunRequest; revision: number } | null;
  plan: DraftPlan;
  /**
   * What is chosen on the dashboard and in each Safe, by `scopeKey`, also while a draft of it is reviewed. One goes when
   * its draft starts, all of them when the wallets change.
   */
  forms: Readonly<Record<string, DashboardForm>>;
  /** The last run of this tab. */
  run: { state: ConsolidationState; request: RunRequest | null; warnings: string[] } | null;
  /** The run that is being prepared: waiting for the lock, the wallet and the balances. */
  startingId: string | null;
  /** The run this tab is busy with now. */
  runningId: string | null;
  liveProgress: LiveProgress;
  /** The last run that the person saw stopped: paused or over, on its own page. */
  seenId: string | null;
  /** The run another tab is busy with. */
  elsewhereId: string | null;
  /** Whether `elsewhereId` has been looked up. */
  isElsewhereKnown: boolean;
  /** With a `cause` it goes away by itself, once that is over. */
  startError: { id: string; message: string; cause?: "wallet" | "other-run" } | null;
}

export const NO_PLAN: DraftPlan = {
  state: null,
  isPlanning: true,
  phase: null,
  error: "",
  missing: null,
  warnings: [],
  attemptCount: 0,
};

const EMPTY: RunSnapshot = {
  isEngineOn: false,
  draft: null,
  plan: NO_PLAN,
  forms: {},
  run: null,
  startingId: null,
  runningId: null,
  liveProgress: {},
  seenId: null,
  elsewhereId: null,
  isElsewhereKnown: false,
  startError: null,
};

/**
 * Holds what this tab knows about its draft and run. A store instead of context
 * state, so that progress only renders the components that read it.
 */
export class RunStore {
  private snapshot = EMPTY;
  private readonly listeners = new Set<() => void>();

  /** The run being started, continued or going on. Set before anything is awaited, so a second call sees it. */
  busyId: string | null = null;
  readonly endListeners = new Set<(state: ConsolidationState) => void>();

  readonly get = () => this.snapshot;
  readonly getServer = () => EMPTY;
  readonly set = (change: Partial<RunSnapshot>) => {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of [...this.listeners]) listener();
  };
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

/** The plan that can be started: the one on screen during review. */
export function startablePlan({ draft, plan }: RunSnapshot): ConsolidationState | null {
  return draft && !plan.isPlanning && !plan.error ? plan.state : null;
}

/** The wallets to connect before a stored run can go on, or go on without what failed; null when nothing failed. */
export function missingToGoOn(
  state: ConsolidationState,
  action: "continue" | "skip",
  connected: readonly Address[],
): Address[] | null {
  const next = action === "skip" ? withSkip(state) : (withRetry(state) ?? state);
  return next && missingSigners(next, connected);
}

/**
 * The last run of this tab when it stopped before it was done. It doesn't keep another run from starting, but
 * `toClaim` says whether money waits in a bridge.
 */
export function pausedRunOf(
  { run, runningId, elsewhereId }: RunSnapshot,
  records: Record<string, ConsolidationState>,
): PausedRun | null {
  if (!run || runningId !== null) return null;
  const { id } = run.state;
  const stored = findRecord(records, id);
  if (!stored || stored.status === "completed" || stored.status === "partial" || elsewhereId === id) return null;
  let scope: RunScope = { kind: "accounts" };
  try {
    scope = runScope(stored);
  } catch {
    // A record too damaged to say whose it is: it is shown as the accounts'.
  }
  let toClaim = false;
  try {
    toClaim = hasToClaim(stored, runOutcome(stored));
  } catch {
    // Nothing certain to say about its money.
  }
  return { id, kind: stored.kind ?? "consolidation", scope, toClaim };
}

/** The last run of this tab when it paused or is over, until the person sees that on its page. */
export function unseenRunOf(snapshot: RunSnapshot, records: Record<string, ConsolidationState>): string | null {
  const { run, runningId, seenId } = snapshot;
  if (!run || runningId !== null || run.state.id === seenId) return null;
  const status = findRecord(records, run.state.id)?.status;
  const isOver = status === "completed" || status === "partial";
  return isOver || pausedRunOf(snapshot, records) ? run.state.id : null;
}

/** This tab's last run, which is paused. */
export interface PausedRun {
  id: string;
  kind: "consolidation" | "payment";
  /** Whose money it uses. */
  scope: RunScope;
  /** Money left over a bridge and still has to be claimed. */
  toClaim: boolean;
}

/** What to show for a run, from this tab's snapshot and the stored records. */
export function viewOf(
  id: string | null,
  snapshot: RunSnapshot,
  records: Record<string, ConsolidationState>,
  connected: readonly Address[],
): RunView {
  const { draft, plan, run, startError } = snapshot;
  const own = id !== null && run?.state.id === id ? run : null;
  const view: RunView = {
    phase: "missing",
    state: null,
    request: own?.request ?? null,
    planningPhase: null,
    planError: "",
    planMissing: null,
    planWarnings: own?.warnings ?? NO_PLAN.warnings,
    attemptCount: 0,
    liveProgress: EMPTY.liveProgress,
    missingSigners: [],
    canSkip: false,
    startError: startError && startError.id === id ? startError.message : null,
    isStarting: id !== null && snapshot.startingId === id,
    isChecking: false,
    mayRunInOlderTab: false,
  };
  if (id === null) return view;

  if (own && snapshot.runningId === id) {
    return { ...view, phase: "running", state: own.state, liveProgress: snapshot.liveProgress };
  }

  const stored = findRecord(records, id);
  // A stored run goes before a draft with its id: it may have sent something.
  if (!stored && draft?.request.id === id) {
    const state = startablePlan(snapshot);
    const failed = plan.error !== "" && !plan.isPlanning;
    return {
      ...view,
      phase: state ? "review" : failed ? "plan-error" : "planning",
      state,
      request: draft.request,
      planningPhase: plan.phase,
      planError: failed ? plan.error : "",
      planMissing: failed ? plan.missing : null,
      planWarnings: plan.warnings,
      attemptCount: plan.attemptCount,
      missingSigners: state ? missingSigners(state, connected) : [],
    };
  }

  if (!stored) return view;
  if (stored.status === "completed" || stored.status === "partial") return { ...view, phase: "done", state: stored };
  if (snapshot.elsewhereId === id) return { ...view, phase: "running-elsewhere", state: stored };
  return {
    ...view,
    phase: "paused",
    state: stored,
    missingSigners: missingToGoOn(stored, "continue", connected) ?? [],
    // Without any wallet nothing can go on.
    canSkip: connected.length > 0 && missingToGoOn(stored, "skip", connected)?.length === 0,
    // While this tab has the lock, no other tab can be running it.
    isChecking: !snapshot.isElsewhereKnown && snapshot.runningId === null,
    mayRunInOlderTab:
      stored.kind === undefined && stored.status === "executing" && Date.now() - stored.updatedAt < OLDER_TAB_MS,
  };
}
