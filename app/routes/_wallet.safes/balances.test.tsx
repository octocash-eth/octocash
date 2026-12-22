import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { madeSafe, PLAIN_INFO } from "test/safe-creations";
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
import Safes from "./route";

// The pages, the query cache, the balances and the prices are real. Only what answers from outside isn't.
vi.mock("~/hooks/use-connected-addresses", async () => {
  const { YOU } = await import("test/safe-records");
  const connected = [YOU];
  return { useConnectedAddresses: () => connected };
});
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
  useAccount: () => ({ addresses: [] }),
  usePublicClient: () => undefined,
  useWalletClient: () => ({ data: undefined }),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("~/components/site", () => ({ SiteHeader: () => <header />, GatedConnectButton: () => null }));

const KEY = "octocash:enabled-safes";
const SAFE = getAddress(RECORD_SAFE.toLowerCase());
const { address: SOLO, creation: SOLO_CREATION } = madeSafe({ owners: [YOU] });
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const RARE = "0x00000000000000000000000000000000000000Ee" as Address; // only Zerion knows it
const catalog: DeloraCatalog = new Map([
  [USDC.toLowerCase(), { address: USDC, symbol: "USDC", name: "USD Coin", decimals: 6, priceUSD: 1 }],
]);

/** A promise the test settles itself. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => act(async () => open()) };
}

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
    .mockImplementation(async (chainId) => (chainId === BASE ? [SAFE, SOLO] : []));
  vi.mocked(getSafeInfo)
    .mockReset()
    .mockImplementation(async (chainId, safe) => {
      if (down(chainId, safe)) throw new Error("ExternalAPIError: 503");
      if (chainId !== BASE) return null;
      const signers = safe === SAFE ? { owners: [YOU, ANA, BEN], threshold: 2 } : { owners: [YOU], threshold: 1 };
      return { ...PLAIN_INFO, address: safe, ...signers };
    });
  vi.mocked(getSafeCreation).mockReset().mockResolvedValue(SOLO_CREATION);
  vi.mocked(fetchDeloraTokensForChain)
    .mockReset()
    .mockImplementation(async (chainId) => (chainId === BASE ? catalog : new Map()));
  vi.mocked(fetchTokenBalances)
    .mockReset()
    .mockImplementation(async (chainId, wallets, refs) =>
      chainId !== BASE
        ? []
        : wallets.flatMap((walletAddress) =>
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
});
afterEach(() => onlineManager.setOnline(true));

const save = (...safes: string[]) => localStorage.setItem(KEY, JSON.stringify(safes.map((safe) => safe.toLowerCase())));

function show(page = <Safes />) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TokenPriceProvider>
        <MemoryRouter>
          <RunProvider>{page}</RunProvider>
        </MemoryRouter>
      </TokenPriceProvider>
    </QueryClientProvider>,
  );
  return userEvent.setup({ pointerEventsCheck: 0 });
}
const button = (name: string) => screen.getByRole("button", { name });
const short = (safe: string) => `${safe.slice(0, 6)}..${safe.slice(-4)}`;
const card = (safe: string) =>
  within(screen.getByRole("link", { name: `Open Safe ${short(safe)}` }).closest("article") as HTMLElement);
const tick = (safe: string) => screen.getByRole("checkbox", { name: `Safe ${safe}` });
const refreshSafes = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(button("Refresh Safes"));
  await screen.findByRole("region");
};

test("offline: a card doesn't say that nobody can sign", async () => {
  save(SAFE);
  onlineManager.setOnline(false);
  show();
  expect(card(SAFE).getByText("We couldn't check this Safe right now.")).toBeInTheDocument();
  expect(screen.queryByText(/None of your connected wallets/)).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent("$");
  await act(async () => onlineManager.setOnline(true));
  expect(await card(SAFE).findByText("$100.00")).toBeInTheDocument();
});

test("another Safe that couldn't be checked says nothing about this one", async () => {
  save(SAFE, SOLO);
  vi.mocked(getSafeInfo).mockImplementation(async (_, safe) => {
    if (safe === SOLO) throw new Error("down");
    return null;
  });
  show();
  expect(await card(SOLO).findByText("We couldn't check this Safe right now.")).toBeInTheDocument();
  expect(card(SAFE).getByText("None of your connected wallets can sign for this Safe.")).toBeInTheDocument();
});

test("prices on their way: no final amount, not $0.00 and not too low", async () => {
  save(SAFE);
  const rare = gate();
  const zerion = gate();
  vi.mocked(discoverZerionTokens).mockImplementation(async () => {
    await zerion.opened;
    return [{ chainId: BASE, token: RARE }] as never;
  });
  vi.mocked(fetchDeloraPrices).mockImplementation(async (tokens) => {
    if (tokens.some(({ token }) => token === RARE)) await rare.opened;
    return new Map(tokens.map((t) => [deloraPriceKey(t.chainId, t.token as Address), 1] as const));
  });
  const seen: string[] = [];
  const observer = new MutationObserver(() => {
    const text = document.querySelector("article")?.textContent?.match(/~?\$[\d.,]+/)?.[0];
    if (text) seen.push(text);
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  show();
  // The first total is there before Zerion names another token.
  await card(SAFE).findByText("~$100.00");
  await zerion.open();
  await waitFor(() =>
    expect(vi.mocked(fetchDeloraPrices).mock.calls.flatMap(([tokens]) => tokens.map(({ token }) => token))).toContain(
      RARE,
    ),
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(card(SAFE).getByText("~$100.00")).toBeInTheDocument();
  await rare.open();
  expect(await card(SAFE).findByText("$107.00")).toBeInTheDocument();
  observer.disconnect();
  expect(seen.filter((text) => !text.startsWith("~") && text !== "$107.00")).toEqual([]);
});

test.each<[string, () => Promise<never>, string]>([
  ["busy", () => new Promise(() => {}), "Still looking for more."],
  ["failed", () => Promise.reject(new Error("down")), "We couldn't read every balance, so this amount may be wrong."],
])("looking for other tokens is %s: the amount isn't final", async (_, answer, note) => {
  save(SAFE);
  vi.mocked(discoverZerionTokens).mockImplementation(answer);
  show();
  expect(await card(SAFE).findByText("~$100.00")).toBeInTheDocument();
  expect(await card(SAFE).findByText(note, {}, { timeout: 3000 })).toBeInTheDocument();
});

test("Refresh Safes during an outage keeps what the card and the box knew", async () => {
  save(SAFE);
  const user = show();
  expect(await card(SAFE).findByText("$100.00")).toBeInTheDocument();
  down = () => true;
  await refreshSafes(user);
  expect(card(SAFE).getByText("2 of 3 owners sign")).toBeInTheDocument();
  expect(card(SAFE).getByText("$100.00")).toBeInTheDocument();
  expect(tick(SAFE)).toHaveAccessibleDescription(/2 of 3 owners sign/);
  expect(screen.getByText(/We couldn't check every network\./)).toBeInTheDocument();
});

test("a Safe that isn't added is never shown to Zerion; after adding it is", async () => {
  save(SAFE);
  const user = show();
  await refreshSafes(user);
  await waitFor(() => expect(tick(SOLO)).toHaveAccessibleDescription(/~\$100\.00/));
  expect(vi.mocked(discoverZerionTokens).mock.calls.flat()).toEqual([SAFE]);
  await user.click(button("Save"));
  expect(await card(SOLO).findByText("$100.00")).toBeInTheDocument();
  expect(vi.mocked(discoverZerionTokens).mock.calls.flat()).toEqual([SAFE, SOLO]);
});

test("dashboard: an outage keeps a Safe's tokens and their selection, but nothing can be planned with them", async () => {
  save(SAFE);
  let form: ReturnType<typeof useDashboardForm>[0] | undefined;
  function Form() {
    form = useDashboardForm()[0];
    return null;
  }
  const user = show(
    <>
      <Dashboard />
      <Form />
    </>,
  );
  await user.click(await screen.findByRole("tab", { name: "Safes" }));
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
