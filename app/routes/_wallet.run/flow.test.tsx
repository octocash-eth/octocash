import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { makeToken, WALLET } from "test/test-helpers";
import { type Address, decodeFunctionData, erc20Abi, type Hex } from "viem";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { RunProvider, useRunActions } from "~/context/run-provider";
import { forgetTabRuns } from "~/context/tab-runs";
import { forgetUnsavedConsolidations, getSnapshot } from "~/lib/consolidation-store";
import type { TransactionStep } from "~/lib/types";
import RunPage from "./route";

// From the review to the result with the real provider, executor and page. Only planning, the wallet, the chain and the
// outside services are replaced.

const BASE = 8453;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const USDT = "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2" as Address;
const EXTERNAL = "0x9999999999999999999999999999999999999999" as Address;
const HASH = `0x${"7".repeat(64)}` as Hex;

const wallet = vi.hoisted(() => ({ client: undefined as unknown, connected: [] as string[] }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useConfig: () => ({}),
  useAccount: () => ({ addresses: wallet.connected, isConnected: true, status: "connected" }),
  useWalletClient: () => ({ data: wallet.client }),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/hooks/use-connected-addresses", () => ({ useConnectedAddresses: () => wallet.connected }));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("~/components/site", () => ({ SiteHeader: () => <header /> }));
vi.mock("~/context/token-price-provider", () => ({
  TokenPriceProvider: () => null, // for test-helpers
  usePriceMap: () => ({ priceFor: () => 1 }),
  useRegisterPrices: () => {},
}));
const mockPlan = vi.hoisted(() => vi.fn());
vi.mock("~/lib/planning", () => ({ planConsolidation: mockPlan }));
vi.mock("~/lib/delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/delora")>()),
  executeDeloraSwap: vi.fn(async () => {
    throw Object.assign(new Error("User rejected the request."), { code: 4001 });
  }),
  getSwapQuote: vi.fn(async (_in: unknown, out: unknown) => out),
}));
vi.mock("~/lib/cctp");
vi.mock("~/lib/omnibridge");
vi.mock("~/lib/gas-refuel");
vi.mock("~/lib/gas", () => ({ getNativeBalance: vi.fn() }));
vi.mock("viem/actions", () => ({
  estimateGas: vi.fn(async () => 100_000n),
  getTransactionCount: vi.fn(async () => 5),
  waitForTransactionReceipt: vi.fn(async () => ({ status: "success", logs: [], transactionHash: HASH })),
}));
vi.mock("~/lib/public-client", () => ({
  retryOnRateLimit: <T,>(fn: () => Promise<T>) => fn(),
  getPublicClient: () => ({
    readContract: async () => 2n ** 128n,
    getBalance: async () => 2n ** 128n,
    getTransactionCount: async () => 5,
    getTransactionReceipt: async () => {
      throw Object.assign(new Error("not found"), { name: "TransactionReceiptNotFoundError" });
    },
  }),
}));

const usdc = (dollars: number, over = {}) => makeToken(USDC, BigInt(dollars * 1e6), BASE, { symbol: "USDC", ...over });
const usdt = makeToken(USDT, 40_000_000n, BASE, { symbol: "USDT" });
const step = (over: Partial<TransactionStep>) =>
  ({ status: "pending", chainId: BASE, quotedAt: Date.now(), ...over }) as TransactionStep;

const sendTransaction = vi.fn();
let actions: ReturnType<typeof useRunActions>;
function Actions() {
  actions = useRunActions();
  return null;
}

beforeEach(() => {
  localStorage.clear();
  forgetUnsavedConsolidations();
  const locks = {
    request: (name: string, _options: unknown, callback: (lock: unknown) => Promise<void>) => callback({ name }),
    query: async () => ({ held: [], pending: [] }),
  };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  wallet.connected = [WALLET];
  wallet.client = {
    account: { address: WALLET },
    chain: { id: BASE },
    switchChain: vi.fn(),
    addChain: vi.fn(),
    sendTransaction,
  };
  sendTransaction.mockReset().mockResolvedValue(HASH);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  forgetTabRuns();
  Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
  vi.restoreAllMocks();
});

test("review, start, a step that fails, skip it, and the result says what arrived and what didn't", async () => {
  const user = userEvent.setup();
  mockPlan.mockResolvedValue([
    step({ id: "swap", type: "swap", inputTokens: [usdt], outputToken: usdc(39.9, { provenance: "swap" }) }),
    step({
      id: "send",
      type: "transfer",
      inputTokens: [usdc(100), usdc(39.9, { provenance: "swap" })],
      outputToken: usdc(139.9, { walletAddress: EXTERNAL }),
    }),
  ]);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunProvider>
        <Actions />
        <MemoryRouter initialEntries={["/run?id=run-1"]}>
          <RunPage />
        </MemoryRouter>
      </RunProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "This plan is no longer open" })).toBeInTheDocument();
  act(() =>
    actions.openDraft({
      id: "run-1",
      kind: "consolidation",
      scope: { kind: "accounts" },
      sourceTokens: [usdt, usdc(100)],
      destinationToken: usdc(0, { walletAddress: EXTERNAL }),
    }),
  );
  const line = (label: string) => screen.getByText(label, { selector: "dt" }).nextElementSibling?.textContent;

  await user.click(await screen.findByRole("button", { name: "Consolidate tokens" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Consolidation paused" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "About this step" }));
  expect(screen.getByRole("dialog", { name: "About this step" })).toHaveTextContent("The money is in your wallet");
  await user.keyboard("{Escape}");
  expect(sendTransaction).not.toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: "Skip and continue" }));
  await waitFor(() => expect(screen.getByText("Some steps were skipped")).toBeInTheDocument());
  expect(line("Not moved")).toBe("-$40.00");
  expect(within(screen.getByRole("list", { name: /steps/i })).getAllByRole("listitem")).toHaveLength(2);
  expect(document.body.textContent).toContain("100.00 USDC");
  expect(document.body.textContent).not.toContain("139.90");

  expect(sendTransaction).toHaveBeenCalledTimes(1);
  expect(decodeFunctionData({ abi: erc20Abi, data: sendTransaction.mock.calls[0][0].data }).args?.[1]).toBe(
    100_000_000n,
  );
  expect(getSnapshot()["run-1"].status).toBe("partial");
});
