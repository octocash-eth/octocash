import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { type Address, zeroAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { AccountsMap, SafeAccount } from "~/lib/accounts";
import {
  type DeloraCatalog,
  discoverZerionTokens,
  fetchDeloraTokensForChain,
  fetchTokenBalances,
  type TokenRef,
} from "~/lib/api";
import type { TokenAmount } from "~/lib/types";
import { useWalletTokens } from "./use-wallet-tokens";

vi.mock("~/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api")>()),
  fetchDeloraTokensForChain: vi.fn(),
  fetchTokenBalances: vi.fn(),
  discoverZerionTokens: vi.fn(),
  checkRoutableToUsdc: vi.fn().mockResolvedValue(false),
}));
// ETH has a price, USDC does not.
vi.mock("~/context/token-price-provider", () => ({
  usePriceMap: () => ({
    priceFor: (t: { token: string }) => (t.token === "0x0000000000000000000000000000000000000000" ? 2000 : undefined),
    isPending: () => false,
  }),
  useRegisterPrices: () => {},
}));
vi.mock("~/hooks/use-consolidation-records", () => ({
  useConsolidationRecords: () => ({ consolidations: [] }),
}));

const EOA = "0x1111111111111111111111111111111111111111" as Address;
const SAFE = "0x2222222222222222222222222222222222222222" as Address;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;

const catalog: DeloraCatalog = new Map([
  [zeroAddress, { address: zeroAddress, symbol: "ETH", name: "Ether", decimals: 18, priceUSD: 2000 }],
  [USDC.toLowerCase(), { address: USDC, symbol: "USDC", name: "USD Coin", decimals: 6, priceUSD: 1 }],
]);

const safe: SafeAccount = {
  kind: "safe",
  address: SAFE,
  ownerAddress: EOA,
  deployments: { 1: { chainId: 1, owners: [EOA], threshold: 1, nonce: 0, version: "1.4.1", controlled: false } },
  fetchedAt: 0,
};
const accounts: AccountsMap = new Map([[SAFE.toLowerCase(), safe]]);

function holdEverything(chainId: number, wallets: readonly Address[], refs: readonly TokenRef[]) {
  if (chainId !== 1) return Promise.resolve([]);
  return Promise.resolve(
    wallets.flatMap((w) =>
      refs.map((r) => ({
        token: r.token,
        amount: 10n ** BigInt(r.decimals ?? 0),
        chainId,
        walletAddress: w,
        symbol: r.symbol ?? "?",
        decimals: r.decimals ?? 0,
      })),
    ),
  );
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe("useWalletTokens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchDeloraTokensForChain).mockImplementation((chainId) =>
      Promise.resolve(chainId === 1 ? catalog : new Map()),
    );
    vi.mocked(fetchTokenBalances).mockImplementation(holdEverything);
    vi.mocked(discoverZerionTokens).mockResolvedValue([]);
  });

  test("usdOf is undefined without a price and amount times price with one", async () => {
    const { result } = renderHook(() => useWalletTokens({ addresses: [EOA] }), { wrapper });
    await waitFor(() => expect(result.current.tokens.length).toBe(2));

    const eth = result.current.tokens.find((t: TokenAmount) => t.symbol === "ETH") as TokenAmount;
    const usdc = result.current.tokens.find((t: TokenAmount) => t.symbol === "USDC") as TokenAmount;
    expect(result.current.usdOf(eth)).toBe(2000);
    expect(result.current.usdOf(usdc)).toBeUndefined();
    expect(result.current.tokens[0]).toBe(eth); // highest value first
  });

  test("tokens drops a Safe's tokens on a chain where the Safe is not controlled", async () => {
    const { result } = renderHook(() => useWalletTokens({ addresses: [EOA, SAFE], accounts }), { wrapper });
    await waitFor(() => expect(result.current.tokens.length).toBeGreaterThan(0));

    const wallets = new Set(result.current.tokens.map((t: TokenAmount) => t.walletAddress));
    expect(wallets).toEqual(new Set([EOA]));
  });
});
