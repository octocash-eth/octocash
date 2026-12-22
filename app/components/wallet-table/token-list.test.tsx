import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { resetDashboardForm } from "test/dashboard-form-mock";
import { type Address, zeroAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { TokenWorkspace } from "~/components/dashboard/token-workspace";
import { type DeloraCatalog, discoverZerionTokens, fetchDeloraTokensForChain, fetchTokenBalances } from "~/lib/api";
import { ACCOUNTS } from "~/lib/run-scope";
import type { TokenAmount } from "~/lib/types";
import { sortingFor } from "./columns";
import type { WalletRow } from "./features";
import { TokenRowCard } from "./token-row-card";

vi.mock("~/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api")>()),
  fetchDeloraTokensForChain: vi.fn(),
  fetchTokenBalances: vi.fn(),
  discoverZerionTokens: vi.fn(),
  checkRoutableToUsdc: vi.fn().mockResolvedValue(false),
}));

// Like the real provider, `priceFor` keeps its identity when prices change.
const prices = new Map<string, number>();
let pricesPending = false;
const priceFor = (t: { token: string }) => prices.get(t.token);
vi.mock("~/context/token-price-provider", () => ({
  usePriceMap: () => ({ priceFor, isPending: (t: { token: string }) => pricesPending && !prices.has(t.token) }),
  useRegisterPrices: () => {},
}));
vi.mock("~/hooks/use-consolidation-records", () => ({ useConsolidationRecords: () => ({ consolidations: [] }) }));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("~/hooks/use-connected-addresses", () => ({ useConnectedAddresses: () => [] }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/context/run-provider", async () => (await import("test/dashboard-form-mock")).dashboardForm);
vi.mock("~/components/dashboard/consolidate-panel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/dashboard/consolidate-panel")>()),
  ConsolidatePanel: () => null,
}));

const W1 = "0x1111111111111111111111111111111111111111" as Address;
const W2 = "0x2222222222222222222222222222222222222222" as Address;
const MAINNET = 1;
const ARBITRUM = 42161;

const tokenAddress = (n: number) => `0x${n.toString(16).padStart(40, "a")}` as Address;

let held: TokenAmount[] = [];
let nextToken = 1;

/** Puts one token in a wallet. With a price, its USD value is `amount * price`. */
function hold(
  symbol: string,
  {
    chainId = MAINNET,
    wallet = W1,
    amount = 1,
    price,
    token = tokenAddress(nextToken++),
  }: { chainId?: number; wallet?: Address; amount?: number; price?: number; token?: Address } = {},
) {
  held.push({
    symbol,
    name: `${symbol} name`,
    chainId,
    walletAddress: wallet,
    token,
    amount: BigInt(Math.round(amount * 1e6)),
    decimals: 6,
  });
  if (price !== undefined) prices.set(token, price);
  return token;
}

/** `count` tokens T00, T01, … worth 1000, 999, … dollars. */
const holdMany = (count: number) =>
  Array.from({ length: count }, (_, i) => hold(`T${String(i).padStart(2, "0")}`, { price: 1000 - i }));

