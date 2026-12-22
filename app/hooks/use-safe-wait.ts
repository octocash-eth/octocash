import { type QueryClient, queryOptions, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import {
  lookAgainAfter,
  readSafeFacts,
  type SafeFacts,
  type SafeRequest,
  type SafeWait,
  safeRequestOf,
  safeWaitFrom,
} from "~/lib/safe-wait";
import type { ConsolidationState } from "~/lib/types";
import { useConnectedAddresses } from "./use-connected-addresses";

export type { SafeWait } from "~/lib/safe-wait";

const LOOK_AGAIN_MS = 15_000;

function subscribeToVisibility(listener: () => void) {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

/** Nobody looks at a hidden page, and the Safe service limits requests. */
export function useIsPageVisible(): boolean {
  return useSyncExternalStore(
    subscribeToVisibility,
    () => document.visibilityState !== "hidden",
    () => false,
  );
}

const factsQuery = (request: SafeRequest) => {
  const { record, stoppedAt = 0 } = request;
  return queryOptions({
    queryKey: ["safe-request", record.chainId, record.safeAddress.toLowerCase(), record.safeTxHash.toLowerCase()],
    queryFn: () => readSafeFacts(record),
    // What was just read for another page is new enough, but not what was read before the run stopped here.
    staleTime: ({ state }) => {
      const after = lookAgainAfter(request, state.data);
      const isFinal = after === Number.POSITIVE_INFINITY;
      return !isFinal && state.dataUpdatedAt < stoppedAt ? 0 : after - 1000;
    },
  });
};

/** Where the request of a stopped run stands, looked up again and again while the page shows. Null when it has none. */
export function useSafeWait(state: ConsolidationState | null): SafeWait | null {
  const connected = useConnectedAddresses();
  const isVisible = useIsPageVisible();
  const request = safeRequestOf(state);
  const { data } = useQuery({
    ...(request ? factsQuery(request) : { queryKey: ["safe-request"], queryFn: async (): Promise<SafeFacts> => ({}) }),
    enabled: request !== null && isVisible,
    refetchInterval: ({ state: { data: facts } }) => {
      const after = request ? lookAgainAfter(request, facts) : Number.POSITIVE_INFINITY;
      return after === Number.POSITIVE_INFINITY ? false : after;
    },
  });
  return request && safeWaitFrom(request, data, connected);
}

/** One after another, because the service limits requests. */
async function lookUp(client: QueryClient, requests: SafeRequest[], signal: AbortSignal): Promise<number> {
  for (const request of requests) {
    if (signal.aborted) break;
    await client.fetchQuery(factsQuery(request));
  }
  return Date.now();
}

/** The same for several runs, by run id. Runs without a request aren't in it. */
export function useSafeWaits(states: readonly ConsolidationState[]): ReadonlyMap<string, SafeWait> {
  const connected = useConnectedAddresses();
  const isVisible = useIsPageVisible();
  const client = useQueryClient();
  const requests = useMemo(
    () =>
      states.flatMap((state) => {
        const request = safeRequestOf(state);
        return request ? [{ id: state.id, request }] : [];
      }),
    [states],
  );
  useQuery({
    queryKey: ["safe-requests", requests.map(({ request }) => request.record.safeTxHash)],
    queryFn: ({ signal }) =>
      lookUp(
        client,
        requests.map(({ request }) => request),
        signal,
      ),
    enabled: requests.length > 0 && isVisible,
    refetchInterval: LOOK_AGAIN_MS,
  });
  // Only listens: the query above asks.
  const answers = useQueries({
    queries: requests.map(({ request }) => ({ ...factsQuery(request), enabled: false })),
    combine: (results) => results.map(({ data }) => data),
  });
  return useMemo(
    () =>
      new Map(
        requests.flatMap(({ id, request }, index) => {
          const wait = safeWaitFrom(request, answers[index], connected);
          return wait ? [[id, wait] as const] : [];
        }),
      ),
    [requests, answers, connected],
  );
}
