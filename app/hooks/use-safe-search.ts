import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { controlledChainIds, type SafeAccount } from "~/lib/accounts";
import { getSafeCreation } from "~/lib/api/safe-transaction-service";
import { mapWithConcurrency } from "~/lib/concurrency";
import { useConnectedAddresses } from "./use-connected-addresses";
import { PROBED_SAFE, probedSafeKey, STALE_MS } from "./use-enabled-safe-accounts";
import { useEnabledSafes } from "./use-enabled-safes";
import {
  discoverSafesForOwner,
  isOnlyYours,
  keepKnown,
  lastKnown,
  PROBE_CONCURRENCY,
  type ProbedSafe,
  probeFailedChains,
  probeSafeAccount,
  SAFE_CHAIN_IDS,
  unknownChainIds,
} from "./use-owned-safes";

/** A Safe of the search, to show. */
export interface SearchedSafe {
  safe: SafeAccount;
  /** Networks that list it for a connected wallet, but didn't say who else signs. */
  unreadChainIds: number[];
  /** Of some network nothing is known. */
  isPartlyRead: boolean;
  /** See {@link isOnlyYours}. Fixed when it is first found; only lost later. */
  startsTicked: boolean;
}

export interface SafeSearch {
  /** The Safes that a connected wallet can sign for, each once. */
  safes: SearchedSafe[];
  /** Every network answered for every wallet, so there are no others. */
  isComplete: boolean;
}

interface Listed {
  probe: ProbedSafe;
  listedChainIds: number[];
  startsTicked: boolean;
}

/** What a search read, to go on from. */
interface Findings {
  at: number;
  /** Per wallet, the networks that didn't list its Safes. */
  unlisted: Map<Address, readonly number[]>;
  /** By lowercase address. */
  safes: Map<string, Listed>;
}

function shownSafe({ probe, listedChainIds, startsTicked }: Listed): SearchedSafe {
  const unknown = unknownChainIds(probe);
  return {
    safe: lastKnown(probe),
    unreadChainIds: listedChainIds.filter((chainId) => unknown.includes(chainId)).sort((a, b) => a - b),
    isPartlyRead: unknown.length > 0,
    startsTicked,
  };
}

/** Looks for the Safes of the connected wallets, only when asked, and stops when the page goes away. */
/** How long the checks of how the found Safes were made may take together. */
const CREATION_LIMIT_MS = 20_000;

