import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { resetDashboardForm, updateForm } from "test/dashboard-form-mock";
import { type Address, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TokenWorkspace } from "~/components/dashboard/token-workspace";
import { type DeloraCatalog, discoverZerionTokens, fetchDeloraTokensForChain, fetchTokenBalances } from "~/lib/api";
import { ACCOUNTS } from "~/lib/run-scope";
import { getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { sortingFor } from "./columns";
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

// Says which cards render: each has one menu.
const cardRenders = vi.hoisted((): string[] => []);
vi.mock("./token-actions-menu", async (importOriginal) => {
  const { TokenActionsMenu } = await importOriginal<typeof import("./token-actions-menu")>();
  return {
    TokenActionsMenu: (props: React.ComponentProps<typeof TokenActionsMenu>) => {
      cardRenders.push(props.token.symbol);
      return <TokenActionsMenu {...props} />;
    },
  };
});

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
  let reveal: () => void;

  afterEach(() => vi.unstubAllGlobals());

  beforeEach(() => {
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
    test("a click on a selected card keeps it selected; only the checkbox deselects", async () => {
      hold("AAA");
      const { user } = await renderTable();
      const checkbox = () => card("AAA").querySelector("[role=checkbox]") as HTMLElement;
      await user.click(card("AAA"));
      expect(checkbox()).toBeChecked();
      await user.click(card("AAA"));
      expect(checkbox()).toBeChecked();
      await user.click(checkbox());
      expect(checkbox()).not.toBeChecked();
    });

    test("a click on the wallet opens it on the explorer of its network, and doesn't select the card", async () => {
      hold("USDC", { price: 1 });
      const { user } = await renderTable();
      const link = within(card("USDC")).getByRole("link");
      expect(link).toHaveAttribute("href", `https://etherscan.io/address/${W1}`);
      expect(link).toHaveAttribute("target", "_blank");
      link.addEventListener("click", (event) => event.preventDefault());
      await user.click(link);
      expect(isSelected("USDC")).toBe(false);
    });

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
      expect(isSelected("USDC")).toBe(true);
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

      act(() => screen.getByRole("button", { name: /^Order by/ }).focus());
      await user.tab();
      expect(checkbox).toHaveFocus();
      await user.keyboard(" ");
      expect(isSelected("USDC")).toBe(true);
      await user.keyboard(" ");
      expect(isSelected("USDC")).toBe(false);

      // The checkbox, the link to the wallet and the menu are the card's only tab stops.
      await user.tab();
      expect(screen.getByRole("link", { name: /^0x1111\.\.1111 on the block explorer/ })).toHaveFocus();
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

    test("the menu opens with the keyboard on its first item, and focus returns to its button", async () => {
      hold("USDC", { price: 1 });
      const { user } = await renderTable();
      const button = () => screen.getByRole("button", { name: /^Actions for USDC/ });
      for (const key of ["{Enter}", "{ArrowDown}", " "]) {
        act(() => button().focus());
        await user.keyboard(key);
        expect(await screen.findByRole("menuitem", { name: "Copy token address" })).toHaveFocus();
        await user.keyboard("{Escape}");
        await waitFor(() => expect(button()).toHaveFocus());
        cleanup();
        await renderTable();
      }
    });

    test("a tick renders its own card, not the others", async () => {
      holdMany(10);
      const { user } = await renderTable();
      cardRenders.length = 0;
      await user.click(checkboxes()[4]);
      expect(isSelected("T04")).toBe(true);
      expect(new Set(cardRenders)).toEqual(new Set(["T04"]));
    });

    test("a click in the content under the main line doesn't select the card", async () => {
      hold("USDC", { price: 1 });
      const onToggle = vi.fn();
      render(
        <TokenRowCard token={held[0]} isSelected={false} onToggle={onToggle} usd={1} pricePending={false} canSelectMore>
          <input aria-label="Amount" />
        </TokenRowCard>,
      );

      await userEvent.type(screen.getByRole("textbox", { name: "Amount" }), "1 2");
      expect(screen.getByRole("textbox", { name: "Amount" })).toHaveValue("1 2");
      expect(onToggle).not.toHaveBeenCalled();
      await userEvent.click(screen.getByText("USDC"));
      expect(onToggle).toHaveBeenCalledTimes(1);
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

    test("the number of tokens is below the total, and above the list only while something is filtered", async () => {
      holdThree();
      const { user } = await renderTable();
      expect(screen.getByText("3 tokens")).toBeVisible();
      const summary = screen.getByText("3 tokens, highest value first"); // only announced
      expect(summary.parentElement).toHaveClass("sr-only");
      expect(summary.compareDocumentPosition(cards()[0])).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

      await user.type(search(), "doge");
      expect(summary).toHaveTextContent("0 of 3 tokens");
      expect(summary.parentElement).not.toHaveClass("sr-only");
      expect(screen.getByText("3 tokens")).toBeVisible();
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
    test.each(["desktop", "mobile"] as const)(
      "%s: shows 10 cards, then 10 more, and a price update doesn't collapse the list",
      async (viewport) => {
        setViewport(viewport);
        const tokens = holdMany(25);
        const { update } = await renderTable();
        expect(cards()).toHaveLength(10);

        reveal();
        expect(cards()).toHaveLength(20);

        prices.set(tokens[24], 5000);
        await update();
        expect(cards()).toHaveLength(20);
        expect(symbols()[0]).toBe("T24");
      },
    );

    test("a search or another order starts at the top again", async () => {
      holdMany(25);
      const { user } = await renderTable();
      reveal();
      await user.type(search(), "t");
      expect(cards()).toHaveLength(10);
      reveal();
      await orderBy(user, "Lowest value");
      expect(cards()).toHaveLength(10);
    });

    test("ticked cards are above the others, in the order in which they were ticked, and back in place when unticked", async () => {
      holdMany(25);
      const { user } = await renderTable();
      await user.click(checkboxes()[4]);
      expect(symbols().slice(0, 6)).toEqual(["T04", "T00", "T01", "T02", "T03", "T05"]);
      expect(cards()).toHaveLength(11);

      reveal();
      await user.click(checkboxes()[12]);
      await user.click(checkboxes()[2]);
      expect(symbols().slice(0, 4)).toEqual(["T04", "T12", "T00", "T01"]);
      expect(cards()).toHaveLength(23);
      await orderBy(user, "Lowest value");
      expect(symbols().slice(0, 4)).toEqual(["T04", "T12", "T00", "T24"]);

      // One that is ticked again comes last.
      await user.click(checkboxes()[0]);
      await user.click(card("T00").querySelector("[role=checkbox]") as HTMLElement);
      expect(symbols().slice(0, 2)).toEqual(["T12", "T24"]);
      await user.click(checkboxes()[0]);
      await orderBy(user, "Highest value");
      expect(symbols().slice(0, 6)).toEqual(["T00", "T01", "T02", "T03", "T04", "T05"]);
    });

    test("ticked cards stay when they don't match the search, also when nothing matches", async () => {
      holdMany(15);
      const { user } = await renderTable();
      await user.click(checkboxes()[2]);
      await user.click(checkboxes()[3]);
      await user.type(search(), "T01");
      expect(symbols()).toEqual(["T02", "T03", "T01"]);
      expect(screen.getByText("1 of 15 tokens")).toBeInTheDocument();

      await user.type(search(), "x");
      expect(symbols()).toEqual(["T02", "T03"]);
      expect(screen.getByText("No tokens match")).toBeInTheDocument();
      // And they can still be unticked.
      await user.click(checkboxes()[0]);
      expect(symbols()).toEqual(["T03"]);
      expect(selectedCount()).toBe(1);
    });

    test("focus stays with the list when the unticked card goes to a place that isn't shown yet", async () => {
      holdMany(25);
      const { user } = await renderTable();
      reveal();
      act(() => checkboxes()[15].focus());
      await user.keyboard(" ");
      expect(checkboxes()[0]).toHaveFocus();
      expect(symbols()[0]).toBe("T15");
      await orderBy(user, "Token, A to Z"); // shows 10 again
      act(() => checkboxes()[0].focus());
      await user.keyboard(" ");
      expect(symbols()).not.toContain("T15");
      expect(screen.getByRole("region", { name: "Tokens" })).toHaveFocus();
    });

    test("a selection stops at 50 in total", async () => {
      holdMany(70);
      updateForm(ACCOUNTS, (form) => ({ ...form, selection: held.slice(0, 49).map(getTokenId) }));
      const { user } = await renderTable();
      expect(selectedCount()).toBe(49);
      await user.click(checkboxes()[49]);
      expect(selectedCount()).toBe(50);
      expect(
        within(screen.getByRole("complementary", { name: "Summary" })).getByText("50 tokens selected (maximum)"),
      ).toBeInTheDocument();

      // Nothing more fits.
      await user.click(screen.getByText("T50"));
      expect(selectedCount()).toBe(50);

      expect(checked().filter(Boolean)).toHaveLength(50);
      await user.click(checkboxes()[2]);
      expect(selectedCount()).toBe(49);
    });
  });

  describe("mobile", () => {
    beforeEach(() => setViewport("mobile"));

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
