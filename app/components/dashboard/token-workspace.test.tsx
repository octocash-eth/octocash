import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import type { Address } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { DestinationSelection } from "~/components/dashboard/destination-fields";
import { RunProvider } from "~/context/run-provider";
import { forgetTabRuns } from "~/context/tab-runs";
import { TokenPriceProvider } from "~/context/token-price-provider";
import type { AccountsMap } from "~/lib/accounts";
import { discoverZerionTokens, fetchTokenBalances } from "~/lib/api";
import { planConsolidation } from "~/lib/planning";
import { ACCOUNTS } from "~/lib/run-scope";
import type { TokenAmount } from "~/lib/types";
import { TokenWorkspace } from "./token-workspace";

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
const connect = (...addresses: string[]) =>
  act(() => {
    wallets.connected = addresses;
    for (const listener of wallets.listeners) listener();
  });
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
function hold(symbol: string, { price = 1, amount = 1, chainId = 1, wallet = W1 } = {}) {
  const token = `0x${(held.length + 1).toString(16).padStart(40, "a")}` as Address;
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

function renderTable(props: { accounts?: AccountsMap; addresses?: readonly Address[] } = {}) {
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
  const label = screen.getByText("Total balance");
  return (
    screen.queryByText("Loading total balance")?.textContent ??
    label.closest("[data-slot=total-header]")?.querySelector("[data-slot=total]")?.textContent
  );
};
const button = (name: string) => screen.getByRole("button", { name });
const select = (symbol: string) => screen.getByRole("checkbox", { name: new RegExp(`^Select ${symbol} on`) });
const refresh = () => button("Refresh balances");
/** The value of each amount field, in the order of the cards. */
const fields = () =>
  screen.queryAllByRole<HTMLInputElement>("textbox", { name: /^Amount of/ }).map((field) => field.value);
const field = (symbol: string) =>
  screen.getByRole<HTMLInputElement>("textbox", { name: new RegExp(`^Amount of ${symbol} `) });
const selectedValue = () => screen.getByText("Selected").nextElementSibling?.textContent;
/** Symbol and amount of each token the last plan was made for. */
const planned = () => vi.mocked(planConsolidation).mock.lastCall?.[0].map((t) => `${t.symbol} ${t.amount}`);

beforeEach(() => {
  held = [];
  wallets.connected = [W1, W2];
  prices.clear();
  priceRequests = [];
  priceAnswer = () => "ok";
  catalogAnswer = () => "ok";
  setViewport("desktop");
  vi.stubGlobal("fetch", vi.fn(delora));
  vi.mocked(planConsolidation).mockClear();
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

describe("what is shown is what is planned", () => {
  /** From the fields to the plan, without moving focus, so without a blur. */
  async function plan() {
    fireEvent.click(button("Review"));
    await waitFor(() => expect(planConsolidation).toHaveBeenCalled());
  }

  test("a selected card has a field with its whole balance, and the sidebar the value of the fields", async () => {
    hold("DAI", { amount: 100 });
    hold("LINK", { amount: 20 });
    const { user } = await renderLoaded();
    expect(fields()).toEqual([]);
    await user.click(select("DAI"));
    await user.click(select("LINK"));
    expect(fields()).toEqual(["100", "20"]);
    expect(selectedValue()).toBe("$120.00");
    // Max only where the field is below the balance; it puts in the exact balance.
    expect(screen.queryByRole("button", { name: /^Max/ })).not.toBeInTheDocument();
    await user.clear(field("DAI"));
    await user.type(field("DAI"), "1.5");
    await user.click(screen.getByRole("button", { name: "Max, 100 DAI" }));
    expect(field("DAI").value).toBe("100");
  });

  test("a tick shows on its card first; until the sidebar follows, it can't be used", async () => {
    hold("DAI", { amount: 100 });
    hold("LINK", { amount: 20 });
    const { user } = await renderLoaded();
    await user.click(select("DAI"));
    expect(selectedValue()).toBe("$100.00");

    // Outside `act`, which would wait for the sidebar too.
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      select("LINK").click();
      await Promise.resolve();
      expect(fields()).toEqual(["100", "20"]);
      expect(selectedValue()).toBe("$100.00");
      expect(button("Review").closest("[inert]")).not.toBeNull();
      await vi.waitFor(() => expect(selectedValue()).toBe("$120.00"));
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = true;
    }
    expect(button("Review").closest("[inert]")).toBeNull();
  });

  test("an emptied amount counts as 0, also without leaving the field", async () => {
    hold("DAI", { amount: 100 });
    hold("LINK", { amount: 20 });
    const { user } = await renderLoaded();
    await user.click(select("DAI"));
    await user.click(select("LINK"));

    await user.clear(field("DAI"));
    expect(fields()).toEqual(["", "20"]);
    expect(selectedValue()).toBe("$20.00");
    await plan();
    expect(planned()).toEqual(["LINK 20000000"]);
  });

  test("an invalid amount is marked on its card, said in words, and keeps Review disabled", async () => {
    hold("DAI", { amount: 100 });
    const { user } = await renderLoaded();
    await user.click(select("DAI"));
    await user.clear(field("DAI"));
    await user.type(field("DAI"), "100.5");
    expect(field("DAI")).toBeInvalid();
    expect(field("DAI")).toHaveAccessibleDescription("More than your balance of 100 DAI");
    expect(field("DAI").closest("[data-slot=token-card]")).toHaveAttribute("data-invalid");
    expect(button("Review")).toBeDisabled();
    expect(button("Review")).toHaveAccessibleDescription("Fix the amounts marked in red.");
  });

  test("a selected token that a rescan brings back shows its whole balance", async () => {
    hold("DAI", { amount: 100 });
    const link = hold("LINK", { amount: 20 });
    const { user, rescan } = await renderLoaded();
    await user.click(select("DAI"));
    await user.click(select("LINK"));
    held = held.filter((t) => t !== link);
    await rescan();
    await waitFor(() => expect(fields()).toEqual(["100"]));

    held.push(link);
    await rescan();
    await waitFor(() => expect(fields()).toEqual(["100", "20"]));
    expect(selectedValue()).toBe("$120.00");
    await plan();
    expect(planned()).toEqual(["DAI 100000000", "LINK 20000000"]);
  });

  test("an untouched amount follows a balance that dropped, an entered one is then too high", async () => {
    const dai = hold("DAI", { amount: 100 });
    const link = hold("LINK", { amount: 20 });
    const { user, rescan } = await renderLoaded();
    await user.click(select("DAI"));
    await user.click(select("LINK"));
    await user.clear(field("LINK"));
    await user.type(field("LINK"), "20");
    held = [
      { ...dai, amount: 30_000_000n },
      { ...link, amount: 5_000_000n },
    ];
    await rescan();
    await waitFor(() => expect(fields()).toEqual(["30", "20"]));
    expect(field("LINK")).toHaveAccessibleDescription("More than your balance of 5 LINK");
    expect(button("Review")).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Max, 5 LINK" }));
    await plan();
    expect(planned()).toEqual(["DAI 30000000", "LINK 5000000"]);
  });
});

describe("back from a plan that wasn't started", () => {
  const destination = () => screen.getByRole("status", { name: "Destination" }).textContent;
  const back = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("link", { name: "Back" }));

  /** DAI with 40 of its 100, and all LINK, to DAI on mainnet; then on to the plan. */
  async function toPlan(props: Parameters<typeof renderTable>[0] = {}) {
    hold("DAI", { amount: 100 });
    hold("LINK", { amount: 20 });
    hold("WETH");
    const { user } = await renderLoaded(props);
    await user.click(select("DAI"));
    await user.click(select("LINK"));
    await user.clear(field("DAI"));
    await user.type(field("DAI"), "40");
    await user.click(button("Set destination"));
    await user.click(button("Receive DAI"));
    await user.click(button("Review"));
    await waitFor(() => expect(planConsolidation).toHaveBeenCalled());
    expect(planned()).toEqual(["DAI 40000000", "LINK 20000000"]);
    return user;
  }

  test("the selection, amounts and destination are still there", async () => {
    const user = await toPlan();
    await back(user);
    expect(select("DAI")).toBeChecked();
    expect(select("LINK")).toBeChecked();
    expect(select("WETH")).not.toBeChecked();
    expect(fields()).toEqual(["40", "20"]);
    expect(destination()).toBe(`${W1} 1 DAI`);
  });

  test.each<[string, (user: ReturnType<typeof userEvent.setup>) => Promise<void>]>([
    ["deselecting it", (user) => user.click(select("DAI"))],
    ["Clear", (user) => user.click(button("Clear"))],
    ["Refresh", (user) => user.click(refresh())],
  ])("an amount is forgotten after %s", async (_, deselect) => {
    const user = await toPlan();
    await back(user);
    await deselect(user);
    await waitFor(() => expect(select("DAI")).not.toBeChecked());
    await user.click(select("DAI"));
    expect(field("DAI").value).toBe("100");
  });

  test("deselecting one token leaves the amount of another", async () => {
    const user = await toPlan();
    await back(user);
    await user.click(select("LINK"));
    expect(field("DAI").value).toBe("40");
  });

  test("they are gone after the connected wallets change", async () => {
    const user = await toPlan();
    connect(W1);
    await back(user);
    expect(select("DAI")).not.toBeChecked();
    expect(screen.getByText("No tokens selected")).toBeInTheDocument();
  });

  test("a selection that was changed there doesn't come back later", async () => {
    const user = await toPlan();
    await back(user);
    await user.click(button("Clear"));
    await user.click(screen.getByRole("link", { name: "Elsewhere" }));
    await back(user);
    expect(screen.getByText("No tokens selected")).toBeInTheDocument();
  });
});

describe("when Delora fails", () => {
  test("without any price the total says so, and Refresh asks for prices again, once", async () => {
    hold("DAI", { amount: 100 });
    hold("LINK", { amount: 20 });
    priceAnswer = () => "down";
    const { user } = await renderLoaded();
    expect(total()).toBe("No price");

    priceAnswer = () => "ok";
    priceRequests = [];
    await user.click(refresh());
    await waitFor(() => expect(total()).toBe("$120.00"));
    await waitFor(() => expect(refresh()).toBeEnabled());
    expect(priceRequests).toHaveLength(1);
    expect(discoverZerionTokens).toHaveBeenCalledTimes(2); // Once per wallet, on load
  });

  test("Refresh also updates prices that are known, and keeps them when it fails", async () => {
    const dai = hold("DAI", { amount: 100 });
    const { user } = await renderLoaded();
    prices.set(dai.token, 2);
    await user.click(refresh());
    await waitFor(() => expect(total()).toBe("$200.00"));

    priceAnswer = () => "down";
    priceRequests = [];
    await waitFor(() => expect(refresh()).toBeEnabled());
    await user.click(refresh());
    await waitFor(() => expect(priceRequests).toHaveLength(1));
    await waitFor(() => expect(refresh()).toBeEnabled());
    expect(total()).toBe("$200.00");
  });

  test("a token found by a refresh doesn't stop the new prices of the others", async () => {
    const dai = hold("DAI", { amount: 100 });
    const { user } = await renderLoaded();
    prices.set(dai.token, 2);
    hold("LINK", { amount: 20 });
    // The refresh's own request is still running when the new token is found.
    priceAnswer = (pairs) => (pairs.length === 1 ? "hangs" : "ok");
    await user.click(refresh());
    await waitFor(() => expect(total()).toBe("$220.00"));
  });

  test("a price request that hangs gives up after 15 s and leaves the other prices", async () => {
    vi.useFakeTimers();
    for (let i = 0; i < 60; i++) hold(`T${i}`);
    priceAnswer = (pairs) => (pairs.length < 50 ? "hangs" : "ok");
    renderTable();
    // React renders at the end of `act`, and only then are the prices asked for.
    await act(() => vi.advanceTimersByTimeAsync(100));
    await act(() => vi.advanceTimersByTimeAsync(13_900));
    expect(priceRequests.map((pairs) => pairs.length)).toEqual([50, 10]);
    expect(total()).toBe("Loading total balance");

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(total()).toBe("$50.00");
    expect(screen.getByText("10 tokens have no price and aren't counted")).toBeInTheDocument();
  });

  test("a token list that hangs gives up after 15 s, and Refresh works again", async () => {
    vi.useFakeTimers();
    hold("DAI", { amount: 5 });
    hold("USDC", { amount: 5, chainId: BASE });
    catalogAnswer = (chainId) => (chainId === BASE ? "hangs" : "ok");
    renderTable();
    await act(() => vi.advanceTimersByTimeAsync(14_000));
    expect(refresh()).toBeDisabled();

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(refresh()).toBeEnabled();
    expect(total()).toBe("$5.00");
    expect(screen.getByText(/token list for Base/)).toBeInTheDocument();

    catalogAnswer = () => "ok";
    fireEvent.click(refresh());
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(total()).toBe("$10.00");
    expect(screen.queryByText(/token list for/)).not.toBeInTheDocument();
  });

  test("names every chain whose token list fails", async () => {
    hold("DAI", { amount: 5 });
    hold("USDC", { amount: 5, chainId: BASE });
    catalogAnswer = (chainId) => (chainId === BASE || chainId === 42161 ? "down" : "ok");
    await renderLoaded();
    expect(total()).toBe("$5.00");
    expect(
      screen.getByText(
        /^Couldn't load the token list for (Base and Arbitrum One|Arbitrum One and Base)\. Some tokens there may be missing/,
      ),
    ).toBeInTheDocument();
  });
});

describe("filters, focus and announcements", () => {
  const search = () => screen.getByRole("textbox", { name: "Search tokens" });
  const list = () => screen.getByRole("region", { name: "Tokens" });
  /** What screen readers are told about the selection. */
  const announced = () =>
    Array.from(document.querySelectorAll("[aria-live='polite']"), (region) => region.textContent).filter((text) =>
      text?.includes("selected"),
    );

  test.each(["desktop", "mobile"] as const)("on %s, Clear moves focus to the list", async (viewport) => {
    setViewport(viewport);
    hold("DAI");
    const { user } = await renderLoaded();
    await user.click(select("DAI"));
    act(() => button("Clear").focus());
    await user.keyboard("{Enter}");
    expect(select("DAI")).not.toBeChecked();
    expect(list()).toHaveFocus();
    await user.tab();
    expect(list()).toContainElement(document.activeElement as HTMLElement);
  });

  test.each([
    ["some tokens match", "dai"],
    ["nothing matches", "nope"],
  ])("Clear filters moves focus to the list when %s", async (_, query) => {
    hold("DAI");
    hold("LINK");
    const { user } = await renderLoaded();
    await user.type(search(), query);
    act(() => button("Clear filters").focus());
    await user.keyboard("{Enter}");
    expect(search()).toHaveValue("");
    expect(list()).toHaveFocus();
  });

  test.each(["desktop", "mobile"] as const)("on %s, one region announces the selection", async (viewport) => {
    setViewport(viewport);
    for (let i = 0; i < 2; i++) hold(`T${i}`);
    const { user } = await renderLoaded();
    expect(announced()).toEqual(["No tokens selected"]);
    const region = screen.getByText("No tokens selected");

    await user.click(select("T0"));
    expect(announced()).toEqual(["1 token selected"]);
    await user.click(select("T1"));
    expect(announced()).toEqual(["2 tokens selected"]);
    await user.click(button("Clear"));
    expect(announced()).toEqual(["No tokens selected"]);
    expect(screen.getByText("No tokens selected")).toBe(region);
  });

  test.each(["desktop", "mobile"] as const)(
    "on %s, the mode switch is one element for both modes",
    async (viewport) => {
      setViewport(viewport);
      hold("DAI");
      const { user } = await renderLoaded();
      const payment = button("Send exact amount");

      await user.click(payment);
      expect(screen.getByRole("textbox", { name: "Amount they receive" })).toBeInTheDocument();
      // Or it couldn't move from one side to the other, and the focus would be lost.
      expect(button("Send exact amount")).toBe(payment);
      expect(payment).toHaveFocus();
    },
  );

  test("announces that the limit of 50 is reached", async () => {
    for (let i = 0; i < 51; i++) hold(`T${i}`);
    await renderLoaded();
    // Ticked cards go above the page, and the page fills up again.
    for (let i = 0; i < 50; i++) fireEvent.click(screen.getAllByRole("checkbox", { name: /^Select / })[i]);
    expect(announced()).toEqual(["50 tokens selected (maximum)"]);
  }, 20_000);
});

describe("By wallet", () => {
  const titles = () => screen.getAllByRole("heading", { name: /^By / }).map((title) => title.textContent);

  test.each(["desktop", "mobile"] as const)("on %s, only with more than one wallet", async (viewport) => {
    setViewport(viewport);
    hold("USDC", { amount: 300 });
    const open = async () => {
      if (viewport === "mobile") await userEvent.click(await screen.findByRole("button", { name: "Show breakdown" }));
      await screen.findByRole("img", { name: /^By token: USD-like/ });
    };
    renderTable({ addresses: [W1] });
    await open();
    expect(titles()).toEqual(["By token", "By chain"]);
    cleanup();
    forgetTabRuns();

    // Also when only one of them has tokens.
    renderTable();
    await open();
    expect(titles()).toEqual(["By token", "By wallet", "By chain"]);
  });
});
