import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { resetDashboardForm } from "test/dashboard-form-mock";
import type { Address } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { AccountsMap } from "~/lib/accounts";
import { type DeloraCatalog, discoverZerionTokens, fetchDeloraTokensForChain, fetchTokenBalances } from "~/lib/api";
import { ACCOUNTS, type RunScope } from "~/lib/run-scope";
import type { TokenAmount } from "~/lib/types";
import { BalanceSidebar } from "./balance-sidebar";
import { TokenWorkspace } from "./token-workspace";

vi.mock("react-router", () => ({ useNavigate: () => () => {}, Link: () => null }));
vi.mock("~/context/run-provider", async () => (await import("test/dashboard-form-mock")).dashboardForm);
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
vi.mock("~/hooks/use-connected-addresses", () => ({ useConnectedAddresses: () => [W1] }));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useAccount: () => ({ addresses: [W1] }),
  usePublicClient: () => undefined,
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/components/railgun/railgun-pool-warning", () => ({ RailgunPoolWarning: () => null }));

const W1 = vi.hoisted(() => "0x1111111111111111111111111111111111111111" as Address);
const W2 = "0x2222222222222222222222222222222222222222" as Address;
const SAFE = "0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe" as Address;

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
const total = () =>
  screen.getByText("Total balance").closest("[data-slot=total-header]")?.querySelector("[data-slot=total]")
    ?.textContent;

