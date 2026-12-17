import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { CurrencyProvider } from "~/context/currency-provider";
import { fetchCoinGeckoExchangeRates } from "~/lib/api/coingecko";
import type { BreakdownSlice } from "~/lib/breakdown";
import { BreakdownPie } from "./breakdown-pie";

vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useEnsName: ({ address }: { address?: string }) => ({
    data: address?.toLowerCase().endsWith("aaaa") ? "sem.eth" : undefined,
  }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/lib/api/coingecko", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api/coingecko")>()),
  fetchCoinGeckoExchangeRates: vi.fn(),
}));

const CHAINS: BreakdownSlice[] = [
  { key: "42161", usd: 300, share: 0.6, color: "#80d2f7" },
  { key: "8453", usd: 198, share: 0.396, color: "#ffcd5b" },
  { key: "others", usd: 2, share: 0.004, color: "#9c8ca6", othersCount: 2 },
];

const row = (name: string) => screen.getByText(name).closest("li") as HTMLElement;
const slices = () => Array.from(document.querySelectorAll("[data-slot='pie-slice']"));
const faded = (elements: Element[]) => elements.map((e) => e.hasAttribute("data-faded"));

/** The share of the circle a slice covers, from the outer arcs of its path as SVG draws them. */
function drawnShare(path: Element): number {
  const d = path.getAttribute("d") ?? "";
  const [, startX, startY] = d.match(/^M([\d.-]+) ([\d.-]+)/) as RegExpMatchArray;
  let from = Math.atan2(Number(startY) - 40, Number(startX) - 40);
  let total = 0;
  for (const [, large, x, y] of d.matchAll(/A39 39 0 (\d) 1 ([\d.-]+) ([\d.-]+)/g)) {
    const to = Math.atan2(Number(y) - 40, Number(x) - 40);
    // An arc between two equal points is not drawn at all.
    const turn = (to - from + 4 * Math.PI) % (2 * Math.PI);
    if (turn > 0) expect(turn > Math.PI).toBe(large === "1");
    total += turn;
    from = to;
  }
  return total / (2 * Math.PI);
}

describe("BreakdownPie", () => {
  beforeEach(() => localStorage.clear());

  test("each pie row has name, value in the selected currency and share", async () => {
    localStorage.setItem("octocash:currency", JSON.stringify("GBP"));
    vi.mocked(fetchCoinGeckoExchangeRates).mockResolvedValue({ USD: 1, GBP: 0.5 });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CurrencyProvider>
          <BreakdownPie by="chain" slices={CHAINS} />
        </CurrencyProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(within(row("Arbitrum One")).getByText("£150.00")).toBeInTheDocument());
    expect(within(row("Arbitrum One")).getByText("60%")).toBeInTheDocument();
    expect(within(row("Base")).getByText("£99.00")).toBeInTheDocument();
    expect(within(row("Base")).getByText("40%")).toBeInTheDocument();
    expect(within(row("2 others")).getByText("£1.00")).toBeInTheDocument();
    expect(within(row("2 others")).getByText("<1%")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /^By chain/ })).toHaveAccessibleName(
      "By chain: Arbitrum One £150.00 60%, Base £99.00 40%, 2 others £1.00 <1%",
    );
  });

  test("wallet rows show the ENS name, or the checksummed short address", () => {
    render(
      <BreakdownPie
        by="wallet"
        slices={[
          { key: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", usd: 3, share: 0.75, color: "#ff70ac" },
          { key: "0x7a3f51c9b2e84d06f19a8bc35de27640fa91c8e2", usd: 1, share: 0.25, color: "#533664" },
        ]}
      />,
    );

    expect(within(row("sem.eth")).getByText("75%")).toBeInTheDocument();
    expect(screen.getByText(/^0x7a3f\.\.c8e2$/i).textContent).toBe("0x7A3f..C8E2");
  });

  test("focusing a row fades the other slices", () => {
    render(<BreakdownPie by="chain" slices={CHAINS} />);
    expect(faded(slices())).toEqual([false, false, false]);

    act(() => row("Base").focus());
    expect(row("Base")).toHaveFocus();
    expect(faded(slices())).toEqual([true, false, true]);
    expect(faded([row("Arbitrum One"), row("Base"), row("2 others")])).toEqual([true, false, true]);

    act(() => row("Base").blur());
    expect(faded(slices())).toEqual([false, false, false]);
  });

  test("hovering a slice fades the others", () => {
    render(<BreakdownPie by="chain" slices={CHAINS} />);

    fireEvent.mouseEnter(slices()[0]);
    expect(faded(slices())).toEqual([false, true, true]);
    fireEvent.mouseLeave(slices()[0]);
    expect(faded(slices())).toEqual([false, false, false]);
  });

  test("a single slice is a full ring, and its row is no tab stop: there is nothing to fade", () => {
    render(<BreakdownPie by="chain" slices={[{ key: "1", usd: 10, share: 1, color: "#b940b9" }]} />);

    expect(slices().map((s) => s.tagName)).toEqual(["circle"]);
    expect(row("Ethereum")).not.toHaveAttribute("tabindex");
  });

  test.each([
    { shares: [0.99999, 0.00001] },
    { shares: [0.9999999, 0.0000001] },
    { shares: [0.999, 0.0005, 0.0003, 0.00019, 0.00001] },
    { shares: [0.5, 0.5] },
    { shares: [0.6, 0.396, 0.004] },
  ])("slices of $shares are drawn at their size", ({ shares }) => {
    const chains = [1, 10, 42161, 8453, 137];
    render(
      <BreakdownPie
        by="chain"
        slices={shares.map((share, i) => ({ key: String(chains[i]), usd: share * 1e6, share, color: "#b940b9" }))}
      />,
    );

    const drawn = slices().map(drawnShare);
    for (const [i, share] of shares.entries()) expect(Math.abs(drawn[i] - share)).toBeLessThan(0.0005);
  });
});
