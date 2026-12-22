import { useQueries } from "@tanstack/react-query";
import * as React from "react";
import { type Address, formatUnits } from "viem";
import { usePriceMap, useRegisterPrices } from "~/context/token-price-provider";
import { chains } from "~/data/supported-chains";
import { useConsolidationRecords } from "~/hooks/use-consolidation-records";
import { type AccountsMap, accountFor, controlledOn } from "~/lib/accounts";
import {
  catalogTokenRefs,
  checkRoutableToUsdc,
  deloraPriceKey,
  discoverZerionTokens,
  extraTokenRefs,
  fetchDeloraTokensForChain,
  fetchTokenBalances,
  STAKED_TOKEN_REFS,
  type TokenRef,
  watchedTokensFromConsolidations,
} from "~/lib/api";
import { getChainName } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";

/** Chain IDs the wallet table cares about. */
const SUPPORTED_CHAIN_IDS = Object.keys(chains).map(Number);

interface WalletTokensOptions {
  addresses: readonly Address[];
  accounts?: AccountsMap;
  /** Zerion is only asked about these; about all `addresses` when not given. */
  discoverFor?: readonly Address[];
}

/** A query that has no answer yet, also when it waits for a connection. Not one that isn't asked. */
const isUnanswered = (query: { isPending: boolean; fetchStatus: string }) =>
  query.isPending && query.fetchStatus !== "idle";

