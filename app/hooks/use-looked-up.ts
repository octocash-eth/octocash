import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import { type Address, withTimeout } from "viem";
import { useConfig } from "wagmi";
import { getCallsStatus } from "wagmi/actions";
import { type HistoryEntry, toHistoryEntry } from "~/lib/history-entry";
import { lookUpStep, stepsToLookUp, withAnswers } from "~/lib/look-up";
import type { ConsolidationState, StepAnswer, TransactionStep } from "~/lib/types";
import { useConnectedAddresses } from "./use-connected-addresses";
import { useIsPageVisible } from "./use-safe-wait";

const LOOK_AGAIN_MS = 30_000;
/** What hasn't come by now hardly ever does, and looking for it takes many requests. */
const RECENT_MS = 60 * 60_000;
const LATER_MS = 10 * 60_000;

let last: Promise<unknown> = Promise.resolve();
const LONG_MS = 90_000;

/** One after another: a long History would ask the network too much at once. One without an answer doesn't stop the rest. */
function inTurn<T>(look: () => Promise<T>): Promise<T> {
  const next = last.then(() =>
    withTimeout(look, { timeout: LONG_MS, errorInstance: new Error("The look took too long") }),
  );
  last = next.catch(() => undefined);
  return next;
}

const isFinal = (answer: StepAnswer | undefined) =>
  answer?.kind === "not-sent" || (answer?.kind === "sent" && answer.isFinal);

/**
 * The runs with what the chain says about their steps that may have been sent, looked up again while the page shows. A
 * run without such a step is given back as it is.
 */
export function useLookedUp(states: readonly ConsolidationState[]): ConsolidationState[] {
  const config = useConfig();
  const isVisible = useIsPageVisible();
  const connected = useConnectedAddresses();
  const asked = useMemo(
    () => states.flatMap((state) => stepsToLookUp(state).map((step) => ({ state, step }))),
    [states],
  );

  // Asks a smart wallet what became of its calls, and can't ask it for anything else.
  const wallet = { getCallsStatus: ({ id }: { id: string }) => getCallsStatus(config, { id }) };
  const walletFor = async (address: Address) =>
    connected.some((one) => one.toLowerCase() === address.toLowerCase()) ? wallet : undefined;
  const answers = useQueries({
    queries: asked.map(({ state, step }: { state: ConsolidationState; step: TransactionStep }) => ({
      queryKey: ["was-sent", state.id, step.id, state.updatedAt, connected],
      queryFn: () => inTurn(() => lookUpStep(step, state, walletFor)),
      enabled: isVisible,
      staleTime: ({ state: { data } }: { state: { data?: StepAnswer } }) =>
        isFinal(data) ? Number.POSITIVE_INFINITY : LOOK_AGAIN_MS,
      refetchInterval: ({ state: { data } }: { state: { data?: StepAnswer } }) =>
        isFinal(data) ? (false as const) : Date.now() - state.updatedAt < RECENT_MS ? LOOK_AGAIN_MS : LATER_MS,
    })),
    combine: (results) => results.map(({ data }): StepAnswer => data ?? { kind: "checking" }),
  });

  return useMemo(() => {
    const byRun = new Map<string, Record<string, StepAnswer>>();
    for (const [index, { state, step }] of asked.entries()) {
      byRun.set(state.id, { ...byRun.get(state.id), [step.id]: answers[index] ?? { kind: "checking" } });
    }
    return states.map((state) => {
      const found = byRun.get(state.id);
      return found ? withAnswers(state, found) : state;
    });
  }, [states, asked, answers]);
}

/** The same for the entries of History. */
export function useLookedUpEntries(entries: readonly HistoryEntry[]): HistoryEntry[] {
  const connected = useConnectedAddresses();
  const states = useMemo(() => entries.map(({ state }) => state), [entries]);
  const lookedUp = useLookedUp(states);
  return useMemo(
    () =>
      entries.map((entry, index) => {
        const state = lookedUp[index];
        if (!state || state === entry.state) return entry;
        return toHistoryEntry(state, { connected, isRunning: () => false }) ?? entry;
      }),
    [entries, lookedUp, connected],
  );
}
