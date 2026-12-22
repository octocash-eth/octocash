import { useCallback, useEffect, useRef, useState } from "react";
import type { Account, Address, Chain, Hex, HttpTransport, WalletClient } from "viem";
import { mainnet } from "viem/chains";
import { useWalletClient } from "wagmi";
import { chains } from "~/data/supported-chains";
import { answerTo } from "~/lib/errors";
import { type ExecuteOptions, executeConsolidationPlan, type StepProgressEvent } from "~/lib/execution";
import { getNativeBalance } from "~/lib/gas";
import type { GoOnAnyway } from "~/lib/open-sends";
import { WAIT_STEPS } from "~/lib/run-record";
import {
  attestationStageMessage,
  chainNameOf,
  omnibridgeStageMessage,
  refuelStageMessage,
  safeStageMessage,
  settlingMessage,
  smartStageMessage,
} from "~/lib/step-progress";
import type { ConsolidationState, TransactionStep } from "~/lib/types";
import { useConsolidationRecords } from "./use-consolidation-records";

/**
 * Generic, step-type-agnostic feedback for an executing wait step. `RunSteps`
 * renders this as `{stage} · <timer> · {note}` without knowing the step type.
 */
export interface StepLiveProgress {
  /** When the wait step entered `executing` (drives the elapsed timer). */
  startedAt: number;
  /** Primary line, e.g. "Delivering gas to Base…" / "1 of 2 owners have signed". */
  stage: string;
  /** Optional secondary note, e.g. "Gas received on Base ✓". */
  note?: string;
}

/** Transient, non-persisted execution feedback keyed by step id. */
export type LiveProgress = Record<string, StepLiveProgress>;

/** What a wait step shows before its first progress event: the same line that event gives. */
function firstStage(step: TransactionStep): string {
  if (step.type === "attestation") return attestationStageMessage();
  // An exit waits on mainnet, as the executor does.
  if (step.type === "gnosis-wait") return omnibridgeStageMessage(step.chainId === mainnet.id ? "exit" : "enter");
  return refuelStageMessage([]);
}

/** What "Continue anyway" answers on the page of this stopped run. */
export const answerOf = (state: ConsolidationState, forget = false): GoOnAnyway =>
  answerTo(state.plan.find(({ status }) => status === "failed")?.error, forget);

/**
 * The last failed step with the others of its batch: members of a batch group
 * execute as one atomic transaction, so retry and skip act on all of them.
 */
function lastFailedIds(state: ConsolidationState): Set<string> {
  const failed = [...state.plan].reverse().find((step) => step.status === "failed");
  if (!failed) return new Set();
  const batchId = failed.execution?.batchId;
  if (!batchId) return new Set([failed.id]);
  return new Set(state.plan.filter((step) => step.execution?.batchId === batchId).map((step) => step.id));
}

/** The run with its last failed step ready to be tried again; null when nothing failed. */
export function withRetry(state: ConsolidationState): ConsolidationState | null {
  const affected = lastFailedIds(state);
  if (affected.size === 0) return null;
  return {
    ...state,
    // Preserve `retryHints` (carried on the failed step) through the spread
    // so the next execution attempt replaces the pending tx at the same
    // nonce with a doubled bid. Cleared on success in execution.ts.
    plan: state.plan.map((step) =>
      affected.has(step.id) ? { ...step, status: "pending" as const, error: undefined } : step,
    ),
    results: Object.fromEntries(Object.entries(state.results).filter(([id]) => !affected.has(id))),
    status: "ready",
    currentStepIndex: state.plan.findIndex((step) => affected.has(step.id)),
    updatedAt: Date.now(),
  };
}

/** The run with its last failed step left out; null when nothing failed, or when that is the payment, which never is. */
export function withSkip(state: ConsolidationState): ConsolidationState | null {
  const affected = lastFailedIds(state);
  if (affected.size === 0) return null;
  if (state.plan.some((step) => affected.has(step.id) && step.exactAmount !== undefined)) return null;
  const skipped = state.plan
    .filter((step) => affected.has(step.id))
    .map((step) => [
      step.id,
      {
        stepId: step.id,
        chainId: step.chainId,
        status: "skipped" as const,
        skipReason: "Skipped by user after failure",
      },
    ]);
  return {
    ...state,
    plan: state.plan.map((step) => (affected.has(step.id) ? { ...step, status: "skipped" as const } : step)),
    results: { ...state.results, ...Object.fromEntries(skipped) },
    // Skip exactly one failed step (or its whole batch): resume just after it.
    // The executor always pauses on the next failure, so we never run the
    // remainder of the plan unattended.
    currentStepIndex: state.plan.reduce((last, step, index) => (affected.has(step.id) ? index : last), 0) + 1,
    status: "ready",
    updatedAt: Date.now(),
  };
}