export function useSafeSearch() {
  const connected = useConnectedAddresses();
  const client = useQueryClient();
  const [found, setFound] = useState<SafeSearch | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const running = useRef<AbortController | null>(null);
  const findings = useRef<Findings | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  // As it is when the search ends: another tab can add one meanwhile.
  const [enabledSafes] = useEnabledSafes();
  const added = useRef(enabledSafes);
  useEffect(() => {
    added.current = enabledSafes;
  }, [enabledSafes]);

  /** How a Safe was made never changes, so one answer is enough. */
  const creationOf = (chainId: number, address: Address) =>
    client.fetchQuery({
      queryKey: ["safe-creation", chainId, address.toLowerCase()],
      queryFn: () => getSafeCreation(chainId, address),
      // One that the service doesn't know yet can come later.
      staleTime: ({ state }) => (state.data ? Number.POSITIVE_INFINITY : 0),
      retry: false,
      // Without a connection it fails, instead of waiting for one.
      networkMode: "always",
    });

  const run = async (before: Findings | null) => {
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    const { signal } = controller;
    setIsSearching(true);

    const at = before?.at ?? Date.now();
    const probes = new Map<string, Promise<ProbedSafe>>();
    const probe = (address: Address, owner?: Address) => {
      signal.throwIfAborted();
      const key = address.toLowerCase();
      const asked = probes.get(key);
      if (asked) return asked;
      const known = before?.safes.get(key)?.probe;
      const probed = !known
        ? probeSafeAccount(address, connected, Date.now(), owner)
        : known.failedChainIds.length > 0
          ? probeFailedChains(known, connected)
          : Promise.resolve(known);
      probes.set(key, probed);
      return probed;
    };

    const listed = new Map<string, Set<number>>();
    const unlisted: Findings["unlisted"] = new Map();
    for (const [key, { listedChainIds }] of before?.safes ?? []) listed.set(key, new Set(listedChainIds));
    // One after another, because the service limits requests.
    for (const owner of connected) {
      const chainIds = before ? before.unlisted.get(owner) : SAFE_CHAIN_IDS;
      if (!chainIds) continue;
      try {
        const readSafe = (address: Address) => probe(address, owner);
        const answer = await discoverSafesForOwner(owner, connected, Date.now(), readSafe, chainIds);
        if (answer.unlistedChainIds.length > 0) unlisted.set(owner, answer.unlistedChainIds);
        for (const { safe, listedChainIds } of answer.safes) {
          const key = safe.address.toLowerCase();
          listed.set(key, new Set([...(listed.get(key) ?? []), ...listedChainIds]));
        }
      } catch (error) {
        if (!signal.aborted) console.warn("[safe] can't look for the Safes of a wallet", error);
        unlisted.set(owner, chainIds);
      }
      if (signal.aborted) return;
    }
    const earlier = [...(before?.safes.values() ?? [])].map(({ probe: { safe } }) => safe.address);
    await mapWithConcurrency(earlier, PROBE_CONCURRENCY, async (address) => {
      if (!signal.aborted) await probe(address);
    });
    if (signal.aborted) return;

    const last = findings.current?.safes ?? new Map<string, Listed>();
    const safes = new Map<string, Listed>();
    let isComplete = unlisted.size === 0;
    for (const [key, chainIds] of listed) {
      const now = await (probes.get(key) as Promise<ProbedSafe>);
      const queryKey = probedSafeKey(now.safe.address, connected);
      const known = keepKnown(client.getQueryData<ProbedSafe>(queryKey) ?? last.get(key)?.probe, now);
      client.setQueryData<ProbedSafe>(queryKey, known);
      if (known.failedChainIds.length > 0) isComplete = false;
      safes.set(key, {
        probe: known,
        listedChainIds: [...chainIds],
        startsTicked: last.get(key)?.startsTicked ?? true,
      });
    }
    // What was found the last time doesn't go away because something didn't answer now.
    if (!isComplete) for (const [key, one] of last) if (!safes.has(key)) safes.set(key, { ...one });
    const here = [...[...safes.values()].map(({ probe: { safe } }) => safe.address), ...added.current];
    // One limit for all of them together. What isn't known by then starts unticked.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outOfTime = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), CREATION_LIMIT_MS);
    });
    await mapWithConcurrency([...safes.values()], PROBE_CONCURRENCY, async (one) => {
      if (one.startsTicked && !signal.aborted) {
        one.startsTicked = await Promise.race([isOnlyYours(one.probe, here, creationOf), outOfTime]);
      }
    });
    clearTimeout(timer);
    if (signal.aborted) return;
    findings.current = { at, unlisted, safes };
    // An added Safe that the search missed shows something new as well, when what it shows is old.
    void client.refetchQueries({ queryKey: [PROBED_SAFE], type: "active", stale: true });
    setFound({
      safes: [...safes.values()]
        .map(shownSafe)
        .filter(({ safe, unreadChainIds }) => unreadChainIds.length > 0 || controlledChainIds(safe).length > 0),
      isComplete,
    });
    setIsSearching(false);
  };

  /** Also stops a search that is going on, so that it doesn't open again. */
  const close = () => {
    running.current?.abort();
    findings.current = null;
    setIsSearching(false);
    setFound(null);
  };

  return {
    found,
    isSearching,
    search: () => run(null),
    /** Asks only what didn't answer, unless the rest is old by now. */
    searchAgain: () => {
      const last = findings.current;
      return run(last && Date.now() - last.at < STALE_MS ? last : null);
    },
    close,
  };
}
