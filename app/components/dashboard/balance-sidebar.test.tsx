import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Address } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { WalletTable } from "~/components/wallet-table";
import type { AccountsMap } from "~/lib/accounts";
import { type DeloraCatalog, discoverZerionTokens, fetchDeloraTokensForChain, fetchTokenBalances } from "~/lib/api";
import type { TokenAmount } from "~/lib/types";
import { BalanceSidebar } from "./balance-sidebar";

vi.mock("~/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api")>()),
  fetchDeloraTokensForChain: vi.fn(),
  fetchTokenBalances: vi.fn(),
  discoverZerionTokens: vi.fn(),
  checkRoutableToUsdc: vi.fn().mockResolvedValue(false),
}));
const prices = new Map<string, number>();
const priceFor = (t: { token: string }) => prices.get(t.token);
vi.mock("~/context/token-price-provider", () => ({
  usePriceMap: () => ({ priceFor, isPending: () => false }),
  useRegisterPrices: () => {},
}));
vi.mock("~/hooks/use-consolidation-records", () => ({ useConsolidationRecords: () => ({ consolidations: [] }) }));
vi.mock("~/hooks/use-connected-addresses", () => ({ useConnectedAddresses: () => [] }));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
// The modal itself is real; only its first stage is replaced.
vi.mock("~/components/consolidation-stages/select-amount-stage", () => ({
  SelectAmountStage: ({ tokens }: { tokens: TokenAmount[] }) => (
    <p data-testid="amounts">{tokens.map((t) => t.symbol).join(" ")}</p>
  ),
}));

const W1 = "0x1111111111111111111111111111111111111111" as Address;
const W2 = "0x2222222222222222222222222222222222222222" as Address;

let nextToken = 1;
const token = (symbol: string, chainId = 1, walletAddress = W1): TokenAmount => ({
  symbol,
  name: symbol,
  chainId,
  walletAddress,
  token: `0x${(nextToken++).toString(16).padStart(40, "a")}` as Address,
  amount: 1_000_000n,
  decimals: 6,
});

const pie = (title: string) => screen.getByRole("heading", { name: title }).closest("section") as HTMLElement;
/** The text of each row, without the fallback letters of icons. */
const pieRows = (title: string) =>
  within(pie(title))
    .getAllByRole("listitem")
    .map((row) => {
      const copy = row.cloneNode(true) as HTMLElement;
      for (const hidden of copy.querySelectorAll("[aria-hidden]")) hidden.remove();
      return copy.textContent;
    });
const total = () => screen.getByText("Total balance").nextElementSibling?.textContent;

beforeEach(() => {
  nextToken = 1;
  prices.clear();
});

