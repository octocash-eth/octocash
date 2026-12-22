import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { PLAIN_INFO } from "test/safe-creations";
import { ANA, BASE, BEN, SAFE as RECORD_SAFE, YOU } from "test/safe-records";
import { type Address, getAddress } from "viem";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { RunProvider, useDashboardForm } from "~/context/run-provider";
import { forgetTabRuns } from "~/context/tab-runs";
import { TokenPriceProvider } from "~/context/token-price-provider";
import { type DeloraCatalog, discoverZerionTokens, fetchDeloraTokensForChain, fetchTokenBalances } from "~/lib/api";
import { deloraPriceKey, fetchDeloraPrices } from "~/lib/api/delora";
import { getSafeCreation, getSafeInfo, getSafesByOwner } from "~/lib/api/safe-transaction-service";
import Dashboard from "../_wallet.dashboard/route";
import SafePage, { NOT_ADDED } from "./route";

// The pages, the query cache, the balances and the prices are real. Only what answers from outside isn't.
const wallets = vi.hoisted(() => ({ connected: [] as string[] }));
vi.mock("~/hooks/use-connected-addresses", () => ({ useConnectedAddresses: () => wallets.connected }));
vi.mock("~/hooks/use-smart-accounts", async (importOriginal) => {
  const smart = { smartAccounts: [] };
  return { ...(await importOriginal<object>()), useSmartAccounts: () => smart };
});
vi.mock("~/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api")>()),
  fetchDeloraTokensForChain: vi.fn(),
  fetchTokenBalances: vi.fn(),
  discoverZerionTokens: vi.fn(),
  checkRoutableToUsdc: vi.fn(async () => true),
}));
vi.mock("~/lib/api/delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api/delora")>()),
  fetchDeloraPrices: vi.fn(),
}));
vi.mock("~/lib/api/safe-transaction-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api/safe-transaction-service")>()),
  getSafesByOwner: vi.fn(),
  getSafeInfo: vi.fn(),
  getSafeCreation: vi.fn(),
}));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useConfig: () => ({}),
  useAccount: () => ({ addresses: [] }),
  // Only the address field asks it, for ENS names.
  usePublicClient: () => ({ getEnsName: async () => null, getEnsAddress: async () => null }),
  useWalletClient: () => ({ data: undefined }),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("~/hooks/use-consolidation-records", async (importOriginal) => importOriginal());
vi.mock("~/components/site", () => ({ SiteHeader: () => <header /> }));
vi.mock("~/components/site/gated-connect-button", () => ({ GatedConnectButton: () => null }));

const KEY = "octocash:enabled-safes";
const SAFE = getAddress(RECORD_SAFE.toLowerCase());
const OP = 10;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const RARE = "0x00000000000000000000000000000000000000Ee" as Address; // only Zerion knows it
const catalog: DeloraCatalog = new Map([
  [USDC.toLowerCase(), { address: USDC, symbol: "USDC", name: "USD Coin", decimals: 6, priceUSD: 1 }],
]);

let down: (chainId: number, safe: string) => boolean;
let client: QueryClient;

beforeEach(() => {
  localStorage.clear();
  forgetTabRuns();
  window.matchMedia = vi
    .fn()
    .mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  down = () => false;
  vi.mocked(getSafesByOwner)
    .mockReset()
    .mockImplementation(async (chainId) => (chainId === BASE ? [SAFE] : []));
  vi.mocked(getSafeInfo)
    .mockReset()
    .mockImplementation(async (chainId, safe) => {
      if (down(chainId, safe)) throw new Error("ExternalAPIError: 503");
      // On OP Mainnet it exists, but with other owners.
      if (chainId === OP) return { ...PLAIN_INFO, address: safe, owners: [ANA, BEN], threshold: 1 };
      if (chainId !== BASE) return null;
      return { ...PLAIN_INFO, address: safe, owners: [YOU, ANA, BEN], threshold: 2 };
    });
  vi.mocked(getSafeCreation).mockReset();
  vi.mocked(fetchDeloraTokensForChain)
    .mockReset()
    .mockImplementation(async (chainId) => (chainId === BASE || chainId === OP ? catalog : new Map()));
  vi.mocked(fetchTokenBalances)
    .mockReset()
    .mockImplementation(async (chainId, wallets, refs) =>
      chainId !== BASE && chainId !== OP
        ? []
        : wallets
            // On OP Mainnet only the Safe has some.
            .filter((walletAddress) => chainId === BASE || walletAddress === SAFE)
            .flatMap((walletAddress) =>
              refs
                .filter(({ token }) => token === USDC || token === RARE)
                .map(({ token }) => ({
                  token,
                  chainId,
                  walletAddress,
                  amount: token === USDC ? 100_000_000n : 7_000_000n,
                  symbol: token === USDC ? "USDC" : "RARE",
                  decimals: 6,
                })),
            ),
    );
  vi.mocked(fetchDeloraPrices)
    .mockReset()
    .mockImplementation(
      async (tokens) => new Map(tokens.map((t) => [deloraPriceKey(t.chainId, t.token as Address), 1] as const)),
    );
  vi.mocked(discoverZerionTokens).mockReset().mockResolvedValue([]);
  wallets.connected = [YOU];
});
afterEach(() => onlineManager.setOnline(true));

