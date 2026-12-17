import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Address } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { DestinationSelection } from "~/components/consolidation-stages/select-destination-stage";
import { TokenPriceProvider } from "~/context/token-price-provider";
import type { AccountsMap } from "~/lib/accounts";
import { discoverZerionTokens, fetchTokenBalances } from "~/lib/api";
import { planConsolidation } from "~/lib/planning";
import type { TokenAmount } from "~/lib/types";
import { WalletTable } from ".";

// The table, the hook, the price provider and the modal are real. Delora is a fake `fetch`; balances, discovery and
// planning, which read from chains, are replaced, and so is the modal's destination form.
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
vi.mock("~/hooks/use-connected-addresses", () => ({ useConnectedAddresses: () => [] }));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useWalletClient: () => ({ data: {} }),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/components/consolidation-stages/select-destination-stage", () => ({
  SelectDestinationStage: ({ onChange }: { onChange: (next: DestinationSelection) => void }) => (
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

function renderTable(props: { accounts?: AccountsMap; showSafesTab?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <TokenPriceProvider>
        <WalletTable connectedAddresses={[W1, W2]} {...props} />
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
  return screen.queryByText("Loading total balance")?.textContent ?? label.nextElementSibling?.textContent;
};
const button = (name: string) => screen.getByRole("button", { name });
const select = (symbol: string) => screen.getByRole("checkbox", { name: new RegExp(`^Select ${symbol} on`) });
const refresh = () => button("Refresh balances");
const dialog = () => within(screen.getByRole("dialog"));
/** Symbol and amount of each token the last plan was made for. */
const planned = () => vi.mocked(planConsolidation).mock.lastCall?.[0].map((t) => `${t.symbol} ${t.amount}`);

beforeEach(() => {
  held = [];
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("what is shown is what is planned", () => {
  const fields = () =>
    dialog()
      .getAllByRole("textbox")
      .map((field) => (field as HTMLInputElement).value);

  /** From the amounts to the plan, without moving focus, so without a blur that would tidy up the fields. */
  async function plan() {
    fireEvent.click(button("Next"));
    fireEvent.click(button("Set destination"));
    fireEvent.click(button("Next"));
    await waitFor(() => expect(planConsolidation).toHaveBeenCalled());
  }

  test("an emptied amount counts as 0, also without leaving the field", async () => {
    hold("DAI", { amount: 100 });
    hold("LINK", { amount: 20 });
    const { user } = await renderLoaded();
    await user.click(select("DAI"));
    await user.click(select("LINK"));
    await user.click(button("Consolidate tokens"));
    expect(dialog().getByText("$120.00")).toBeInTheDocument();

    await user.clear(dialog().getAllByRole("textbox")[0]);
    expect(fields()).toEqual(["", "20"]);
    expect(dialog().getAllByText("$20.00").length).toBeGreaterThan(0);
    expect(dialog().queryByText("$120.00")).not.toBeInTheDocument();
    await plan();
    expect(planned()).toEqual(["LINK 20000000"]);
  });

  test("a selected token that a rescan brings back shows its whole balance", async () => {
    hold("DAI", { amount: 100 });
    const link = hold("LINK", { amount: 20 });
    const { user, rescan } = await renderLoaded();
    await user.click(select("DAI"));
    await user.click(select("LINK"));
    held = held.filter((t) => t !== link);
    await rescan();
    await user.click(button("Consolidate tokens"));
    expect(fields()).toEqual(["100"]);

    held.push(link);
    await rescan();
    await waitFor(() => expect(fields()).toEqual(["100", "20"]));
    expect(dialog().getByText("$120.00")).toBeInTheDocument();
    await plan();
    expect(planned()).toEqual(["DAI 100000000", "LINK 20000000"]);
  });

  test("an amount above a balance that dropped shows what is left", async () => {
    const dai = hold("DAI", { amount: 100 });
    const { user, rescan } = await renderLoaded();
    await user.click(select("DAI"));
    await user.click(button("Consolidate tokens"));
    held = [{ ...dai, amount: 30_000_000n }];
    await rescan();
    await waitFor(() => expect(fields()).toEqual(["30"]));
    await plan();
    expect(planned()).toEqual(["DAI 30000000"]);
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
    await act(() => vi.advanceTimersByTimeAsync(14_000));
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

  test("switching between Addresses and Safes clears the filters and keeps focus on the tab", async () => {
    hold("DAI");
    hold("LINK");
    hold("WETH", { wallet: W2 });
    const controlled = { chainId: 1, owners: [W1], threshold: 1, nonce: 0, version: "1.4.1", controlled: true };
    const accounts: AccountsMap = new Map([
      [W2, { kind: "safe", address: W2, ownerAddress: W1, deployments: { 1: controlled }, fetchedAt: 0 }],
    ]);
    const { user } = await renderLoaded({ accounts, showSafesTab: true });
    await user.type(search(), "dai");
    expect(screen.queryByRole("checkbox", { name: /^Select LINK/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Safes" }));
    expect(search()).toHaveValue("");
    expect(select("WETH")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Safes" })).toHaveFocus();
  });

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

  test("announces that the limit of 50 is reached", async () => {
    for (let i = 0; i < 51; i++) hold(`T${i}`);
    const { user } = await renderLoaded();
    for (let page = 1; page <= 5; page++) {
      await user.click(screen.getByRole("checkbox", { name: "Select page" }));
      if (page < 5) await user.click(button("Go to next page"));
    }
    expect(announced()).toEqual(["50 tokens selected (maximum)"]);
  }, 20_000);
});
