import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { type Address, getAddress, zeroAddress } from "viem";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { DestinationSelection } from "~/components/dashboard/destination-fields";
import { TokenWorkspace } from "~/components/dashboard/token-workspace";
import { RunProvider } from "~/context/run-provider";
import { forgetTabRuns } from "~/context/tab-runs";
import { TokenPriceProvider } from "~/context/token-price-provider";
import { USDC } from "~/data/token-contracts";
import type { AccountsMap } from "~/lib/accounts";
import { discoverZerionTokens, fetchTokenBalances } from "~/lib/api";
import { feeReserve } from "~/lib/payment-picker";
import { planConsolidation } from "~/lib/planning";
import { ACCOUNTS, type RunScope } from "~/lib/run-scope";
import type { TokenAmount } from "~/lib/types";

// The table, the hooks, the price provider and the run provider are real. Delora is a fake `fetch`; balances, discovery
// and planning, which read from chains, are replaced, and so are the destination fields.
vi.mock("~/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api")>()),
  fetchTokenBalances: vi.fn(),
  discoverZerionTokens: vi.fn(),
  checkRoutableToUsdc: vi.fn().mockResolvedValue(false),
}));
vi.mock("~/lib/planning", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/planning")>()),
  planConsolidation: vi.fn(async () => []),
}));
vi.mock("~/hooks/use-consolidation-records", () => ({ useConsolidationRecords: () => ({ consolidations: [] }) }));
vi.mock("~/lib/run-balances", () => ({ balanceShortfall: async () => null }));
vi.mock("~/lib/payment-picker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/payment-picker")>()),
  feeReserve: vi.fn(),
}));
vi.mock("~/lib/sell-quote", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/sell-quote")>()),
  // At the market price; everything here has 6 decimals.
  sellQuote: vi.fn(async ({ amount, max, price }: { amount: bigint; max: bigint; price: number }) => {
    const amountIn = amount < max ? amount : max;
    return { amountIn, amountOut: BigInt(Math.floor(Number(amountIn) * price)) };
  }),
}));
const wallets = vi.hoisted(() => ({ connected: [] as string[], listeners: new Set<() => void>() }));
vi.mock("~/hooks/use-connected-addresses", () => ({
  useConnectedAddresses: () =>
    useSyncExternalStore(
      (listener) => {
        wallets.listeners.add(listener);
        return () => wallets.listeners.delete(listener);
      },
      () => wallets.connected,
    ),
}));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useWalletClient: () => ({ data: {} }),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/components/dashboard/destination-fields", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/dashboard/destination-fields")>()),
  DestinationFields: ({
    value,
    onChange,
  }: {
    value: DestinationSelection;
    onChange: (next: DestinationSelection) => void;
  }) => (
    <>
      <output aria-label="Destination">{`${value.walletAddress} ${value.chainId} ${value.tokenInfo?.symbol}`}</output>
      <button
        type="button"
        onClick={() =>
          onChange({
            walletAddress: "0x1111111111111111111111111111111111111111",
            chainId: 1,
            tokenInfo: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, symbol: "USDC" },
          })
        }
      >
        Set destination
      </button>
      <button
        type="button"
        onClick={() =>
          onChange({
            ...value,
            tokenInfo: { address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", decimals: 18, symbol: "DAI" },
          })
        }
      >
        Receive DAI
      </button>
    </>
  ),
}));

const W1 = "0x1111111111111111111111111111111111111111" as Address;
const W2 = "0x2222222222222222222222222222222222222222" as Address;
const BASE = 8453;

let held: TokenAmount[] = [];
/** USD price per token address, as Delora would answer. */
const prices = new Map<string, number>();

type Answer = "ok" | "down" | "hangs";
/** How Delora answers a price request for these `chainId:address` pairs. */
let priceAnswer: (pairs: string[]) => Answer;
let catalogAnswer: (chainId: number) => Answer;
let priceRequests: string[][] = [];