describe("BalanceSidebar", () => {
  type Priced = [TokenAmount, number | undefined];

  function renderSidebar(
    held: Priced[],
    {
      selected = [],
      isLoading = false,
      pending = [],
    }: { selected?: TokenAmount[]; isLoading?: boolean; pending?: TokenAmount[] } = {},
  ) {
    const usd = new Map(held);
    return render(
      <BalanceSidebar
        tokens={held.map(([t]) => t)}
        selected={selected}
        usdOf={(t) => usd.get(t)}
        isPricePending={(t) => pending.includes(t)}
        isLoading={isLoading}
        isRefreshing={false}
        onRefresh={() => {}}
        onClear={() => {}}
        action={<button type="button">Consolidate tokens</button>}
      />,
    );
  }

  test("total, selected value and share", () => {
    const eth = token("ETH", 42161);
    renderSidebar(
      [
        [eth, 100],
        [token("USDC"), 300],
      ],
      { selected: [eth] },
    );

    expect(total()).toBe("$400.00");
    expect(screen.getByText("1 token selected")).toBeInTheDocument();
    expect(screen.getByText("25% of your balance").previousElementSibling).toHaveTextContent("$100.00");
    expect(screen.getByRole("img", { name: "ETH on Arbitrum One" })).toBeInTheDocument();
  });

  test("2 tokens without a price: '2 tokens have no price and aren't counted'", () => {
    renderSidebar([
      [token("A"), undefined],
      [token("B"), undefined],
      [token("USDC"), 300],
    ]);

    expect(screen.getByText("2 tokens have no price and aren't counted")).toBeInTheDocument();
    expect(total()).toBe("$300.00");
  });

  test("1 token without a price, and a price still loading isn't 'no price'", () => {
    const late = token("LATE");
    renderSidebar(
      [
        [token("A"), undefined],
        [late, undefined],
        [token("USDC"), 300],
      ],
      { pending: [late] },
    );
    expect(screen.getByText("1 token has no price and isn't counted")).toBeInTheDocument();
  });

  test("nothing priced: no pies and no NaN", () => {
    const rare = token("RARE");
    const { container } = renderSidebar([[rare, undefined]], { selected: [rare] });

    expect(container.textContent).not.toMatch(/NaN/);
    expect(container.textContent).not.toMatch(/of your balance/);
    expect(screen.queryByText("Breakdown")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /^By/ })).not.toBeInTheDocument();
    expect(total()).toBe("No price");
    expect(screen.getByText("1 token selected").parentElement?.nextElementSibling).toHaveTextContent("No price");
  });

  test("a selection that is partly without a price says so", () => {
    const usdc = token("USDC");
    const rare = token("RARE");
    renderSidebar(
      [
        [usdc, 300],
        [rare, undefined],
      ],
      { selected: [usdc, rare] },
    );
    expect(screen.getByText("2 tokens selected, 1 without a price")).toBeInTheDocument();
  });

  test("total is a placeholder while loading", () => {
    const { container } = renderSidebar(
      [
        [token("USDC"), 300],
        [token("A"), undefined],
      ],
      { isLoading: true },
    );

    expect(screen.getByText("Loading total balance")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/\$/);
    expect(container.textContent).not.toMatch(/no price/);
  });

  test("one wallet: the By wallet pie is still there, with one full ring", () => {
    renderSidebar([
      [token("USDC"), 300],
      [token("ETH"), 100],
    ]);

    const ring = pie("By wallet").querySelectorAll("[data-slot='pie-slice']");
    expect(Array.from(ring).map((s) => s.tagName)).toEqual(["circle"]);
    expect(pieRows("By wallet")).toEqual(["0x1111..1111$400.00100%"]);
  });

  test("8 selected tokens show six icons and '+2'", () => {
    const held = Array.from({ length: 8 }, (_, i) => token(`T${i}`));
    renderSidebar(
      held.map((t) => [t, 1]),
      { selected: held },
    );
    expect(screen.getAllByRole("img", { name: /^T\d on Ethereum$/ })).toHaveLength(6);
    expect(screen.getByText("+2")).toBeInTheDocument();
  });

  test("children replace the pies", () => {
    render(
      <BalanceSidebar
        tokens={[token("USDC")]}
        selected={[]}
        usdOf={() => 1}
        isLoading={false}
        isRefreshing={false}
        onRefresh={() => {}}
        onClear={() => {}}
        action={null}
      >
        <p>Steps</p>
      </BalanceSidebar>,
    );
    expect(screen.getByText("Steps")).toBeInTheDocument();
    expect(screen.queryByText("Breakdown")).not.toBeInTheDocument();
  });
});