interface UseConsolidationExecutionOptions {
  state: ConsolidationState | null;
  onComplete?: (state: ConsolidationState) => void;
  /**
   * Stores every state of the run, instead of `saveConsolidation`. Returns false when it couldn't be stored, and then
   * nothing is sent that depends on it (see `ExecuteOptions.onInterimState`).
   */
  save?: (state: ConsolidationState) => boolean;
  /**
   * Gets every change of the state and of the live progress, without a render in between. An execution goes on after
   * this hook unmounts, and so do these calls.
   */
  onChange?: (change: { state?: ConsolidationState; liveProgress?: LiveProgress }) => void;
  /** Gets what the execution threw. A step that fails doesn't throw: that is in the state. */
  onError?: (error: unknown) => void;
}

export function useConsolidationExecution({
  state: initialState,
  onComplete,
  save,
  onChange,
  onError,
}: UseConsolidationExecutionOptions) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const [state, setState] = useState<ConsolidationState | null>(initialState);
  // The same state without waiting for a render, so that `load` can be followed by an action right away.
  const stateRef = useRef(initialState);
  const updateState = useCallback((next: ConsolidationState | null) => {
    if (next === stateRef.current) return;
    stateRef.current = next;
    setState(next);
    if (next) onChangeRef.current?.({ state: next });
  }, []);
  const executingRef = useRef(false);
  const [isExecuting, setIsExecuting] = useState(false);
  // Transient bridge feedback. Deliberately NOT part of ConsolidationState:
  // it churns on every poll and must never hit saveConsolidation/localStorage.
  const [liveProgress, setLiveProgress] = useState<LiveProgress>({});
  const progressRef = useRef(liveProgress);
  const updateProgress = useCallback((change: (prev: LiveProgress) => LiveProgress) => {
    const next = change(progressRef.current);
    if (next === progressRef.current) return;
    progressRef.current = next;
    setLiveProgress(next);
    onChangeRef.current?.({ liveProgress: next });
  }, []);
  const { data: walletClient } = useWalletClient();
  const { saveConsolidation } = useConsolidationRecords();
  const saveRef = useRef<(state: ConsolidationState) => unknown>(save ?? saveConsolidation);
  saveRef.current = save ?? saveConsolidation;

  // Raw per-refuel delivery state kept outside React state so successive polls
  // can recompute the aggregated stage without the structured data leaking into
  // the generic StepLiveProgress the UI consumes. Keyed stepId → txHash.
  const refuelsRef = useRef<
    Record<string, Record<string, { fromChainId: number; toChainId: number; delivered: boolean }>>
  >({});

  // Step progress fed from executeStep's awaited waits via the ExecuteOptions
  // side-channel (the generator can't yield mid-step). Maps each raw event to a
  // human-readable `stage` string; `startedAt`/`note` are preserved.
  const handleStepProgress = useCallback((e: StepProgressEvent) => {
    updateProgress((prev) => {
      // Safe/smart events fan out to every member of the batch group: batched
      // steps sign, wait, and execute together, so their rows advance together.
      if (e.kind === "safe" || e.kind === "smart") {
        const stage =
          e.kind === "safe" ? safeStageMessage(e.phase, e.confirmed, e.threshold) : smartStageMessage(e.phase);
        const next = { ...prev };
        for (const stepId of e.stepIds) {
          const entry = next[stepId] ?? { startedAt: Date.now(), stage: "" };
          next[stepId] = { ...entry, stage };
        }
        return next;
      }

      const entry = prev[e.stepId] ?? { startedAt: Date.now(), stage: "" };
      let stage: string;
      if (e.kind === "refuel") {
        const byTx = { ...(refuelsRef.current[e.stepId] ?? {}) };
        byTx[e.txHash] = { fromChainId: e.fromChainId, toChainId: e.toChainId, delivered: e.delivered };
        refuelsRef.current[e.stepId] = byTx;
        stage = refuelStageMessage(Object.values(byTx));
      } else if (e.kind === "settling") {
        stage = settlingMessage(e.chainId);
      } else if (e.kind === "omnibridge") {
        stage = omnibridgeStageMessage(e.direction);
      } else {
        stage = attestationStageMessage();
      }
      return { ...prev, [e.stepId]: { ...entry, stage } };
    });
  }, []);

  // Seed startedAt + a default stage the moment a wait step starts executing
  // (so the timer counts the pre-first-poll seconds too); drop a step's entry
  // once it is no longer executing so the sub-line disappears on
  // success/failure. Step-type-agnostic: covers every member of WAIT_STEPS.
  const syncProgressForState = useCallback((s: ConsolidationState) => {
    updateProgress((prev) => {
      const activeWaits = new Map(
        s.plan.filter((st) => WAIT_STEPS.has(st.type) && st.status === "executing").map((st) => [st.id, st] as const),
      );
      // Signing and sending for a Safe happens INSIDE regular tx steps (swap/
      // bridge/transfer), not in WAIT_STEPS — retain any executing step's live
      // entry so "1 of 2 owners have signed" isn't wiped between events.
      const stillExecuting = new Set(s.plan.filter((st) => st.status === "executing").map((st) => st.id));
      let changed = false;
      const next: LiveProgress = { ...prev };
      for (const [id, step] of activeWaits) {
        if (!next[id]) {
          next[id] = { startedAt: Date.now(), stage: firstStage(step) };
          changed = true;
        }
      }
      for (const id of Object.keys(next)) {
        if (!activeWaits.has(id) && !stillExecuting.has(id)) {
          delete next[id];
          delete refuelsRef.current[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  // Sync incoming state from planning hook.
  // Guards against overwriting execution/terminal states: once execution
  // has started (status !== "ready"), only a new plan (different ID) can
  // replace the current state. This prevents a referentially-new but
  // logically-identical planning memo from resetting progress mid-execution.
  useEffect(() => {
    const accept = (prev: ConsolidationState | null) => {
      // No initial state: reset — unless execution has already advanced past
      // "ready". A mid-execution replan (wallet-key churn) nulls the planner's
      // state while the new query loads; wiping here would let the fresh
      // "ready" plan replace the live one via the different-ID branch below.
      if (initialState === null) return prev && prev.status !== "ready" ? prev : null;
      // Different ID: always accept the new state
      if (prev?.id !== initialState.id) return initialState;
      // Never overwrite a non-ready state (executing, paused, completed, partial)
      if (prev.status !== "ready") return prev;
      // Same ID, both ready: only accept if the incoming state is newer
      if (prev.updatedAt >= initialState.updatedAt) return prev;
      return initialState;
    };
    updateState(accept(stateRef.current));
  }, [initialState, updateState]);

  // Puts another run in place, e.g. one read from storage. Only between runs.
  const load = useCallback(
    (next: ConsolidationState) => {
      refuelsRef.current = {};
      updateProgress(() => ({}));
      updateState(next);
    },
    [updateState],
  );

  // Core execution helper
  const runExecution = useCallback(
    async (nextState: ConsolidationState, answer: Pick<ExecuteOptions, "askAgain" | "goOnAnyway"> = {}) => {
      // The ref also stops a second call that comes before the next render.
      if (!walletClient || executingRef.current) return;

      executingRef.current = true;
      setIsExecuting(true);
      try {
        // Consume the generator, updating UI and persisting on each yield
        const generator = executeConsolidationPlan(
          nextState,
          walletClient as WalletClient<HttpTransport, Chain, Account>,
          {
            onStepProgress: handleStepProgress,
            ...answer,
            // Mid-step persistence: a freshly-POSTed Safe proposal must
            // survive a tab close even though the generator only yields
            // between steps.
            onInterimState: (interimState) => {
              updateState(interimState);
              return saveRef.current(interimState);
            },
          },
        );

        let finalState: ConsolidationState = nextState;

        for await (const updatedState of generator) {
          // Update UI immediately
          updateState(updatedState);
          // Seed/clear the elapsed timer as gas-topup-wait steps start/finish
          syncProgressForState(updatedState);

          // Persist to storage
          saveRef.current(updatedState);

          finalState = updatedState;
        }

        if (finalState.status === "completed" || finalState.status === "partial" || finalState.status === "paused") {
          onComplete?.(finalState);
        }
      } catch (err) {
        console.error("Execution error:", err);
        onErrorRef.current?.(err);
      } finally {
        executingRef.current = false;
        setIsExecuting(false);
      }
    },
    [walletClient, onComplete, handleStepProgress, syncProgressForState, updateState],
  );

  // Public actions
  const executeOrResume = useCallback(
    async (answer?: Pick<ExecuteOptions, "goOnAnyway">) => {
      if (stateRef.current) await runExecution(stateRef.current, answer);
    },
    [runExecution],
  );

  const runChanged = useCallback(
    async (
      change: (state: ConsolidationState) => ConsolidationState | null,
      answer?: Pick<ExecuteOptions, "askAgain" | "goOnAnyway">,
    ) => {
      const next = stateRef.current && !executingRef.current ? change(stateRef.current) : null;
      if (!next) return;
      updateState(next);
      saveRef.current(next);
      await runExecution(next, answer);
    },
    [runExecution, updateState],
  );
  const retryFailedStep = useCallback(() => runChanged(withRetry), [runChanged]);
  /** Goes on with a new request for the one in a Safe with this hash, once the chain shows that it is over. */
  const askAgain = useCallback(
    (safeTxHash: Hex) => runChanged((state) => withRetry(state) ?? state, { askAgain: safeTxHash }),
    [runChanged],
  );
  /**
   * The answer to the question about earlier sends that the run stopped with, only for the ones it named. `forget`: they
   * aren't in the wallet.
   */
  const goOnAnyway = useCallback(
    (forget = false) =>
      runChanged(withRetry, { goOnAnyway: stateRef.current ? answerOf(stateRef.current, forget) : undefined }),
    [runChanged],
  );
  const skipFailedStep = useCallback(() => runChanged(withSkip), [runChanged]);

  // Independent on-chain "gas arrived" note: while a gas-topup-wait step is
  // executing, poll each destination's native balance and surface it as the
  // step's generic `note`. The executor's own balance-based delivery wait
  // stays the source of truth for step completion — this only enriches the
  // displayed copy (any balance increase, even below the delivery threshold).
  // destKey + stepId key the effect so it re-runs only when the active step /
  // destinations change.
  const activeWaitStep =
    state?.status === "executing"
      ? state.plan.find((s) => s.type === "gas-topup-wait" && s.status === "executing")
      : undefined;
  const waitStepId = activeWaitStep?.id;
  const destKey = (activeWaitStep?.gasTopUpDestinations ?? [])
    .map((d) => `${d.chainId}:${d.address}`)
    .sort()
    .join("|");

  useEffect(() => {
    if (!destKey || !waitStepId) return;

    const dests = destKey.split("|").map((s) => {
      const [c, a] = s.split(":");
      return { chainId: Number(c), address: a as Address };
    });

    let cancelled = false;
    const baseline = new Map<string, bigint>();
    const arrived = new Set<number>();

    const tick = async () => {
      await Promise.all(
        dests.map(async ({ chainId, address }) => {
          const chain = chains[chainId as keyof typeof chains];
          if (!chain) return;
          try {
            const balance = await getNativeBalance(chain as Chain, address);
            if (cancelled || arrived.has(chainId)) return;
            const k = `${chainId}:${address}`;
            if (!baseline.has(k)) {
              baseline.set(k, balance);
              return;
            }
            if (balance > (baseline.get(k) ?? 0n)) {
              arrived.add(chainId);
              const note = `Gas received on ${[...arrived].map(chainNameOf).join(" + ")} ✓`;
              updateProgress((prev) =>
                prev[waitStepId] ? { ...prev, [waitStepId]: { ...prev[waitStepId], note } } : prev,
              );
            }
          } catch {
            // Transient RPC error — ignore and retry on the next tick.
          }
        }),
      );
    };

    void tick();
    const id = setInterval(() => void tick(), 5_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [destKey, waitStepId]);

  return {
    state,
    isExecuting,
    /** The latest state, also between renders. */
    currentState: useCallback(() => stateRef.current, []),
    load,
    executeOrResume,
    retryFailedStep,
    askAgain,
    goOnAnyway,
    skipFailedStep,
    liveProgress,
  };
}