/** Puts `amount` of a token in a wallet. */
function hold(
  symbol: string,
  {
    price = 1,
    amount = 1,
    chainId = 1,
    wallet = W1,
    address,
  }: { price?: number; amount?: number; chainId?: number; wallet?: Address; address?: Address } = {},
) {
  const token = address ?? (`0x${(held.length + 1).toString(16).padStart(40, "a")}` as Address);
  const held1 = {
    symbol,
    name: symbol,
    chainId,
    walletAddress: wallet,
    token,
    amount: BigInt(amount * 1e6),
    decimals: 6,
  };
  held.push(held1);
  prices.set(token, price);
  prices.set(token.toLowerCase(), price);
  return held1;
}

async function delora(input: string, init?: RequestInit) {
  const url = new URL(input);
  let answer: Answer;
  let body: unknown;
  if (url.pathname === "/v1/tokens") {
    const chainId = Number(url.searchParams.get("chains"));
    answer = catalogAnswer(chainId);
    body = {
      [chainId]: held
        .filter((t) => t.chainId === chainId)
        .map((t) => ({ address: t.token, chainId, symbol: t.symbol, name: t.name, decimals: 6, priceUSD: "1" })),
    };
  } else {
    const pairs = (url.searchParams.get("tokens") ?? "").split(",");
    priceRequests.push(pairs);
    answer = priceAnswer(pairs);
    body = {
      prices: pairs.map((pair) => {
        const [chainId, token] = pair.split(":");
        return { chainId: Number(chainId), token, priceUSD: String(prices.get(token)) };
      }),
    };
  }
  if (answer === "down") return new Response("{}", { status: 500 });
  if (answer === "ok") return Response.json(body);
  return new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });
}

