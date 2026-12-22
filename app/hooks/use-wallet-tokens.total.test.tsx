import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { type Address, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TokenPriceProvider } from "~/context/token-price-provider";
import { type DeloraCatalog, discoverZerionTokens, fetchDeloraTokensForChain, fetchTokenBalances } from "~/lib/api";
import { deloraPriceKey, fetchDeloraPrices } from "~/lib/api/delora";
import { useWalletTokens } from "./use-wallet-tokens";

// The price provider is real here: when a price counts as missing depends on its timing.
vi.mock("~/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api")>()),
  fetchDeloraTokensForChain: vi.fn(),
  fetchTokenBalances: vi.fn(),
  discoverZerionTokens: vi.fn(),
  checkRoutableToUsdc: vi.fn().mockResolvedValue(false),
}));
vi.mock("~/lib/api/delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api/delora")>()),
  fetchDeloraPrices: vi.fn(),
}));
vi.mock("~/hooks/use-consolidation-records", () => ({ useConsolidationRecords: () => ({ consolidations: [] }) }));

const W1 = "0x1111111111111111111111111111111111111111" as Address;
const W2 = "0x2222222222222222222222222222222222222222" as Address;
const RARE = "0x00000000000000000000000000000000000000Ee" as Address; // never priced

const catalog: DeloraCatalog = new Map([
  [zeroAddress, { address: zeroAddress, symbol: "ETH", name: "Ether", decimals: 18, priceUSD: 2000 }],
  [RARE.toLowerCase(), { address: RARE, symbol: "RARE", name: "Rare", decimals: 18, priceUSD: 0 }],
]);