/** Viewport: `matchMedia` answers for the app's only query, "at least 768 px wide". */
function setViewport(kind: "desktop" | "mobile") {
  window.matchMedia = vi.fn().mockReturnValue({
    matches: kind === "desktop",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

async function renderTable(addresses: Address[] = [W1]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = () => (
    <QueryClientProvider client={client}>
      <TokenWorkspace scope={ACCOUNTS} addresses={addresses} />
    </QueryClientProvider>
  );
  const view = render(ui());
  await waitFor(() => expect(cards().length).toBeGreaterThan(0));
  return { user: userEvent.setup({ pointerEventsCheck: 0 }), update: () => act(async () => view.rerender(ui())) };
}

/** Each card's own checkbox; "Select page" is named by its label instead. */
const checkboxes = () => Array.from(document.querySelectorAll<HTMLElement>('[role="checkbox"][aria-label^="Select "]'));
const cards = () => checkboxes().map((c) => c.closest("[data-slot='token-card']") as HTMLElement);
const symbols = () => cards().map((c) => c.querySelector("[data-slot='token-symbol']")?.textContent);
const card = (text: string) => {
  const found = cards().filter((c) => c.textContent?.includes(text));
  expect(found).toHaveLength(1);
  return found[0];
};
const checked = () => checkboxes().map((c) => c.getAttribute("aria-checked") === "true");
const isSelected = (text: string) => checked()[cards().indexOf(card(text))];
const search = () => screen.getByRole("textbox", { name: "Search tokens" });
const selectPage = () => screen.getByRole("checkbox", { name: "Select page" });
/** As the selection is announced. */
const selectedCount = () => {
  const announced = Array.from(document.querySelectorAll("[aria-live='polite']"), (region) => region.textContent ?? "");
  const text = announced.find((line) => line.endsWith("selected") || line.endsWith("(maximum)")) ?? "";
  return text.startsWith("No") ? 0 : Number.parseInt(text, 10);
};

async function orderBy(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(screen.getByRole("button", { name: /^Order by/ }));
  await user.click(await screen.findByRole("menuitemradio", { name: label }));
}

describe("token list", () => {
  beforeEach(() => {
    resetDashboardForm();
    held = [];
    nextToken = 1;
    prices.clear();
    pricesPending = false;
    setViewport("desktop");
    vi.mocked(discoverZerionTokens).mockResolvedValue([]);
    vi.mocked(fetchDeloraTokensForChain).mockImplementation(async (chainId) => {
      const catalog = new Map<string, DeloraCatalog extends ReadonlyMap<string, infer T> ? T : never>();
      for (const t of held) {
        if (t.chainId !== chainId) continue;
        catalog.set(t.token.toLowerCase(), {
          address: t.token,
          symbol: t.symbol,
          name: t.name ?? "",
          decimals: t.decimals,
          priceUSD: 1,
        });
      }
      return catalog;
    });
    vi.mocked(fetchTokenBalances).mockImplementation(async (chainId, wallets, refs) =>
      held.filter(
        (t) =>
          t.chainId === chainId &&
          wallets.includes(t.walletAddress) &&
          refs.some((r) => r.token.toLowerCase() === t.token.toLowerCase()),
      ),
    );
  });

  describe("card", () => {
    test("a click on the card selects it, a click on the menu doesn't", async () => {
      hold("USDC", { price: 1 });
      const { user } = await renderTable();

      await user.click(screen.getByRole("button", { name: /^Actions for USDC/ }));
      expect(isSelected("USDC")).toBe(false);
      // The open menu lives in a portal, but its React events still bubble through the card.
      await user.click(await screen.findByRole("menuitem", { name: "Copy wallet address" }));
      expect(isSelected("USDC")).toBe(false);
      expect(await navigator.clipboard.readText()).toBe(W1);

      await user.click(screen.getByText("USDC"));
      expect(isSelected("USDC")).toBe(true);
      // The symbol, not the one in the amount field that the selected card shows now.
      await user.click(screen.getAllByText("USDC")[0]);
      expect(isSelected("USDC")).toBe(false);
    });

    test("the checkbox toggles the card once", async () => {
      hold("USDC", { price: 1 });
      const { user } = await renderTable();

      await user.click(screen.getByRole("checkbox", { name: /^Select USDC on Ethereum/ }));
      expect(isSelected("USDC")).toBe(true);
    });

    test("Tab reaches the checkbox, Space toggles it once, and no control is inside another", async () => {
      hold("USDC", { price: 1 });
      const { user } = await renderTable();
      const checkbox = screen.getByRole("checkbox", { name: "Select USDC on Ethereum, 0x1111..1111" });

      act(() => selectPage().focus());
      await user.tab();
      expect(checkbox).toHaveFocus();
      await user.keyboard(" ");
      expect(isSelected("USDC")).toBe(true);
      await user.keyboard(" ");
      expect(isSelected("USDC")).toBe(false);

      // The checkbox and the menu are the card's only tab stops.
      await user.tab();
      expect(screen.getByRole("button", { name: /^Actions for USDC/ })).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(await screen.findByRole("menu")).toBeInTheDocument();
      expect(isSelected("USDC")).toBe(false);

      const nested = document.querySelectorAll(
        ":is(button, [role='button']) :is(button, a, input, [role='button'], [role='checkbox'], [tabindex])",
      );
      expect(nested).toHaveLength(0);
    });

    test("shows value above amount, and 'No price' without a price", async () => {
      hold("USDC", { price: 2, amount: 1250.42 });
      hold("RARE", { amount: 3 });
      await renderTable();

      const value = within(card("USDC")).getByText("$2,500.84");
      const amount = within(card("USDC")).getByText("1,250.42");
      expect(value.compareDocumentPosition(amount) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(within(card("RARE")).getByText("No price")).toBeInTheDocument();
    });

    test("a price that is still loading shows a placeholder, not 'No price'", async () => {
      pricesPending = true;
      hold("RARE");
      const { update } = await renderTable();
      expect(card("RARE").querySelector("[data-slot='skeleton']")).not.toBeNull();
      expect(within(card("RARE")).getByText("Loading price")).toBeInTheDocument();
      expect(screen.queryByText("No price")).not.toBeInTheDocument();

      pricesPending = false;
      await update();
      expect(within(card("RARE")).getByText("No price")).toBeInTheDocument();
    });

    test("the menu has no 'View details'; native coins have no 'Copy token address'", async () => {
      const usdc = hold("USDC", { price: 1 });
      hold("ETH", { price: 2000, token: zeroAddress });
      const { user } = await renderTable();
      const items = () => screen.getAllByRole("menuitem").map((i) => i.textContent);

      await user.click(screen.getByRole("button", { name: /^Actions for ETH/ }));
      expect(items()).toEqual(["Copy wallet address", "View token on explorer"]);
      await user.keyboard("{Escape}");

      await user.click(screen.getByRole("button", { name: /^Actions for USDC/ }));
      expect(items()).toEqual(["Copy token address", "Copy wallet address", "View token on explorer"]);
      await user.click(screen.getByRole("menuitem", { name: "Copy token address" }));
      expect(await navigator.clipboard.readText()).toBe(usdc);
    });

    test("a click in the content under the main line doesn't select the card", async () => {
      hold("USDC", { price: 1 });
      const toggleSelected = vi.fn();
      const row = { original: held[0], getIsSelected: () => false, toggleSelected } as unknown as WalletRow;
      render(
        <TokenRowCard row={row} usd={1} pricePending={false} canSelectMore>
          <input aria-label="Amount" />
        </TokenRowCard>,
      );

      await userEvent.type(screen.getByRole("textbox", { name: "Amount" }), "1 2");
      expect(screen.getByRole("textbox", { name: "Amount" })).toHaveValue("1 2");
      expect(toggleSelected).not.toHaveBeenCalled();
      await userEvent.click(screen.getByText("USDC"));
      expect(toggleSelected).toHaveBeenCalledTimes(1);
    });

    test("with one wallet the wallet address and the Wallets filter are still there", async () => {
      hold("USDC", { price: 1 });
      await renderTable([W1]);

      expect(within(card("USDC")).getByText("0x1111..1111")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Wallets" })).toBeInTheDocument();
    });
  });

  describe("search and filters", () => {
    const holdThree = () => {
      hold("USDC", { chainId: ARBITRUM, price: 1 });
      hold("USDC", { chainId: MAINNET, price: 1 });
      hold("ARB", { chainId: ARBITRUM, price: 1 });
    };

    test("search 'arbitrum usdc' leaves one card and the line '1 of 3 tokens'", async () => {
      holdThree();
      const { user } = await renderTable();
      expect(screen.getByText("3 tokens, highest value first")).toBeInTheDocument();

      await user.type(search(), "arbitrum usdc");
      expect(search()).toHaveValue("arbitrum usdc");
      expect(cards()).toHaveLength(1);
      expect(card("USDC")).toHaveTextContent("Arbitrum One");
      expect(screen.getByText("1 of 3 tokens")).toBeInTheDocument();
    });

    test("no match shows 'No tokens match' and Clear filters brings all back", async () => {
      holdThree();
      const { user } = await renderTable();

      await user.type(search(), "doge");
      expect(cards()).toHaveLength(0);
      expect(screen.getByText("No tokens match")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Clear filters" }));
      expect(cards()).toHaveLength(3);
      expect(search()).toHaveValue("");
    });

    test("a filter takes several choices and shows how many", async () => {
      holdThree();
      hold("WETH", { price: 1 });
      const { user } = await renderTable();

      await user.click(screen.getByRole("button", { name: "Tokens" }));
      await user.click(await screen.findByRole("menuitemcheckbox", { name: /ARB/ }));
      await user.click(screen.getByRole("menuitemcheckbox", { name: /WETH/ }));
      await user.keyboard("{Escape}");

      expect(symbols().sort()).toEqual(["ARB", "WETH"]);
      expect(screen.getByRole("button", { name: "Tokens 2" })).toBeInTheDocument();
      expect(screen.getByText("2 of 4 tokens")).toBeInTheDocument();
    });
  });

  describe("order by", () => {
    test("value is always the second key, highest first", () => {
      expect(sortingFor("value-desc")).toEqual([{ id: "value", desc: true }]);
      expect(sortingFor("value-asc")).toEqual([{ id: "value", desc: false }]);
      expect(sortingFor("chain")).toEqual([
        { id: "chainId", desc: false },
        { id: "value", desc: true },
      ]);
    });

    test("order by Token keeps two USDC cards highest value first", async () => {
      hold("WETH", { price: 5000 });
      hold("USDC", { price: 100 });
      hold("USDC", { chainId: ARBITRUM, price: 900 });
      hold("DAI", { price: 1 });
      const { user } = await renderTable();

      await orderBy(user, "Token, A to Z");
      expect(symbols()).toEqual(["DAI", "USDC", "USDC", "WETH"]);
      expect(cards()[1]).toHaveTextContent("$900.00");
      expect(cards()[2]).toHaveTextContent("$100.00");
    });

    test("order by Chain goes by chain name, not by chain id", async () => {
      hold("A", { chainId: 1, price: 4 }); // Ethereum
      hold("B", { chainId: 10, price: 3 }); // OP Mainnet
      hold("C", { chainId: 8453, price: 2 }); // Base
      hold("D", { chainId: ARBITRUM, price: 1 });
      const { user } = await renderTable();

      await orderBy(user, "Chain, A to Z");
      expect(symbols()).toEqual(["D", "C", "A", "B"]);
    });

    test("order by Wallet keeps each wallet together, highest value first", async () => {
      hold("A", { wallet: W2, price: 40 });
      hold("B", { wallet: W1, price: 10 });
      hold("C", { wallet: W2, price: 50 });
      hold("D", { wallet: W1, price: 20 });
      const { user } = await renderTable([W2, W1]);

      await orderBy(user, "Wallet");
      expect(symbols()).toEqual(["D", "B", "C", "A"]);
    });

    test("tokens without a price are last in both value orders", async () => {
      hold("RARE");
      hold("LOW", { price: 1 });
      hold("HIGH", { price: 10 });
      const { user } = await renderTable();

      expect(symbols()).toEqual(["HIGH", "LOW", "RARE"]);
      await orderBy(user, "Lowest value");
      expect(symbols()).toEqual(["LOW", "HIGH", "RARE"]);
    });
  });

  describe("pages", () => {
    test("a price update keeps the user on page 2", async () => {
      const tokens = holdMany(25);
      const { user, update } = await renderTable();
      await user.click(screen.getByRole("button", { name: "Go to next page" }));
      expect(symbols()[0]).toBe("T10");

      prices.set(tokens[24], 5000); // the cheapest token becomes the most valuable
      await update();
      expect(screen.getByText("Page 2 of 3")).toBeInTheDocument();
      expect(screen.getByText("Tokens per page")).toBeInTheDocument();
      expect(symbols()[0]).toBe("T09");
    });

    test("a search on page 2 starts at page 1", async () => {
      holdMany(25);
      const { user } = await renderTable();
      await user.click(screen.getByRole("button", { name: "Go to next page" }));
      await user.type(search(), "t");
      expect(screen.getByText("Page 1 of 3")).toBeInTheDocument();
    });

    test("Select page selects the 10 visible cards and stops at 50 in total", async () => {
      holdMany(70);
      const { user } = await renderTable();
      const next = () => user.click(screen.getByRole("button", { name: "Go to next page" }));

      await user.click(selectPage());
      expect(selectedCount()).toBe(10);
      expect(checked().every(Boolean)).toBe(true);

      // Keep 3 on page 1, so page 6 has room for only 7.
      await user.click(selectPage());
      expect(selectedCount()).toBe(0);
      for (const symbol of ["T00", "T01", "T02"]) await user.click(screen.getByText(symbol));
      for (let page = 2; page <= 5; page++) {
        await next();
        await user.click(selectPage());
      }
      expect(selectedCount()).toBe(43);

      await next();
      await user.click(selectPage());
      expect(selectedCount()).toBe(50);
      expect(checked()).toEqual([...Array(7).fill(true), ...Array(3).fill(false)]);
      expect(
        within(screen.getByRole("complementary", { name: "Summary" })).getByText("50 tokens selected (maximum)"),
      ).toBeInTheDocument();

      // Nothing more fits: neither a whole page nor a single card.
      await next();
      expect(selectPage()).toBeDisabled();
      await user.click(screen.getByText("T60"));
      expect(selectedCount()).toBe(50);

      // Clearing page 6 leaves the other pages alone.
      await user.click(screen.getByRole("button", { name: "Go to previous page" }));
      await user.click(selectPage());
      expect(selectedCount()).toBe(43);
      await user.click(screen.getByRole("button", { name: "Go to first page" }));
      expect(isSelected("T02")).toBe(true);
    });

    test("4 of 10 selected: Select page is mixed and shows a dash, all selected shows a check", async () => {
      holdMany(10);
      const { user } = await renderTable();
      for (const symbol of ["T00", "T01", "T02", "T03"]) await user.click(screen.getByText(symbol));

      expect(selectPage()).toHaveAttribute("aria-checked", "mixed");
      expect(selectPage().querySelector(".lucide-minus")).not.toBeNull();
      expect(selectPage().querySelector(".lucide-check")).toBeNull();
      expect(checkboxes()[0].querySelector(".lucide-check")).not.toBeNull();

      await user.click(selectPage());
      expect(selectPage()).toHaveAttribute("aria-checked", "true");
      expect(selectPage().querySelector(".lucide-check")).not.toBeNull();
      expect(selectPage().querySelector(".lucide-minus")).toBeNull();
    });
  });

  describe("mobile", () => {
    let reveal: () => void;

    beforeEach(() => {
      setViewport("mobile");
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
            reveal = () => act(() => callback([{ isIntersecting: true }]));
          }
          observe() {}
          disconnect() {}
        },
      );
      return () => vi.unstubAllGlobals();
    });

    test("shows 10 cards, then 10 more, and a price update doesn't collapse the list", async () => {
      const tokens = holdMany(25);
      const { update } = await renderTable();
      expect(cards()).toHaveLength(10);
      expect(screen.queryByText(/^Page 1/)).not.toBeInTheDocument();

      reveal();
      expect(cards()).toHaveLength(20);

      prices.set(tokens[24], 5000);
      await update();
      expect(cards()).toHaveLength(20);
      expect(symbols()[0]).toBe("T24");
    });

    test("the Filters panel has every filter and Order by, and says how many tokens are left", async () => {
      hold("USDC", { chainId: ARBITRUM, price: 5 });
      hold("USDC", { price: 1 });
      hold("ARB", { chainId: ARBITRUM, price: 1 });
      const { user } = await renderTable();

      await user.click(screen.getByRole("button", { name: "Filters" }));
      const panel = within(await screen.findByRole("dialog", { name: "Filters" }));
      for (const name of ["Wallets", "Tokens", "Chains", "Order by"]) {
        expect(panel.getByRole("group", { name })).toBeInTheDocument();
      }

      await user.click(panel.getByRole("button", { name: /USDC/ }));
      await user.click(panel.getByRole("button", { name: "Lowest value" }));
      await user.click(panel.getByRole("button", { name: "Show 2 tokens" }));

      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Filters 1" })).toBeInTheDocument();
      expect(cards().map((c) => c.textContent?.includes("$1.00"))).toEqual([true, false]);
    });
  });
});