const flags = vi.hoisted(() => ({ safes: true }));
vi.mock("~/data/features", () => ({
  get SAFES_ENABLED() {
    return flags.safes;
  },
}));
beforeEach(() => {
  flags.safes = true;
});

const save = (...safes: string[]) => localStorage.setItem(KEY, JSON.stringify(safes.map((safe) => safe.toLowerCase())));

function show(path: string, extra?: React.ReactNode) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TokenPriceProvider>
        <MemoryRouter initialEntries={[path]}>
          <RunProvider>
            <Routes>
              <Route path="/safe" element={<SafePage />} />
              <Route path="/dashboard" element={<Dashboard />} />
              <Route path="/safes" element={<p>Safes page</p>} />
            </Routes>
            {extra}
          </RunProvider>
        </MemoryRouter>
      </TokenPriceProvider>
    </QueryClientProvider>,
  );
  return userEvent.setup({ pointerEventsCheck: 0 });
}
const button = (name: string) => screen.getByRole("button", { name });
const short = (safe: string) => `${safe.slice(0, 6)}..${safe.slice(-4)}`;
const boxes = () =>
  screen.queryAllByRole("checkbox", { name: /^Select (?!page)/ }).map((box) => box.getAttribute("aria-label"));
const summary = () => within(screen.getByRole("complementary", { name: "Summary" }));

test("Safe page: turquoise bar, only this Safe's tokens, no Wallets filter, no By wallet pie", async () => {
  save(SAFE);
  show(`/safe?address=${SAFE}`);
  expect(await screen.findByRole("heading", { level: 1, name: `Safe ${short(SAFE)}` })).toBeInTheDocument();
  const bar = screen.getByRole("region", { name: "Safe" });
  expect(bar).toHaveClass("bg-safe");
  expect(await within(bar).findByText("2 of 3 owners sign")).toBeInTheDocument();
  expect(within(bar).getByRole("link", { name: "Tokens" })).toHaveAttribute("aria-current", "true");
  expect(within(bar).getByRole("link", { name: "History" })).toHaveAttribute(
    "href",
    `/safe?address=${SAFE}&tab=history`,
  );
  await waitFor(() => expect(boxes()).toHaveLength(1));
  expect(boxes()[0]).toMatch(/^Select USDC on Base/);
  expect(screen.getByText("Balance in this Safe").closest("[data-slot=total-header]")).toHaveTextContent("$100.00");
  expect(screen.queryByRole("button", { name: /^Wallets/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "By wallet" })).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "By chain" })).toBeInTheDocument();
  // Nothing of the connected wallet.
  expect(fetchTokenBalances).not.toHaveBeenCalledWith(
    expect.anything(),
    expect.arrayContaining([YOU]),
    expect.anything(),
  );
});

test("tokens on a network where the Safe isn't controlled don't show", async () => {
  save(SAFE);
  show(`/safe?address=${SAFE}`);
  await waitFor(() => expect(boxes()).toHaveLength(1));
  // It holds USDC on OP Mainnet too, but there other people own it.
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(boxes().some((name) => name?.includes("OP Mainnet"))).toBe(false);
  expect(within(screen.getByRole("region", { name: "Safe" })).queryByText(/OP/)).not.toBeInTheDocument();
});

test("default destination is this Safe; networks limited to where it exists", async () => {
  save(SAFE);
  const user = show(`/safe?address=${SAFE}`);
  await waitFor(() => expect(boxes()).toHaveLength(1));
  await user.click(screen.getByRole("checkbox", { name: /^Select USDC on Base/ }));
  expect(summary().getByText("This Safe")).toBeInTheDocument();
  expect(summary().getByRole("combobox", { name: "Chain" })).toHaveTextContent("Base");
  expect(summary().getByText("2 of 3 owners must sign")).toBeInTheDocument();
});