function setViewport(kind: "desktop" | "mobile") {
  window.matchMedia = vi.fn().mockReturnValue({
    matches: kind === "desktop",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

function renderTable(props: { scope?: RunScope; addresses?: Address[]; accounts?: AccountsMap } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <TokenPriceProvider>
        <MemoryRouter initialEntries={["/dashboard"]}>
          <RunProvider>
            <Link to="/run">Elsewhere</Link>
            <Routes>
              <Route path="/dashboard" element={<TokenWorkspace scope={ACCOUNTS} addresses={[W1, W2]} {...props} />} />
              <Route path="/run" element={<Link to="/dashboard">Back</Link>} />
            </Routes>
          </RunProvider>
        </MemoryRouter>
      </TokenPriceProvider>
    </QueryClientProvider>,
  );
  return {
    user: userEvent.setup({ pointerEventsCheck: 0 }),
    rescan: () => act(() => client.invalidateQueries({ queryKey: ["catalog-balances"] })),
  };
}

async function renderLoaded(...args: Parameters<typeof renderTable>) {
  const view = renderTable(...args);
  await waitFor(() => expect(total()).not.toMatch(/Loading/));
  return view;
}

const total = () => {
  const label = screen.getByText(/^(Total balance|Balance in this Safe)$/);
  return (
    screen.queryByText(/^Loading (the|total) balance$/)?.textContent ??
    label.closest("[data-slot=total-header]")?.querySelector("[data-slot=total]")?.textContent
  );
};
const button = (name: string) => screen.getByRole("button", { name });
const select = (symbol: string) => screen.getByRole("checkbox", { name: new RegExp(`^Select ${symbol} on`) });
/** The value of each amount field, in the order of the cards. */
const fields = () =>
  screen.queryAllByRole<HTMLInputElement>("textbox", { name: /^Amount of/ }).map((field) => field.value);
const field = (symbol: string) =>
  screen.getByRole<HTMLInputElement>("textbox", { name: new RegExp(`^Amount of ${symbol} `) });

const BASE_USDC = USDC[BASE];
const R = getAddress("0x9e21c4d7a03b58fe6612da97c0b3f845e1a6b7d4");
const ARBITRUM = 42161;
const POLYGON = 137;
const ETHEREUM = 1;
let reserve: Record<number, bigint> = {};

beforeEach(() => {
  held = [];
  wallets.connected = [W1, W2];
  prices.clear();
  // What is paid: USDC on Base, $1.
  prices.set(BASE_USDC, 1);
  prices.set(BASE_USDC.toLowerCase(), 1);
  priceRequests = [];
  priceAnswer = () => "ok";
  catalogAnswer = () => "ok";
  reserve = {};
  setViewport("desktop");
  vi.stubGlobal("fetch", vi.fn(delora));
  vi.mocked(planConsolidation).mockClear();
  vi.mocked(feeReserve)
    .mockReset()
    .mockImplementation(async (chainId) => reserve[chainId] ?? 0n);
  vi.mocked(discoverZerionTokens).mockReset().mockResolvedValue([]);
  vi.mocked(fetchTokenBalances).mockImplementation(async (chainId, wallets, refs) =>
    held.filter(
      (t) =>
        t.chainId === chainId &&
        wallets.includes(t.walletAddress) &&
        refs.some((r) => r.token.toLowerCase() === t.token.toLowerCase()),
    ),
  );
});

afterEach(() => {
  cleanup();
  forgetTabRuns();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const mode = (name: "Consolidate" | "Send exact amount") => screen.getByRole("button", { name });
const recipient = () => screen.getByRole("textbox", { name: "Recipient address" });
const amount = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Amount they receive" });

/** Every token that is held. */
async function selectAll(user: ReturnType<typeof userEvent.setup>) {
  for (const box of screen.getAllByRole("checkbox", { name: /^Select .* on / })) await user.click(box);
}
/** Pays USDC on Base. */
async function pay(user: ReturnType<typeof userEvent.setup>, to: string, value: string) {
  await user.click(mode("Send exact amount"));
  // With the keyboard: jsdom lacks what the menu needs to open with a pointer.
  act(() => screen.getByRole("combobox", { name: "Chain" }).focus());
  await user.keyboard("{Enter}");
  await user.click(await screen.findByRole("option", { name: /Base$/ }));
  await user.type(recipient(), to);
  await user.tab();
  await user.type(amount(), value);
}

test("the switch reads Consolidate and Send exact amount, and Consolidate comes first", async () => {
  hold("DAI");
  await renderLoaded();
  const group = screen.getByRole("group", { name: "What do you want to do?" });
  expect(Array.from(group.querySelectorAll("button"), (b) => b.textContent)).toEqual([
    "Consolidate",
    "Send exact amount",
  ]);
  expect(mode("Consolidate")).toHaveAttribute("aria-pressed", "true");
});

test("switching modes keeps both forms", async () => {
  hold("DAI", { amount: 100 });
  hold("USDC", { amount: 3000, chainId: POLYGON, address: USDC[POLYGON] });
  const { user } = await renderLoaded();
  await user.click(select("DAI"));
  await user.clear(field("DAI"));
  await user.type(field("DAI"), "40");

  await pay(user, R, "100");
  expect(screen.getByText(R)).toBeInTheDocument();

  await user.click(mode("Consolidate"));
  expect(select("DAI")).toBeChecked();
  expect(fields()).toEqual(["40"]);

  await user.click(mode("Send exact amount"));
  expect(screen.getByText(R)).toBeInTheDocument();
  expect(amount()).toHaveValue("100.00");
});

test("both modes share the selected tokens and their amounts", async () => {
  hold("USDC", { amount: 1000, chainId: POLYGON, address: USDC[POLYGON] });
  hold("USDT", { amount: 1000, chainId: 10 });
  const { user } = await renderLoaded();
  await user.click(select("USDT"));
  await pay(user, R, "500");
  // The app picks nothing by itself: the USDC, cheaper to use, stays out.
  expect(await screen.findByRole("img", { name: "Enough for 500.00 USDC" })).toBeInTheDocument();
  expect(select("USDT")).toBeChecked();
  expect(select("USDC")).not.toBeChecked();
  expect(screen.getByText("505.00 USDT")).toBeInTheDocument();

  await user.clear(field("USDT"));
  await user.type(field("USDT"), "100");
  expect(await screen.findByText(/^You need .* USDC more\.$/)).toBeInTheDocument();
  await user.click(button("Pick for me"));
  expect(select("USDC")).toBeChecked();
  expect(await screen.findByRole("img", { name: "Enough for 500.00 USDC" })).toBeInTheDocument();

  await user.click(mode("Consolidate"));
  expect(select("USDC")).toBeChecked();
  expect(field("USDT")).toHaveValue("100");
});

test("more is selected than needed: enough, and the rest says it isn't needed", async () => {
  hold("USDC", { amount: 1000, chainId: POLYGON, address: USDC[POLYGON] });
  hold("USDT", { amount: 1000, chainId: 10 });
  const { user } = await renderLoaded();
  await user.click(select("USDC"));
  await user.click(select("USDT"));
  await pay(user, R, "500");
  expect(await screen.findByRole("img", { name: "Enough for 500.00 USDC" })).toBeInTheDocument();
  expect(screen.getByText("Not needed")).toBeInTheDocument();
  await waitFor(() => expect(button("Review")).toBeEnabled());
});

test("on a phone the list is there to select tokens, and otherwise behind 'Change tokens'", async () => {
  setViewport("mobile");
  hold("USDC", { amount: 1000, chainId: POLYGON, address: USDC[POLYGON] });
  const { user } = await renderLoaded();
  await user.click(mode("Send exact amount"));
  await user.click(select("USDC"));
  // It doesn't go away under the finger.
  expect(select("USDC")).toBeChecked();
  await user.click(mode("Consolidate"));
  await user.click(mode("Send exact amount"));
  expect(screen.queryByRole("checkbox", { name: /^Select USDC/ })).not.toBeInTheDocument();
  await user.click(button("Change tokens"));
  expect(select("USDC")).toBeChecked();
});

test("a Safe pays from itself, on its own networks", async () => {
  hold("USDC", { amount: 5000, chainId: BASE, wallet: W2, address: BASE_USDC });
  hold("DAI", { wallet: W1 });
  const on = (chainId: number) => ({
    chainId,
    owners: [W1, R, USDC[BASE]],
    threshold: 2,
    nonce: 0,
    version: "1.4.1",
    controlled: true,
  });
  const { user } = await renderLoaded({
    scope: { kind: "safe", safe: W2 },
    addresses: [W2],
    accounts: new Map([
      [
        W2,
        {
          kind: "safe",
          address: W2,
          ownerAddress: W1,
          deployments: { [BASE]: on(BASE), [POLYGON]: on(POLYGON) },
          fetchedAt: 0,
        },
      ],
    ]),
  });
  await selectAll(user);
  await pay(user, R, "100");
  expect(await screen.findByText("From this Safe")).toBeInTheDocument();
  expect(screen.queryByText("You use")).not.toBeInTheDocument();
  expect(screen.getByText("2 of 3 owners must sign")).toBeInTheDocument();
  expect(button("Review")).toBeEnabled();
});

test("Review reads the fees again before it builds the request", async () => {
  hold("ETH", { amount: 0.5, chainId: ARBITRUM, address: zeroAddress, price: 2000 });
  hold("USDC", { amount: 5000, chainId: ETHEREUM, address: USDC[ETHEREUM] });
  reserve = { [ARBITRUM]: 10_000n };
  const { user } = await renderLoaded();
  await selectAll(user);
  await pay(user, R, "1500");
  await waitFor(() => expect(button("Review")).toBeEnabled());
  const calls = vi.mocked(feeReserve).mock.calls.length;

  reserve = { [ARBITRUM]: 100_000n };
  await user.click(button("Review"));
  await waitFor(() => expect(planConsolidation).toHaveBeenCalled());
  expect(vi.mocked(feeReserve).mock.calls.length).toBeGreaterThan(calls);
  const [sources, destination] = vi.mocked(planConsolidation).mock.lastCall ?? [];
  // 0.5 ETH less the reserve read on Review, not the one read before.
  expect(sources?.find((t) => t.chainId === ARBITRUM)?.amount).toBe(400_000n);
  expect(destination).toMatchObject({ token: BASE_USDC, chainId: BASE, walletAddress: W1 });
  expect(vi.mocked(planConsolidation).mock.lastCall?.[7]).toEqual({ recipient: R, amount: 1_500_000_000n });
});

test("while Review reads the fees again, the button says so", async () => {
  hold("ETH", { amount: 0.5, chainId: ARBITRUM, address: zeroAddress, price: 2000 });
  hold("USDC", { amount: 5000, chainId: ETHEREUM, address: USDC[ETHEREUM] });
  const { user } = await renderLoaded();
  await selectAll(user);
  await pay(user, R, "1500");
  await waitFor(() => expect(button("Review")).toBeEnabled());

  let answer: (wei: bigint) => void = () => {};
  vi.mocked(feeReserve).mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  await user.click(button("Review"));
  expect(button("Checking network fees…")).toBeDisabled();
  answer(10_000n);
  await waitFor(() => expect(planConsolidation).toHaveBeenCalled());
});

test("tokens are picked once the typing stops, and at once when the field is left", async () => {
  hold("USDC", { amount: 3000, chainId: POLYGON, address: USDC[POLYGON] });
  const { user } = await renderLoaded();
  await selectAll(user);
  await pay(user, R, "12");
  expect(amount()).toHaveValue("12");
  expect(screen.queryByText(/^Enough for/)).not.toBeInTheDocument();
  expect(await screen.findByText("Enough for 12.00 USDC")).toBeInTheDocument();

  await user.type(amount(), "34");
  expect(amount()).toHaveValue("1234");
  expect(screen.getByText("Enough for 12.00 USDC")).toBeInTheDocument();
  await user.tab();
  expect(screen.getByText("Enough for 1,234.00 USDC")).toBeInTheDocument();
});

test("Review pays the amount that was just typed, also when the field isn't left for it", async () => {
  hold("USDC", { amount: 5000, chainId: ETHEREUM, address: USDC[ETHEREUM] });
  const { user } = await renderLoaded();
  await selectAll(user);
  await pay(user, R, "150");
  await waitFor(() => expect(button("Review")).toBeEnabled());
  await user.type(amount(), "0");
  // Only the click: Safari doesn't move the focus to a button.
  fireEvent.click(button("Review"));
  await waitFor(() => expect(planConsolidation).toHaveBeenCalled());
  expect(vi.mocked(planConsolidation).mock.lastCall?.[7]).toEqual({ recipient: R, amount: 1_500_000_000n });
});

test("the amount is written out exactly when the field is left, and the box says the same", async () => {
  hold("USDC", { amount: 3000, chainId: POLYGON, address: USDC[POLYGON] });
  const { user } = await renderLoaded();
  await selectAll(user);
  await pay(user, R, "1234.567");
  await user.tab();
  expect(amount()).toHaveValue("1,234.567");
  expect(await screen.findByRole("img", { name: "Enough for 1,234.567 USDC" })).toBeInTheDocument();
  expect(screen.getByText("Enough for 1,234.567 USDC")).toBeInTheDocument();
});

test("a recipient error is said once, at the field", async () => {
  hold("USDC", { amount: 1000, chainId: POLYGON, address: USDC[POLYGON] });
  const { user } = await renderLoaded();
  await selectAll(user);
  await pay(user, zeroAddress, "100");
  expect(screen.getAllByText("This is the zero address. Anything sent there is lost.")).toHaveLength(1);
  expect(button("Review")).toBeDisabled();
});