export function useWalletTokens({ addresses, accounts, discoverFor = addresses }: WalletTokensOptions): {
  /** Allowed, reachable, highest value first. */
  tokens: TokenAmount[];
  /** USD value via the live Delora price; undefined without a price. */
  usdOf: (token: TokenAmount) => number | undefined;
  /** The price has not been answered yet; false once it turned out there is none. */
  isPricePending: (token: TokenAmount) => boolean;
  /** Some chain has not finished its first catalog scan. Extra tokens and prices may follow. */
  isLoading: boolean;
  /**
   * Every chain has answered once for these wallets, prices included, so a sum over `tokens` is not a partial one.
   * Stays true while refreshing. Tokens that only discovery or a routability check adds may still join later.
   */
  isTotalReady: boolean;
  isRefreshing: boolean;
  /** Some scan, price or check can still add a token. `isTotalReady` doesn't wait for all of them. */
  isStillReading: boolean;
  /** Chains of which the list or a balance couldn't be read. One scan reads all wallets, so this counts for each. */
  failedChainIds: readonly number[];
  /** Whether the tokens that only Zerion knows are found for this wallet. "missing" when that failed or wasn't asked. */
  discoveryOf: (address: string) => "busy" | "missing" | "done";
  error: string | null;
  refresh: () => void;
} {
  // Stable addresses key for query
  const addressesKey = React.useMemo(() => Array.from(addresses).sort().join(","), [addresses]);

  // Per-chain Delora `/v1/tokens` catalog fetches. The catalog is both the
  // token list the RPC balance scan checks and the routability filter. It is
  // global (independent of `addresses`), so the cache key omits them and is
  // shared across users.
  const deloraTokenListQueries = useQueries({
    queries: SUPPORTED_CHAIN_IDS.map((chainId) => ({
      queryKey: ["delora-token-list", chainId],
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchDeloraTokensForChain(chainId, signal),
      staleTime: 10 * 60_000, // catalog is stable, refresh sparingly
      // A list that timed out has already held up the total and Refresh for long enough.
      retry: (failureCount: number, error: Error) => failureCount < 3 && error.name !== "TimeoutError",
    })),
  });

  // Index per-chain so the row filter is O(1) per token.
  const deloraByChain = React.useMemo(() => {
    const m = new Map<number, (typeof deloraTokenListQueries)[number]>();
    SUPPORTED_CHAIN_IDS.forEach((id, i) => {
      m.set(id, deloraTokenListQueries[i]);
    });
    return m;
  }, [deloraTokenListQueries]);

  // Token discovery: one Zerion request per wallet, reused for a day across
  // reloads (see `discoverZerionTokens`). It only decides *which* tokens to
  // check — mainly ones outside the catalog; balances always come from the
  // RPC scans below, so refreshes never touch Zerion.
  const discoveryQueries = useQueries({
    queries: addresses.map((address) => ({
      queryKey: ["zerion-discovery", address.toLowerCase()],
      queryFn: () => discoverZerionTokens(address),
      enabled: discoverFor.includes(address),
      staleTime: Number.POSITIVE_INFINITY,
      retry: 1,
    })),
  });

  // Must-check list: tokens that consolidations on this device produced or
  // spent, so a swap's output shows up on the next refresh without Zerion.
  const { consolidations } = useConsolidationRecords();

  // What was read before a run changed something is old at once. This matters on mounting: a run can go on and end while
  // no dashboard is there to refresh.
  const lastRunAt = Math.max(0, ...consolidations.map((run) => run.updatedAt ?? 0));
  const balanceStaleTime = ({ state }: { state: { dataUpdatedAt: number } }) =>
    state.dataUpdatedAt <= lastRunAt ? 0 : 30_000;

  const extraSources: TokenRef[] = [
    ...STAKED_TOKEN_REFS,
    ...discoveryQueries.flatMap((q) => q.data ?? []),
    ...watchedTokensFromConsolidations(consolidations),
  ];

  // Balances are RPC-only: per chain, one balance-scanner pass over the whole
  // catalog for every wallet, plus a small pass over out-of-catalog tokens
  // (staked list, Zerion discoveries, consolidation tokens).
  const catalogBalanceQueries = useQueries({
    queries: SUPPORTED_CHAIN_IDS.map((chainId, i) => {
      const catalog = deloraTokenListQueries[i];
      return {
        queryKey: ["catalog-balances", chainId, addressesKey, catalog.dataUpdatedAt],
        queryFn: () =>
          fetchTokenBalances(chainId, addresses, catalog.data ? catalogTokenRefs(chainId, catalog.data) : []),
        enabled: addresses.length > 0 && catalog.isSuccess,
        staleTime: balanceStaleTime,
      };
    }),
  });

  const extraBalanceQueries = useQueries({
    queries: SUPPORTED_CHAIN_IDS.map((chainId, i) => {
      const catalog = deloraTokenListQueries[i];
      const refs = extraTokenRefs(chainId, catalog.isSuccess ? catalog.data : undefined, extraSources);
      return {
        queryKey: [
          "extra-balances",
          chainId,
          addressesKey,
          refs
            .map((r) => r.token.toLowerCase())
            .sort()
            .join(","),
        ],
        queryFn: () => fetchTokenBalances(chainId, addresses, refs),
        // Wait for the catalog to settle so catalog tokens aren't scanned twice.
        enabled: addresses.length > 0 && !catalog.isPending && refs.length > 0,
        staleTime: balanceStaleTime,
      };
    }),
  });
  const balanceQueries = [...catalogBalanceQueries, ...extraBalanceQueries];

  // Register every fetched token (visible *and* not-yet-admitted) with the
  // shared price context. Hidden candidates need a live price to drive the
  // routability probe, so we can't wait until after `isDeloraAllowed` filters
  // the list. Delora's pricing endpoint accepts many addresses per request,
  // so the cost of priceing the long tail is small.
  //
  // When a scan's key changes (a wallet was added, discovery found tokens)
  // `useQueries` starts a fresh observer with no data, and `keepPreviousData`
  // can't help: observers are matched by query hash. So each chain slot keeps
  // its last result and shows it while the replacement scan is in flight;
  // rows of wallets that are no longer connected are dropped.
  const lastBalances = React.useRef(new Map<number, TokenAmount[]>());
  const balancesSignature = balanceQueries.map((q) => `${q.dataUpdatedAt}:${q.isFetching}`).join(",");
  const allFetchedTokens = React.useMemo<TokenAmount[]>(() => {
    const connected = new Set(addresses.map((a) => a.toLowerCase()));
    const seen = new Set<string>();
    const out: TokenAmount[] = [];
    for (const [slot, q] of balanceQueries.entries()) {
      if (q.data) lastBalances.current.set(slot, q.data);
      const data = q.data ?? (q.isFetching ? lastBalances.current.get(slot) : undefined);
      for (const t of data ?? []) {
        if (!connected.has(t.walletAddress.toLowerCase())) continue; // disconnected since the last scan
        const key = `${t.chainId}:${t.token.toLowerCase()}:${t.walletAddress.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(t);
      }
    }
    return out;
  }, [balancesSignature, addresses]);
  useRegisterPrices(allFetchedTokens);
  const { priceFor, isPending: isPriceRequested, refresh: refreshPrices } = usePriceMap();

  // The price context only knows "no price, and some request is running". That is false just before a new token's
  // first request, and true again on every later poll for a token that has no price. So remember for each token
  // without a price whether it was asked for (the effect above has run) and answered (no request left after that).
  const [priceStatus, setPriceStatus] = React.useState<ReadonlyMap<string, "asked" | "answered">>(new Map());
  React.useEffect(() => {
    const changes = new Map<string, "asked" | "answered">();
    for (const t of allFetchedTokens) {
      const key = deloraPriceKey(t.chainId, t.token);
      const status = priceStatus.get(key);
      if (priceFor(t) !== undefined || status === "answered") continue;
      if (!status) changes.set(key, "asked");
      else if (!isPriceRequested(t)) changes.set(key, "answered");
    }
    if (changes.size > 0) setPriceStatus(new Map([...priceStatus, ...changes]));
  }, [allFetchedTokens, priceFor, isPriceRequested, priceStatus]);

  const isPricePending = React.useCallback(
    (t: TokenAmount): boolean =>
      priceFor(t) === undefined && priceStatus.get(deloraPriceKey(t.chainId, t.token)) !== "answered",
    [priceFor, priceStatus],
  );

  // USD value via the live Delora price; undefined when no price is known yet
  // (token not yet priced or the chain's pricing call hasn't returned).
  const usdOf = React.useCallback(
    (t: TokenAmount): number | undefined => {
      const price = priceFor(t);
      if (price === undefined) return undefined;
      return Number(formatUnits(t.amount, t.decimals)) * price;
    },
    [priceFor],
  );

  // 0 when no price is known yet.
  const liveUsd = React.useCallback((t: TokenAmount): number => usdOf(t) ?? 0, [usdOf]);

  // Tokens that the per-chain Delora `/v1/tokens` catalog definitively does not
  // know about, deduped by `${chainId}:${token}`. The catalog is conservative
  // — many legitimately routable tokens are missing — so we probe each of
  // these against Delora's `/v1/quotes` endpoint (the same one planning
  // uses) and re-admit anything that comes back with a real USDC route.
  //
  // We only consider tokens with a live Delora price and a USD value above
  // the existing dust threshold ($0.01), to keep this off the hot path for
  // the long tail of priceless / dusty hidden tokens.
  const hiddenCandidates = React.useMemo<TokenAmount[]>(() => {
    const seen = new Map<string, TokenAmount>();
    for (const t of allFetchedTokens) {
      const q = deloraByChain.get(t.chainId);
      if (!q?.isSuccess || q.data === undefined) continue;
      if (q.data.has(t.token.toLowerCase())) continue;
      if (priceFor(t) === undefined) continue;
      if (liveUsd(t) <= 0.01) continue;
      const key = `${t.chainId}:${t.token.toLowerCase()}`;
      if (!seen.has(key)) seen.set(key, t);
    }
    return Array.from(seen.values());
  }, [allFetchedTokens, deloraByChain, priceFor, liveUsd]);

  // Probe each hidden candidate. We gate on the first successful balance scan
  // so the initial table render — driven by catalog-known tokens — paints
  // before any of these network requests fire. As probes resolve, `routableSet`
  // grows and `isDeloraAllowed` flips for the affected tokens, which causes
  // the `tokens` memo to fold them back into the visible table reactively.
  const hasBalances = catalogBalanceQueries.some((q) => q.isSuccess);
  const routabilityQueries = useQueries({
    queries: hiddenCandidates.map((t) => {
      // Filtered above; `hiddenCandidates` only contains tokens with a
      // resolved live price, so this is non-undefined.
      const price = priceFor(t) as number;
      return {
        queryKey: ["delora-routable-usdc", t.chainId, t.token.toLowerCase()],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          checkRoutableToUsdc(
            {
              chainId: t.chainId,
              token: t.token,
              decimals: t.decimals,
              unitaryPrice: price,
            },
            signal,
          ),
        enabled: hasBalances,
        staleTime: 5 * 60_000,
      };
    }),
  });

  const routableSet = React.useMemo<ReadonlySet<string>>(() => {
    const s = new Set<string>();
    for (let i = 0; i < hiddenCandidates.length; i++) {
      if (routabilityQueries[i]?.data === true) {
        const t = hiddenCandidates[i];
        s.add(`${t.chainId}:${t.token.toLowerCase()}`);
      }
    }
    return s;
  }, [hiddenCandidates, routabilityQueries]);

  // Per-chain gate + fail-open: a token on chain N is hidden until that
  // chain's Delora catalog resolves (success or error). On success we keep
  // only addresses present in the catalog *plus* any token a deferred Delora
  // quote probe confirmed is still routable to USDC; on error we keep
  // everything so a transient Delora blip doesn't nuke the user's balance
  // view.
  const isDeloraAllowed = React.useCallback(
    (token: TokenAmount): boolean => {
      if (routableSet.has(`${token.chainId}:${token.token.toLowerCase()}`)) return true;
      const q = deloraByChain.get(token.chainId);
      if (!q) return false; // chain not in our supported set
      if (q.isPending) return false; // per-chain gate: still loading
      if (q.isError) return true; // fail-open on chain-level failure
      return q.data?.has(token.token.toLowerCase()) ?? false;
    },
    [deloraByChain, routableSet],
  );

  // Dev-aid: surface tokens that we've definitively dropped *and* the
  // routability probe came back negative for. Tokens that are still being
  // probed, or that were re-admitted, are intentionally excluded so the
  // signal is only the truly-stuck long tail.
  const lastHiddenLogRef = React.useRef<string>("");
  React.useEffect(() => {
    // Index probe results by `${chainId}:${address}` for cheap lookup.
    const probeStatus = new Map<string, "pending" | "routable" | "not-routable">();
    for (let i = 0; i < hiddenCandidates.length; i++) {
      const c = hiddenCandidates[i];
      const key = `${c.chainId}:${c.token.toLowerCase()}`;
      const q = routabilityQueries[i];
      if (!q || q.isPending) probeStatus.set(key, "pending");
      else if (q.data === true) probeStatus.set(key, "routable");
      else probeStatus.set(key, "not-routable");
    }

    const stuck = allFetchedTokens.filter((token) => {
      const q = deloraByChain.get(token.chainId);
      if (!q?.isSuccess || q.data === undefined) return false;
      if (q.data.has(token.token.toLowerCase())) return false;
      const status = probeStatus.get(`${token.chainId}:${token.token.toLowerCase()}`);
      // Tokens that weren't eligible to probe (dust / no price) fall through
      // here too — log them as "not-routable" since the table treats them
      // the same way.
      return status === undefined || status === "not-routable";
    });

    if (stuck.length === 0) {
      lastHiddenLogRef.current = "";
      return;
    }

    // Stable signature so we don't re-log on every render.
    const signature = stuck
      .map((t) => `${t.chainId}:${t.token.toLowerCase()}:${t.amount.toString()}`)
      .sort()
      .join("|");
    if (signature === lastHiddenLogRef.current) return;
    lastHiddenLogRef.current = signature;

    const totalUsd = stuck.reduce((sum, t) => sum + liveUsd(t), 0);
    console.warn(
      `[WalletTable] Hiding ${stuck.length} non-routable token(s) (~$${totalUsd.toFixed(2)} total):`,
      stuck.map((t) => ({
        chainId: t.chainId,
        address: t.token,
        symbol: t.symbol,
        name: t.name,
        wallet: t.walletAddress,
        amountUsd: liveUsd(t),
      })),
    );
  }, [allFetchedTokens, deloraByChain, hiddenCandidates, routabilityQueries, liveUsd]);

  // Tokens sitting at a Safe's address on a chain where that Safe has no
  // controlled deployment are unreachable (either the Safe doesn't exist
  // there, or a replayed deployment has a different owner set) — planning
  // would reject them, so they must never be selectable.
  const isReachable = React.useCallback(
    (token: TokenAmount): boolean => controlledOn(accountFor(accounts, token.walletAddress), token.chainId),
    [accounts],
  );

  // Every scanned balance passes through `isDeloraAllowed` so non-routable
  // tokens never reach the table, then we sort by the same live `priceFor`
  // the value column uses so the default order matches the displayed values.
  const tokens = React.useMemo(
    () =>
      allFetchedTokens
        .filter(isDeloraAllowed)
        .filter(isReachable)
        .sort((a, b) => liveUsd(b) - liveUsd(a)),
    [allFetchedTokens, isDeloraAllowed, isReachable, liveUsd],
  );

  // Loading until every chain has finished its first catalog scan (a chain
  // whose catalog failed has nothing to scan and counts as done).
  const isLoading =
    addresses.length > 0 &&
    SUPPORTED_CHAIN_IDS.some(
      (_, i) =>
        !deloraTokenListQueries[i].isError &&
        catalogBalanceQueries[i].data === undefined &&
        !catalogBalanceQueries[i].isError,
    );

  // Catalog scans alone are not the whole balance: the scan of the other tokens and the prices come after it.
  const allAnswered = !isLoading && !extraBalanceQueries.some(isUnanswered) && !allFetchedTokens.some(isPricePending);
  // A refresh starts new scans but shows the previous balances until they are in, so once complete, the total stays.
  // A wallet that was added since has no previous balances.
  const answeredWallets = React.useRef<ReadonlySet<Address>>(new Set());
  React.useEffect(() => {
    if (allAnswered) answeredWallets.current = new Set(addresses);
  }, [allAnswered, addresses]);
  const isTotalReady = allAnswered || addresses.every((a) => answeredWallets.current.has(a));

  // Discovery is left out on purpose: balances are already on screen without
  // it, so a slow or unreachable Zerion must not keep the spinner going.
  const isRefreshing = [...balanceQueries, ...deloraTokenListQueries].some((q) => q.isFetching);

  // A token outside the catalog isn't in `tokens` until it has a price, so look at everything that was scanned.
  const isStillReading =
    [...balanceQueries, ...routabilityQueries].some(isUnanswered) || allFetchedTokens.some(isPricePending);
  const failedChainIds = SUPPORTED_CHAIN_IDS.filter(
    (_, i) =>
      (deloraTokenListQueries[i].isError && !deloraTokenListQueries[i].data) ||
      [catalogBalanceQueries[i], extraBalanceQueries[i]].some((q) => q.isError || q.isPaused),
  );
  const discoveryOf = (address: string) => {
    const query = discoveryQueries[addresses.findIndex((one) => one.toLowerCase() === address.toLowerCase())];
    if (query?.data) return "done";
    return query && isUnanswered(query) ? "busy" : "missing";
  };

  // Without its token list, a chain is only scanned for tokens known from elsewhere, so say that some may be missing.
  const chainsWithoutCatalog = SUPPORTED_CHAIN_IDS.filter(
    (_, i) => deloraTokenListQueries[i].isError && !deloraTokenListQueries[i].data,
  ).map(getChainName);
  const errors = [
    chainsWithoutCatalog.length > 0 &&
      `Couldn't load the token list for ${new Intl.ListFormat("en").format(chainsWithoutCatalog)}. Some tokens there may be missing from the list and the total.`,
    balanceQueries.find((q) => q.error)?.error?.message,
  ];
  const error = errors.filter(Boolean).join(" ") || null;

  // Refresh reads balances, the Delora catalog and prices again. Zerion
  // discovery is not re-asked; it expires on its own after a day.
  const refresh = React.useCallback(() => {
    for (const q of [...balanceQueries, ...deloraTokenListQueries]) q.refetch();
    refreshPrices();
  }, [balanceQueries, deloraTokenListQueries, refreshPrices]);

  return {
    tokens,
    usdOf,
    isPricePending,
    isLoading,
    isTotalReady,
    isRefreshing,
    isStillReading,
    failedChainIds,
    discoveryOf,
    error,
    refresh,
  };
}