test.each([
  ["an address that isn't added", () => `/safe?address=${SAFE}`, () => save()],
  ["a broken address", () => "/safe?address=0x4dE1A7b20C95", () => save(SAFE)],
  ["no address", () => "/safe", () => save(SAFE)],
])("%s: 'This Safe isn't in Octocash yet'", async (_, path, saved) => {
  saved();
  show(path());
  expect(await screen.findByRole("heading", { name: NOT_ADDED })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Go to Safes" })).toHaveAttribute("href", "/safes");
  expect(screen.queryByRole("region", { name: "Safe" })).not.toBeInTheDocument();
  expect(fetchTokenBalances).not.toHaveBeenCalled();
});

test("the dashboard has no Safe tokens and no tabs; Safes can still be chosen as receiver", async () => {
  save(SAFE);
  const user = show("/dashboard");
  await waitFor(() => expect(boxes()).toHaveLength(1));
  // Only the wallet's, and the Safe is loaded by then.
  await waitFor(() => expect(getSafeInfo).toHaveBeenCalled());
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(boxes()).toHaveLength(1);
  expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  expect(screen.getByText("Total balance").closest("[data-slot=total-header]")).toHaveTextContent("$100.00");
  await user.click(screen.getByRole("checkbox", { name: /^Select USDC on Base/ }));
  await user.click(summary().getByRole("button", { name: /^Send to/ }));
  expect(await screen.findByText(/\(Safe\)/)).toBeInTheDocument();
});

test("without a wallet: History still opens, Tokens asks for one", async () => {
  save(SAFE);
  wallets.connected = [];
  show(`/safe?address=${SAFE}&tab=history`);
  expect(await screen.findByRole("heading", { name: "History" })).toBeInTheDocument();
  expect(screen.getByText("Nothing here yet")).toBeInTheDocument();
  await userEvent.click(within(screen.getByRole("region", { name: "Safe" })).getByRole("link", { name: "Tokens" }));
  expect(await screen.findByText("Where are your tokens hiding?")).toBeInTheDocument();
});

test("a Safe that no connected wallet can sign for says so", async () => {
  save(SAFE);
  vi.mocked(getSafeInfo).mockImplementation(async (chainId, safe) =>
    chainId === BASE ? { ...PLAIN_INFO, address: safe, owners: [ANA, BEN], threshold: 1 } : null,
  );
  show(`/safe?address=${SAFE}`);
  expect(await screen.findByText("None of your connected wallets can sign for this Safe.")).toBeInTheDocument();
  expect(boxes()).toHaveLength(0);
});

test("a Safe whose networks don't answer: Try again", async () => {
  save(SAFE);
  down = () => true;
  show(`/safe?address=${SAFE}`);
  expect(await screen.findByText("We couldn't check this Safe right now.")).toBeInTheDocument();
  down = () => false;
  await userEvent.click(button("Try again."));
  await waitFor(() => expect(boxes()).toHaveLength(1));
});

test("an outage keeps the Safe's tokens and their selection, but nothing can be planned with them", async () => {
  save(SAFE);
  let form: ReturnType<typeof useDashboardForm>[0] | undefined;
  function Form() {
    form = useDashboardForm({ kind: "safe", safe: SAFE })[0];
    return null;
  }
  const user = show(`/safe?address=${SAFE}`, <Form />);
  await user.click(await screen.findByRole("checkbox", { name: /^Select USDC on/ }));
  expect(form?.selection).toHaveLength(1);

  down = () => true;
  await act(() => client.refetchQueries({ queryKey: ["safe-account"] }));
  expect(
    await screen.findByText(/^We couldn't check your Safe on Base\. Try again, or leave out its tokens there\.$/),
  ).toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: /^Select USDC on/ })).toBeChecked();
  expect(form?.selection).toHaveLength(1);
  expect(button("Review")).toBeDisabled();

  down = () => false;
  await user.click(button("Try again."));
  await waitFor(() => expect(screen.queryByText(/We couldn't check/)).not.toBeInTheDocument());
  expect(screen.getByRole("checkbox", { name: /^Select USDC on/ })).toBeChecked();
});

test("another Safe in the same tab starts with its own search and filters", async () => {
  const OTHER = getAddress("0x93b7e05c1a64d82f0e7b5a3c9d1f48206bea75c1");
  save(SAFE, OTHER);
  const user = show(`/safe?address=${SAFE}`, <Link to={`/safe?address=${OTHER}`}>Other Safe</Link>);
  await waitFor(() => expect(boxes()).toHaveLength(1));
  await user.type(screen.getByRole("textbox", { name: "Search tokens" }), "usdc");
  await user.click(screen.getByRole("link", { name: "Other Safe" }));
  expect(await screen.findByRole("heading", { level: 1, name: `Safe ${short(OTHER)}` })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Search tokens" })).toHaveValue(""));
});

test("'This Safe' can be found by typing it", async () => {
  save(SAFE);
  const user = show(`/safe?address=${SAFE}`);
  await waitFor(() => expect(boxes()).toHaveLength(1));
  await user.click(screen.getByRole("checkbox", { name: /^Select USDC on Base/ }));
  await user.click(summary().getByRole("button", { name: /^Send to/ }));
  await user.type(await screen.findByPlaceholderText("Another address, ENS or 0zk"), "this safe");
  expect(within(screen.getByRole("listbox")).getByText("This Safe")).toBeInTheDocument();
});

test("with Safes off, the page of a Safe leads to the dashboard, which doesn't offer it; it stays saved", async () => {
  flags.safes = false;
  save(SAFE);
  const user = show(`/safe?address=${SAFE}`);
  expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeInTheDocument();
  await waitFor(() => expect(boxes()).toHaveLength(1));
  await user.click(screen.getByRole("checkbox", { name: /^Select USDC on Base/ }));
  await user.click(summary().getByRole("button", { name: /^Send to/ }));
  expect(await screen.findAllByRole("option")).not.toHaveLength(0);
  expect(document.body.textContent).not.toMatch(/Safe/);
  expect(getSafeInfo).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem(KEY) ?? "")).toEqual([SAFE.toLowerCase()]);
});