/** A promise the test settles itself. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => act(async () => open()) };
}

const balances: typeof fetchTokenBalances = async (chainId, wallets, refs) =>
  wallets.flatMap((walletAddress) =>
    refs
      .filter((r) => catalog.has(r.token.toLowerCase()))
      .map((r) => ({ token: r.token, chainId, walletAddress, amount: 10n ** 18n, symbol: "T", decimals: 18 })),
  );
const pricesOf: typeof fetchDeloraPrices = async (tokens) =>
  new Map(
    tokens
      .filter((t) => t.token === zeroAddress)
      .map((t) => [deloraPriceKey(t.chainId, t.token as Address), 2000] as const),
  );

interface Snapshot {
  ready: boolean;
  usd: number;
  count: number;
  noPrice: number;
}

function renderTokens(addresses: Address[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <TokenPriceProvider>{children}</TokenPriceProvider>
    </QueryClientProvider>
  );
  // Every render, not only the last: a wrong total must not even flash.
  const snapshots: Snapshot[] = [];
  const view = renderHook(
    (props: { addresses: Address[] }) => {
      const result = useWalletTokens(props);
      snapshots.push({
        ready: result.isTotalReady,
        usd: result.tokens.reduce((sum, t) => sum + (result.usdOf(t) ?? 0), 0),
        count: result.tokens.length,
        noPrice: result.tokens.filter((t) => result.usdOf(t) === undefined && !result.isPricePending(t)).length,
      });
      return result;
    },
    { wrapper, initialProps: { addresses } },
  );
  const last = () => snapshots.at(-1) as Snapshot;
  const readyTotals = () => [...new Set(snapshots.filter((s) => s.ready).map((s) => s.usd))];
  return { ...view, client, snapshots, last, readyTotals };
}

describe("useWalletTokens: when the total is ready", () => {
  afterEach(() => onlineManager.setOnline(true));
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchDeloraTokensForChain).mockImplementation(async (chainId) =>
      chainId === 1 || chainId === 10 ? catalog : new Map(),
    );
    vi.mocked(fetchTokenBalances).mockImplementation(balances);
    vi.mocked(discoverZerionTokens).mockResolvedValue([]);
    vi.mocked(fetchDeloraPrices).mockImplementation(pricesOf);
  });

  test("not before the slowest chain has answered", async () => {
    const optimism = gate();
    vi.mocked(fetchTokenBalances).mockImplementation(async (chainId, ...rest) => {
      if (chainId === 10) await optimism.opened;
      return balances(chainId, ...rest);
    });
    const { last, readyTotals } = renderTokens([W1]);
    await waitFor(() => expect(last().usd).toBe(2000));
    expect(last().ready).toBe(false);

    await optimism.open();
    await waitFor(() => expect(last().ready).toBe(true));
    expect(readyTotals()).toEqual([4000]);
  });

  test("not before the prices are in, and a price still on its way is never 'no price'", async () => {
    const pricing = gate();
    vi.mocked(fetchDeloraPrices).mockImplementation(async (...args) => {
      await pricing.opened;
      return pricesOf(...args);
    });
    const { last, snapshots, readyTotals } = renderTokens([W1]);
    await waitFor(() => expect(last().count).toBe(4));
    expect(last().ready).toBe(false);
    expect(snapshots.every((s) => s.noPrice === 0)).toBe(true);

    await pricing.open();
    await waitFor(() => expect(last().ready).toBe(true));
    expect(readyTotals()).toEqual([4000]);
    await waitFor(() => expect(last().noPrice).toBe(2));
  });

  test("a chain that failed doesn't hold it back", async () => {
    vi.mocked(fetchTokenBalances).mockImplementation(async (chainId, ...rest) => {
      if (chainId === 10) throw new Error("RPC down");
      return balances(chainId, ...rest);
    });
    const { last, result } = renderTokens([W1]);
    await waitFor(() => expect(last().ready).toBe(true));
    expect(last().usd).toBe(2000);
    expect(result.current.error).toBe("RPC down");
  });

  test("stays through a refresh, and asking for prices again doesn't hide 'no price'", async () => {
    const { last, result, snapshots } = renderTokens([W1]);
    await waitFor(() => expect(last()).toMatchObject({ ready: true, noPrice: 2 }));

    const before = snapshots.length;
    const scans = vi.mocked(fetchTokenBalances).mock.calls.length;
    await act(async () => result.current.refresh());
    await waitFor(() => expect(vi.mocked(fetchTokenBalances).mock.calls.length).toBeGreaterThan(scans));
    await waitFor(() => expect(result.current.isRefreshing).toBe(false));
    expect(new Set(snapshots.slice(before).map((s) => JSON.stringify(s)))).toEqual(
      new Set([JSON.stringify({ ready: true, usd: 4000, count: 4, noPrice: 2 })]),
    );
  });

  test("another wallet makes it wait again, one wallet less doesn't", async () => {
    const { last, rerender, readyTotals, snapshots } = renderTokens([W1]);
    await waitFor(() => expect(last().ready).toBe(true));

    rerender({ addresses: [W1, W2] });
    expect(last().ready).toBe(false);
    await waitFor(() => expect(last().ready).toBe(true));
    expect(readyTotals()).toEqual([4000, 8000]);

    const before = snapshots.length;
    rerender({ addresses: [W1] });
    await waitFor(() => expect(last().usd).toBe(4000));
    expect(snapshots.slice(before).every((s) => s.ready && s.usd === 4000)).toBe(true);
  });

  test("prices that wait for a connection are on their way, not missing", async () => {
    const mainnet = gate();
    vi.mocked(fetchTokenBalances).mockImplementation(async (chainId, ...rest) => {
      if (chainId !== 1) return [];
      await mainnet.opened;
      return balances(chainId, ...rest);
    });
    const { last } = renderTokens([W1]);
    await waitFor(() => expect(vi.mocked(fetchTokenBalances).mock.calls.map(([id]) => id)).toContain(1));
    await act(async () => {});
    act(() => onlineManager.setOnline(false));
    await mainnet.open();
    await waitFor(() => expect(last().count).toBe(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(last()).toMatchObject({ ready: false, noPrice: 0 });
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(last()).toMatchObject({ ready: true, usd: 2000 }));
  });

  test("says which chains couldn't be read, and what is known of discovery per wallet", async () => {
    vi.mocked(fetchTokenBalances).mockImplementation(async (chainId, ...rest) => {
      if (chainId === 10) throw new Error("RPC down");
      return balances(chainId, ...rest);
    });
    vi.mocked(fetchDeloraTokensForChain).mockImplementation(async (chainId) => {
      if (chainId === 100) throw new DOMException("late", "TimeoutError");
      return catalog;
    });
    vi.mocked(discoverZerionTokens).mockImplementation(async (wallet) => {
      if (wallet === W2) throw new Error("down");
      return [];
    });
    const { last, result } = renderTokens([W1, W2]);
    await waitFor(() => expect(last().ready).toBe(true));
    expect(result.current.discoveryOf(W2)).toBe("busy");
    await waitFor(() => expect(result.current.discoveryOf(W2)).toBe("missing"), { timeout: 3000 });
    expect(result.current.discoveryOf(W1)).toBe("done");
    expect([...result.current.failedChainIds].sort((a, b) => a - b)).toEqual([10, 100]);
  });
});
