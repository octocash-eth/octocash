import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { type Address, getAddress, isAddress } from "viem";
import type { SafeAccount } from "~/lib/accounts";
import { limitConcurrency } from "~/lib/concurrency";
import { useConnectedAddresses } from "./use-connected-addresses";
import {
  keepKnown,
  lastKnown,
  PROBE_CONCURRENCY,
  type ProbedSafe,
  probeFailedChains,
  probeSafeAccount,
  unknownChainIds,
} from "./use-owned-safes";

/** How long an answer of the service is new enough. */
export const STALE_MS = 60_000;

/** The same for the same addresses, whatever their order and case. */
export const addressesKey = (addresses: readonly Address[]): string =>
  addresses
    .map((address) => address.toLowerCase())
    .sort()
    .join(",");

/** Every Safe that was read, whoever is connected. */
export const PROBED_SAFE = "safe-account";

/** What was read of one Safe. Who is connected decides what they control, so it is part of the key. */
export const probedSafeKey = (address: Address, connected: readonly Address[]) => [
  PROBED_SAFE,
  address.toLowerCase(),
  addressesKey(connected),
];

/**
 * How far the check of one Safe got. "read" has an answer, which lacks `failedChainIds`; "unread" has none, because the
 * service failed or there is no connection.
 */
export interface SafeCheck {
  status: "loading" | "unread" | "read";
  /** Networks that didn't answer the last time. Planning can't use the Safe there. */
  failedChainIds: number[];
}

const NOTHING_FAILED: number[] = [];

/**
 * Hydrates the user's enabled Safes (persisted as bare addresses in
 * localStorage) back into full `SafeAccount`s by probing each address on
 * every supported chain. This is what lets the app use a Safe enabled in a
 * previous session without re-running owner discovery — Refresh Safes on the
 * Safes page discovers, this hook only verifies what was already opted in.
 */
export function useEnabledSafeAccounts(enabledAddresses: readonly string[]): {
  /** With only the networks that answered the last time. */
  safes: SafeAccount[];
  /** The same Safes, with what the networks that fail now said before. Only to show. */
  shownSafes: SafeAccount[];
  /** Lowercase addresses of the Safes for which nothing is known of some network, not even from earlier. */
  partlyRead: ReadonlySet<string>;
  /** By lowercase address. Each Safe is judged on its own. */
  checks: ReadonlyMap<string, SafeCheck>;
  /** Something didn't answer, other than a network that said before that the Safe isn't there. */
  hasUnchecked: boolean;
  isLoading: boolean;
  isFetching: boolean;
  /** Asks again for what didn't answer. */
  refetch: () => void;
} {
  const connectedAddresses = useConnectedAddresses();
  const client = useQueryClient();

  // Stored lowercase; the Safe Transaction Service rejects non-checksummed
  // addresses (422), so re-checksum before probing. Garbage entries are
  // dropped rather than failing the whole hydration.
  const safeAddresses = useMemo(
    () => [...new Set(enabledAddresses.filter((address) => isAddress(address)).map((address) => getAddress(address)))],
    [enabledAddresses],
  );

  // A treasury signer with many Safes would otherwise be throttled.
  const [inTurn] = useState(() => limitConcurrency(PROBE_CONCURRENCY));

  const { answers, isFetching } = useQueries({
    queries: safeAddresses.map((address) => {
      const queryKey = probedSafeKey(address, connectedAddresses);
      return {
        queryKey,
        queryFn: () =>
          inTurn(async () => {
            const before = client.getQueryData<ProbedSafe>(queryKey);
            const isNew = before !== undefined && Date.now() - before.safe.fetchedAt < STALE_MS;
            const now =
              isNew && before.failedChainIds.length > 0
                ? await probeFailedChains(before, connectedAddresses)
                : await probeSafeAccount(address, connectedAddresses);
            // A search can have read it meanwhile.
            return keepKnown(client.getQueryData<ProbedSafe>(queryKey), now);
          }),
        enabled: connectedAddresses.length > 0,
        staleTime: STALE_MS,
      };
    }),
    // Apart, so that a check that finds nothing new leaves the list as it is.
    combine: (results) => ({
      answers: results.map(({ data, isError, isPaused }) => ({ data, hasFailed: isError || isPaused })),
      isFetching: results.some(({ isFetching }) => isFetching),
    }),
  });

  const read = useMemo(() => {
    const probes = answers.flatMap(({ data }) => (data ? [data] : []));
    return {
      safes: probes.map(({ safe }) => safe),
      shownSafes: probes.map(lastKnown),
      partlyRead: new Set(
        probes.filter((probe) => unknownChainIds(probe).length > 0).map(({ safe }) => safe.address.toLowerCase()),
      ),
      hasUnchecked: answers.some(({ data, hasFailed }) =>
        data ? data.failedChainIds.some((chainId) => data.kept[chainId] !== null) : hasFailed,
      ),
      checks: new Map(
        safeAddresses.map((address, index): [string, SafeCheck] => {
          const { data, hasFailed } = answers[index];
          const status = data ? "read" : hasFailed ? "unread" : "loading";
          return [address.toLowerCase(), { status, failedChainIds: data?.failedChainIds ?? NOTHING_FAILED }];
        }),
      ),
    };
  }, [answers, safeAddresses]);

  return {
    ...read,
    isLoading: connectedAddresses.length > 0 && [...read.checks.values()].some(({ status }) => status === "loading"),
    isFetching,
    refetch: () => {
      for (const address of safeAddresses) {
        const check = read.checks.get(address.toLowerCase());
        if (check?.status === "read" && check.failedChainIds.length === 0) continue;
        void client.refetchQueries({ queryKey: probedSafeKey(address, connectedAddresses), exact: true });
      }
    },
  };
}