beforeEach(() => {
  resetDashboardForm();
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

  async function renderDashboard(props: { scope?: RunScope; addresses?: Address[]; accounts?: AccountsMap } = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <TokenWorkspace scope={ACCOUNTS} addresses={[W1, W2]} {...props} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.queryByText(/^Loading (the|total) balance$/)).not.toBeInTheDocument());
    return { user: userEvent.setup({ pointerEventsCheck: 0 }), client };
  }

  const select = (symbol: string) => screen.getByRole("checkbox", { name: new RegExp(`^Select ${symbol} on`) });
  const summary = () => within(screen.getByRole("complementary", { name: "Summary" }));
  const consolidate = () => screen.getByRole("button", { name: "Consolidate tokens" });
  const selectedValue = () => summary().getByText("Selected").nextElementSibling?.textContent;
  const amountFields = () => screen.queryAllByRole("textbox", { name: /^Amount of/ });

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

  test("nothing selected: a disabled button and the pies; selected: the destination and Review instead", async () => {
    hold("USDC", 300);
    const { user } = await renderDashboard();

    expect(summary().getByText("Select tokens in the list to consolidate them.")).toBeInTheDocument();
    expect(summary().getByRole("button", { name: "Consolidate tokens" })).toBeDisabled();
    expect(summary().getByText("Breakdown")).toBeInTheDocument();

    await user.click(select("USDC"));
    expect(summary().queryByRole("button", { name: "Consolidate tokens" })).not.toBeInTheDocument();
    expect(summary().queryByText("Breakdown")).not.toBeInTheDocument();
    expect(summary().getByText("Send to")).toBeInTheDocument();
    expect(selectedValue()).toBe("$300.00");
    expect(summary().getByRole("button", { name: "Review" })).toBeEnabled();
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
    expect(selectedValue()).toBe("$100.00");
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
    expect(selectedValue()).toBe("$300.00");
    expect(amountFields()).toHaveLength(1);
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

  describe("in a Safe", () => {
    const deployment = (chainId: number, threshold: number, controlled = true) => ({
      chainId,
      owners: [W1, W2, SAFE],
      threshold,
      nonce: 0,
      version: "1.4.1",
      controlled,
    });
    const renderSafe = (...deployments: ReturnType<typeof deployment>[]) =>
      renderDashboard({
        scope: { kind: "safe", safe: SAFE },
        addresses: [SAFE],
        accounts: new Map([
          [
            SAFE.toLowerCase(),
            {
              kind: "safe",
              address: SAFE,
              ownerAddress: W1,
              deployments: Object.fromEntries(deployments.map((d) => [d.chainId, d])),
              fetchedAt: 0,
            },
          ],
        ]),
      });

    test("the balance is the Safe's, and nothing compares wallets", async () => {
      hold("USDC", 300, 8453, SAFE);
      hold("WETH", 100, 42161, SAFE); // not controlled there
      hold("DAI", 50);
      const { user } = await renderSafe(deployment(8453, 2), deployment(42161, 2, false));
      expect(
        screen
          .getByText("Balance in this Safe")
          .closest("[data-slot=total-header]")
          ?.querySelector("[data-slot=total]"),
      ).toHaveTextContent("$300.00");
      expect(screen.getAllByRole("checkbox", { name: /^Select (?!page)/ })).toHaveLength(1);
      expect(screen.queryByRole("heading", { name: "By wallet" })).not.toBeInTheDocument();
      expect(pieRows("By type")).toEqual(["USD-like$300.00100%"]);
      expect(pieRows("By chain")).toEqual(["Base$300.00100%"]);
      expect(screen.queryByRole("button", { name: /Wallets/ })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Chains/ })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /^Order by/ }));
      expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).not.toContain("Wallet");
    });

    test("it goes to this Safe, and says which owners must sign", async () => {
      hold("USDC", 300, 8453, SAFE);
      const { user } = await renderSafe(deployment(8453, 2));
      expect(screen.queryByText(/owners must sign/)).not.toBeInTheDocument();
      await user.click(select("USDC"));
      expect(summary().getByText("This Safe")).toBeInTheDocument();
      expect(
        summary()
          .getAllByText(/must sign/)
          .map((text) => text.textContent),
      ).toEqual(["2 of 3 owners must sign"]);
    });

    test("thresholds that differ: only that other owners sign too", async () => {
      hold("USDC", 300, 8453, SAFE);
      hold("DAI", 300, 42161, SAFE);
      const { user } = await renderSafe(deployment(8453, 2), deployment(42161, 3));
      await user.click(select("USDC"));
      await user.click(select("DAI"));
      expect(summary().getByText("Other owners must sign too")).toBeInTheDocument();
    });

    test("one owner signs: nothing about others", async () => {
      hold("USDC", 300, 8453, SAFE);
      const { user } = await renderSafe(deployment(8453, 1));
      await user.click(select("USDC"));
      expect(summary().queryByText(/must sign/)).not.toBeInTheDocument();
    });

    test("without tokens it says so about the Safe", async () => {
      await renderSafe(deployment(8453, 2));
      expect(await screen.findByText("No tokens in this Safe")).toBeInTheDocument();
    });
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
      expect(screen.queryByRole("button", { name: "Next" })).not.toBeInTheDocument();

      await user.click(select("USDC"));
      const bar = within(screen.getByRole("region", { name: "Selection" }));
      expect(bar.getByText("$300.00")).toBeInTheDocument();
      expect(bar.getByText("1 token selected")).toBeInTheDocument();
      expect(bar.getByRole("button", { name: "Next" })).toBeEnabled();

      await user.click(bar.getByRole("button", { name: "Clear" }));
      expect(screen.queryByRole("region", { name: "Selection" })).not.toBeInTheDocument();
    });

    test("the destination step: rotating the phone keeps it, losing the selected token ends it, the search stays", async () => {
      const usdc = hold("USDC", 300);
      hold("WETH", 100);
      const { user, client } = await renderDashboard();
      await user.type(screen.getByRole("textbox", { name: "Search tokens" }), "usdc");
      await user.click(select("USDC"));
      await user.click(screen.getByRole("button", { name: "Next" }));
      expect(screen.getByRole("heading", { name: "Where should it go?" })).toHaveFocus();
      expect(screen.getByRole("region", { name: "Tokens", hidden: true })).not.toBeVisible();

      setDesktop(true);
      expect(summary().getByRole("button", { name: "Review" })).toBeInTheDocument();
      setDesktop(false);
      expect(screen.getByRole("heading", { name: "Where should it go?" })).toBeInTheDocument();

      held = held.filter((t) => t !== usdc);
      await act(() => client.invalidateQueries({ queryKey: ["catalog-balances"] }));
      await waitFor(() =>
        expect(screen.queryByRole("heading", { name: "Where should it go?" })).not.toBeInTheDocument(),
      );
      expect(screen.getByRole("textbox", { name: "Search tokens" })).toHaveValue("usdc");
    });

    test("the back link returns to the tokens with the amounts as they were", async () => {
      hold("USDC", 300);
      const { user } = await renderDashboard();
      await user.click(select("USDC"));
      await user.clear(amountFields()[0]);
      await user.type(amountFields()[0], "0.4");
      await user.click(screen.getByRole("button", { name: "Next" }));
      expect(within(screen.getByRole("region", { name: "Review" })).getByText("$120.00")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Tokens" }));
      expect(amountFields()[0]).toHaveValue("0.4");
      expect(select("USDC")).toBeChecked();
    });

    test("Next waits for amounts that can be sent", async () => {
      hold("USDC", 300);
      const { user } = await renderDashboard();
      await user.click(select("USDC"));
      await user.type(amountFields()[0], "1"); // "11" of a balance of 1
      expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Next" })).toHaveAccessibleDescription(
        "Fix the amounts marked in red.",
      );
      await user.clear(amountFields()[0]);
      expect(screen.getByRole("button", { name: "Next" })).toHaveAccessibleDescription("Enter an amount to send.");
    });
  });
});
