import { renderHook } from "@testing-library/react";
import { makeState, makeStep, makeToken, USDC_ETHEREUM, WALLET } from "test/test-helpers";
import type { Address } from "viem";
import { expect, test, vi } from "vitest";
import { useTopUpSuggestion } from "./use-top-up-suggestion";

const SAFE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const connected = vi.hoisted(() => ["0x1234567890123456789012345678901234567890"]);
const useWalletTokens = vi.hoisted(() =>
  vi.fn((_: { addresses: readonly string[] }) => ({
    tokens: [],
    usdOf: () => 1,
    isTotalReady: true,
    isRefreshing: false,
  })),
);
vi.mock("~/hooks/use-wallet-tokens", () => ({ useWalletTokens }));
vi.mock("~/hooks/use-connected-addresses", () => ({ useConnectedAddresses: () => connected }));
vi.mock("~/context/token-price-provider", () => ({
  TokenPriceProvider: () => null, // for test-helpers
  usePriceMap: () => ({ isPending: () => false }),
  useRegisterPrices: vi.fn(),
}));

const paymentFrom = (walletAddress: Address) => {
  const usdc = makeToken(USDC_ETHEREUM, 5n, 1, { walletAddress });
  return makeState({
    plan: [makeStep({ id: "pay", type: "transfer", inputTokens: [usdc], outputToken: usdc, exactAmount: 5n })],
    sourceTokens: [usdc],
    destinationToken: usdc,
    accounts: { [SAFE]: { kind: "safe", address: SAFE, ownerAddress: WALLET, deployments: {}, fetchedAt: 0 } },
  });
};

test("looks for tokens in the Safe that pays, or in the connected wallets", () => {
  const fromSafe = paymentFrom(SAFE);
  renderHook(() => useTopUpSuggestion(fromSafe));
  expect(useWalletTokens.mock.lastCall?.[0].addresses).toEqual([SAFE]);

  const fromWallet = paymentFrom(WALLET);
  renderHook(() => useTopUpSuggestion(fromWallet));
  expect(useWalletTokens.mock.lastCall?.[0].addresses).toEqual(connected);
});