describe("on the dashboard", () => {
  let held: TokenAmount[] = [];
  let setDesktop: (desktop: boolean) => void;

  /** Viewport: `matchMedia` answers for the app's only query, "at least 768 px wide". */
  function setViewport(kind: "desktop" | "mobile") {
    const listeners = new Set<() => void>();
    const query = {
      matches: kind === "desktop",
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    };
    window.matchMedia = vi.fn().mockReturnValue(query);
    setDesktop = (desktop) =>
      act(() => {
        query.matches = desktop;
        for (const listener of listeners) listener();
      });
  }

  function hold(symbol: string, price: number | undefined, chainId = 1, wallet = W1) {
    const t = token(symbol, chainId, wallet);
    held.push(t);
    if (price !== undefined) prices.set(t.token, price);
    return t;
  }

  async function renderDashboard(props: { accounts?: AccountsMap; showSafesTab?: boolean } = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <WalletTable connectedAddresses={[W1, W2]} {...props} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.queryByText("Loading total balance")).not.toBeInTheDocument());
    return { user: userEvent.setup({ pointerEventsCheck: 0 }), client };
  }

  const select = (symbol: string) => screen.getByRole("checkbox", { name: new RegExp(`^Select ${symbol} on`) });
  const summary = () => within(screen.getByRole("complementary", { name: "Summary" }));
  const consolidate = () => screen.getByRole("button", { name: "Consolidate tokens" });

  beforeEach(() => {
    held = [];
    setViewport("desktop");
    vi.mocked(discoverZerionTokens).mockResolvedValue([]);
    vi.mocked(fetchDeloraTokensForChain).mockImplementation(async (chainId) => {
      const catalog = new Map<string, DeloraCatalog extends ReadonlyMap<string, infer T> ? T : never>();
      for (const t of held.filter((h) => h.chainId === chainId)) {
        catalog.set(t.token.toLowerCase(), { address: t.token, symbol: t.symbol, name: "", decimals: 6, priceUSD: 1 });
      }
      return catalog;
    });
    vi.mocked(fetchTokenBalances).mockImplementation(async (chainId, _wallets, refs) =>
      held.filter((t) => t.chainId === chainId && refs.some((r) => r.token.toLowerCase() === t.token.toLowerCase())),
    );
  });

  test("the button is there but disabled with nothing selected", async () => {
    hold("USDC", 300);
    const { user } = await renderDashboard();

    expect(summary().getByText("Select the tokens you want to consolidate.")).toBeInTheDocument();
    expect(summary().getByRole("button", { name: "Consolidate tokens" })).toBeDisabled();

    await user.click(select("USDC"));
    expect(consolidate()).toBeEnabled();
    await user.click(consolidate());
    expect(within(screen.getByRole("dialog")).getByTestId("amounts")).toHaveTextContent("USDC");
  });

  test("Clear empties the selection", async () => {
    hold("USDC", 300);
    const { user } = await renderDashboard();
    await user.click(select("USDC"));
    await user.click(summary().getByRole("button", { name: "Clear" }));
    expect(select("USDC")).not.toBeChecked();
    expect(consolidate()).toBeDisabled();
  });

  test("a filtered-out selected token still counts", async () => {
    hold("WETH", 100);
    hold("USDC", 300);
    const { user } = await renderDashboard();

    await user.click(select("WETH"));
    await user.type(screen.getByRole("textbox", { name: "Search tokens" }), "usdc");
    expect(screen.queryByRole("checkbox", { name: /^Select WETH/ })).not.toBeInTheDocument();
    expect(summary().getByText("1 token selected")).toBeInTheDocument();
    expect(summary().getByText("25% of your balance")).toBeInTheDocument();
  });

  test("a selected token that is gone after refresh no longer counts", async () => {
    const weth = hold("WETH", 100);
    hold("USDC", 300);
    const { user, client } = await renderDashboard();
    await user.click(select("WETH"));
    await user.click(select("USDC"));
    expect(summary().getByText("2 tokens selected")).toBeInTheDocument();

    // A background rescan, unlike the refresh button, keeps the selection.
    held = held.filter((t) => t !== weth);
    await act(() => client.invalidateQueries({ queryKey: ["catalog-balances"] }));

    await waitFor(() => expect(summary().getByText("1 token selected")).toBeInTheDocument());
    expect(summary().getByText("100% of your balance")).toBeInTheDocument();
    await user.click(consolidate());
    expect(screen.getByText("Adjust amounts for 1 selected token.")).toBeInTheDocument();
  });

  test("a selected token that is gone frees its place under the limit of 50", async () => {
    const gone = hold("GONE", 1000);
    for (let i = 0; i < 50; i++) hold(`T${String(i).padStart(2, "0")}`, 500 - i);
    const { user, client } = await renderDashboard();
    for (let page = 1; page <= 5; page++) {
      await user.click(screen.getByRole("checkbox", { name: "Select page" }));
      if (page < 5) await user.click(screen.getByRole("button", { name: "Go to next page" }));
    }
    expect(summary().getByText("50 tokens selected (maximum)")).toBeInTheDocument();

    held = held.filter((t) => t !== gone);
    await act(() => client.invalidateQueries({ queryKey: ["catalog-balances"] }));
    await waitFor(() => expect(summary().getByText("49 tokens selected")).toBeInTheDocument());
    await user.click(select("T49"));
    expect(summary().getByText("50 tokens selected (maximum)")).toBeInTheDocument();

    // It comes back unselected.
    held.push(gone);
    await act(() => client.invalidateQueries({ queryKey: ["catalog-balances"] }));
    await waitFor(() => expect(screen.getByText(/^51 tokens/)).toBeInTheDocument());
    expect(summary().getByText("50 tokens selected (maximum)")).toBeInTheDocument();
  }, 20_000);

  test("pies ignore the active filter", async () => {
    hold("WETH", 100, 42161);
    hold("USDC", 300, 8453, W2);
    const { user } = await renderDashboard();
    const before = ["By type", "By wallet", "By chain"].map(pieRows);
    expect(before).toEqual([
      ["USD-like$300.0075%", "ETH-like$100.0025%"],
      ["0x2222..2222$300.0075%", "0x1111..1111$100.0025%"],
      ["Base$300.0075%", "Arbitrum One$100.0025%"],
    ]);

    await user.type(screen.getByRole("textbox", { name: "Search tokens" }), "usdc");
    expect(screen.getByText("1 of 2 tokens")).toBeInTheDocument();
    expect(["By type", "By wallet", "By chain"].map(pieRows)).toEqual(before);
    expect(total()).toBe("$400.00");
  });

  test("the numbers, pies and selection are about the active tab", async () => {
    hold("USDC", 300);
    hold("WETH", 100, 1, W2);
    const controlled = { chainId: 1, owners: [W1], threshold: 1, nonce: 0, version: "1.4.1", controlled: true };
    const accounts: AccountsMap = new Map([
      [W2, { kind: "safe", address: W2, ownerAddress: W1, deployments: { 1: controlled }, fetchedAt: 0 }],
    ]);
    const { user } = await renderDashboard({ accounts, showSafesTab: true });
    expect(total()).toBe("$300.00");
    await user.click(select("USDC"));

    await user.click(screen.getByRole("tab", { name: "Safes" }));
    expect(total()).toBe("$100.00");
    expect(pieRows("By type")).toEqual(["ETH-like$100.00100%"]);
    expect(summary().getByText("Nothing selected yet")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Addresses" }));
    expect(select("USDC")).not.toBeChecked();
  });

  describe("mobile", () => {
    beforeEach(() => setViewport("mobile"));

    test("the breakdown opens and closes under the total", async () => {
      hold("USDC", 300);
      const { user } = await renderDashboard();
      expect(screen.getByText("Total balance")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "By type" })).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Show breakdown" }));
      expect(pieRows("By type")).toEqual(["USD-like$300.00100%"]);
      const hide = screen.getByRole("button", { name: "Hide breakdown" });
      expect(hide).toHaveAttribute("aria-expanded", "true");
      await user.click(hide);
      expect(screen.queryByRole("heading", { name: "By type" })).not.toBeInTheDocument();
    });

    test("the bar appears with the selection and Clear removes it", async () => {
      hold("USDC", 300);
      hold("WETH", 100);
      const { user } = await renderDashboard();
      expect(screen.queryByRole("button", { name: "Consolidate tokens" })).not.toBeInTheDocument();

      await user.click(select("USDC"));
      const bar = within(screen.getByRole("region", { name: "Selection" }));
      expect(bar.getByText("$300.00")).toBeInTheDocument();
      expect(bar.getByText("1 token selected")).toBeInTheDocument();
      expect(bar.getByRole("button", { name: "Consolidate tokens" })).toBeEnabled();

      await user.click(bar.getByRole("button", { name: "Clear" }));
      expect(screen.queryByRole("region", { name: "Selection" })).not.toBeInTheDocument();
    });

    test("rotating the phone or losing the selected token keeps the open modal and the search", async () => {
      const usdc = hold("USDC", 300);
      hold("WETH", 100);
      const { user, client } = await renderDashboard();
      await user.type(screen.getByRole("textbox", { name: "Search tokens" }), "usdc");
      await user.click(select("USDC"));
      await user.click(consolidate());
      const dialog = screen.getByRole("dialog");

      setDesktop(true);
      expect(screen.getByRole("dialog")).toBe(dialog);
      setDesktop(false);

      held = held.filter((t) => t !== usdc);
      await act(() => client.invalidateQueries({ queryKey: ["catalog-balances"] }));
      await waitFor(() => expect(screen.queryByText("1 token selected")).not.toBeInTheDocument());
      expect(screen.getByRole("dialog")).toBe(dialog);
      await user.keyboard("{Escape}");
      expect(screen.getByRole("textbox", { name: "Search tokens" })).toHaveValue("usdc");
    });
  });
});
