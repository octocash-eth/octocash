import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { stringify } from "superjson";
import { consolidation } from "test/history-records";
import { madeSafe, PLAIN_INFO } from "test/safe-creations";
import {
  ANA,
  BASE,
  BEN,
  hash,
  inService,
  onChain,
  SAFE as RECORD_SAFE,
  safePayment,
  safeRun,
  waitingRun,
  YOU,
} from "test/safe-records";
import { makeToken, USDC_OPTIMISM } from "test/test-helpers";
import { type Address, getAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  getPendingSafeTxs,
  getSafeCreation,
  getSafeInfo,
  getSafesByOwner,
  getSafeTx,
  type SafeCreation,
  type SafeInfo,
} from "~/lib/api/safe-transaction-service";
import { forgetUnsavedConsolidations } from "~/lib/consolidation-store";
import { readSafeInfo } from "~/lib/safe";
import type { ConsolidationState, TokenAmount } from "~/lib/types";
import Safes, { meta } from "./route";

// The page, its hooks and the saved runs are real. The wallet, the Safe service, the chain and the balances aren't.
const wallet = vi.hoisted(() => ({ connected: [] as string[], smart: [] as unknown[] }));
const balances = vi.hoisted(() => ({
  tokens: [] as unknown[],
  isTotalReady: true,
  isStillReading: false,
  failedChainIds: [] as number[],
  /** Other than "done", per address. */
  discovery: {} as Record<string, string>,
  unpriced: [] as string[],
  pending: [] as string[],
  asked: [] as string[][],
}));
vi.mock("~/hooks/use-connected-addresses", () => ({ useConnectedAddresses: () => wallet.connected }));
vi.mock("~/hooks/use-smart-accounts", () => ({ useSmartAccounts: () => ({ smartAccounts: wallet.smart }) }));
vi.mock("~/hooks/use-wallet-tokens", () => ({
  useWalletTokens: ({ addresses, discoverFor }: { addresses: string[]; discoverFor?: string[] }) => {
    balances.asked.push(addresses);
    return {
      ...balances,
      tokens: (balances.tokens as TokenAmount[]).filter(({ walletAddress }) => addresses.includes(walletAddress)),
      usdOf: (token: TokenAmount) =>
        [...balances.unpriced, ...balances.pending].includes(token.symbol)
          ? undefined
          : Number(token.amount) / 10 ** token.decimals,
      isPricePending: (token: TokenAmount) => balances.pending.includes(token.symbol),
      discoveryOf: (address: string) =>
        discoverFor && !discoverFor.includes(address) ? "missing" : (balances.discovery[address] ?? "done"),
      refresh: () => {},
    };
  },
}));
const active = vi.hoisted(() => ({ run: null as { id: string } | null }));
vi.mock("~/context/run-provider", () => ({ useActiveRun: () => active.run, useOnRunEnd: () => {} }));
vi.mock("~/components/run/run-bar", () => ({ RunBar: () => null }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/lib/api/safe-transaction-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api/safe-transaction-service")>()),
  getSafesByOwner: vi.fn(),
  getSafeInfo: vi.fn(),
  getSafeCreation: vi.fn(),
  getSafeTx: vi.fn(),
  getPendingSafeTxs: vi.fn(),
}));
vi.mock("~/lib/safe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/safe")>()),
  readSafeInfo: vi.fn(),
}));
vi.mock("~/components/site", () => ({ SiteHeader: () => <header /> }));
vi.mock("~/components/site/gated-connect-button", () => ({
  GatedConnectButton: () => <button type="button">Connect Wallet</button>,
}));

const OP = 10;
const KEY = "octocash:enabled-safes";
// The records write it without its checksum.
const SAFE = getAddress(RECORD_SAFE.toLowerCase());
// Made for YOU alone.
const { address: SOLO, creation: SOLO_CREATION } = madeSafe({ owners: [YOU] });
const NOTICE = "We couldn't check every network. Try again.";

type Where = Record<number, { owners: Address[]; threshold: number } & Partial<SafeInfo>>;
/** The Safes there are, per network. */
let there: Record<string, Where>;
/** How they were made. */
let made: Record<string, SafeCreation | null>;
let failing: { byOwner: (chainId: number, owner: string) => boolean; info: (chainId: number, safe: string) => boolean };

const saved = (): string[] => JSON.parse(localStorage.getItem(KEY) ?? "[]");
const save = (...safes: string[]) => localStorage.setItem(KEY, JSON.stringify(safes.map((safe) => safe.toLowerCase())));
const saveRuns = (...runs: ConsolidationState[]) =>
  localStorage.setItem("octocash:consolidations", stringify(Object.fromEntries(runs.map((run) => [run.id, run]))));

beforeEach(() => {
  localStorage.clear();
  forgetUnsavedConsolidations();
  active.run = null;
  wallet.connected = [YOU];
  wallet.smart = [];
  Object.assign(balances, {
    tokens: [],
    isTotalReady: true,
    isStillReading: false,
    failedChainIds: [],
    discovery: {},
    unpriced: [],
    pending: [],
    asked: [],
  });
  const both = { owners: [YOU, ANA, BEN], threshold: 2 };
  there = { [SAFE]: { [BASE]: both, [OP]: both }, [SOLO]: { [BASE]: { owners: [YOU], threshold: 1 } } };
  made = { [SOLO]: SOLO_CREATION };
  failing = { byOwner: () => false, info: () => false };
  vi.mocked(getSafesByOwner)
    .mockReset()
    .mockImplementation(async (chainId, owner) => {
      if (failing.byOwner(chainId, owner)) throw new Error("ExternalAPIError: 429");
      return Object.keys(there).filter((safe) => there[safe][chainId]?.owners.includes(owner)) as Address[];
    });
  vi.mocked(getSafeInfo)
    .mockReset()
    .mockImplementation(async (chainId, safe) => {
      if (failing.info(chainId, safe)) throw new Error("ExternalAPIError: 429");
      const on = there[safe]?.[chainId];
      return on ? { ...PLAIN_INFO, address: safe, ...on, nonce: 7 } : null;
    });
  vi.mocked(getSafeCreation)
    .mockReset()
    .mockImplementation(async (_, safe) => made[safe] ?? null);
  vi.mocked(readSafeInfo)
    .mockReset()
    .mockResolvedValue(onChain() as never);
  vi.mocked(getSafeTx)
    .mockReset()
    .mockResolvedValue(inService([YOU]));
  vi.mocked(getPendingSafeTxs).mockReset().mockResolvedValue([]);
});

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Safes />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(page());
  return { user: userEvent.setup(), ...view, update: () => view.rerender(page()) };
}
/** Another tab saves these, and this one hears of it. */
const otherTab = (...safes: string[]) => {
  save(...safes);
  window.dispatchEvent(new StorageEvent("storage", { key: KEY, storageArea: localStorage }));
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const refreshButton = () => button("Refresh Safes");
const box = () => screen.findByRole("region", { name: /Safes?/ });
const tick = (safe: string) => screen.getByRole("checkbox", { name: `Safe ${safe}` }) as HTMLElement;
const card = (safe: string) =>
  screen
    .getByRole("link", { name: `Open Safe ${safe.slice(0, 6)}..${safe.slice(-4)}` })
    .closest("article") as HTMLElement;
const usdc = (amount: number, walletAddress: Address, symbol = "USDC") =>
  makeToken(USDC_OPTIMISM, BigInt(amount * 1e6), OP, { walletAddress, symbol });

test("meta has noIndex and a title", () => {
  expect(JSON.stringify(meta())).toContain("Safes");
  expect(JSON.stringify(meta())).toContain("noindex");
});

test("without a connected wallet it asks for one, like the dashboard", () => {
  wallet.connected = [];
  save(SAFE);
  show();
  expect(screen.getByText("Where are your tokens hiding?")).toBeInTheDocument();
  expect(button("Connect Wallet")).toBeInTheDocument();
  expect(getSafeInfo).not.toHaveBeenCalled();
});

test("empty page texts", () => {
  show();
  expect(screen.getByRole("heading", { level: 1, name: "Safes" })).toBeInTheDocument();
  expect(
    screen.getByText(
      "Each Safe has its own money and its own history. Octocash never mixes it with your wallets or with another Safe.",
    ),
  ).toBeInTheDocument();
  expect(screen.getByText("No Safes yet")).toBeInTheDocument();
  expect(screen.getByText('Press "Refresh Safes" to look for the ones you can sign for.')).toBeInTheDocument();
});

describe("searching", () => {
  test("no lookup until Refresh Safes is pressed; then one owner after another", async () => {
    wallet.connected = [YOU, ANA];
    save(SAFE);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(getSafesByOwner).mockImplementation(async (_, owner) => {
      if (owner === YOU) await held;
      return [];
    });
    const { user } = show();
    await within(await screen.findByRole("article")).findByText("2 of 3 owners sign");
    expect(getSafesByOwner).not.toHaveBeenCalled();

    await user.click(refreshButton());
    expect(await screen.findByText("Looking for Safes…")).toBeInTheDocument();
    expect(refreshButton()).toHaveAttribute("aria-disabled", "true");
    // It keeps the focus, and another press does nothing.
    expect(refreshButton()).toBeEnabled();
    expect(refreshButton()).toHaveFocus();
    const asked = vi.mocked(getSafesByOwner).mock.calls.length;
    await user.click(refreshButton());
    expect(getSafesByOwner).toHaveBeenCalledTimes(asked);
    const owners = () => new Set(vi.mocked(getSafesByOwner).mock.calls.map(([, owner]) => owner));
    expect(owners()).toEqual(new Set([YOU]));
    await act(async () => release());
    await waitFor(() => expect(owners()).toEqual(new Set([YOU, ANA])));
    await waitFor(() => expect(refreshButton()).toHaveAttribute("aria-disabled", "false"));
  });

  test("a smart wallet can own a Safe too, so it is looked up as well", async () => {
    wallet.smart = [{ kind: "smart", address: YOU, deployments: { [BASE]: { chainId: BASE } }, fetchedAt: 1 }];
    const { user } = show();
    await user.click(refreshButton());
    expect(await screen.findByText("We found 2 Safes you can sign for")).toBeInTheDocument();
  });

  test("leaving the page stops the search before the next owner", async () => {
    wallet.connected = [YOU, ANA];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(getSafesByOwner).mockImplementation(async () => {
      await held;
      return [];
    });
    const { user, unmount } = show();
    await user.click(refreshButton());
    unmount();
    await act(async () => release());
    expect(new Set(vi.mocked(getSafesByOwner).mock.calls.map(([, owner]) => owner))).toEqual(new Set([YOU]));
  });

  test("other wallets get a new page: what was found for the old ones is gone", async () => {
    const { user, update } = show();
    await user.click(refreshButton());
    await box();
    wallet.connected = [BEN];
    update();
    expect(screen.queryByText("We found 2 Safes you can sign for")).not.toBeInTheDocument();
  });
});

describe("the box with found Safes", () => {
  test("'We found 2 Safes you can sign for'; buttons Add 2 Safes, Continue without Safes, Save, Cancel", async () => {
    const { user } = show();
    await user.click(refreshButton());
    expect(await screen.findByText("We found 2 Safes you can sign for")).toBeInTheDocument();
    expect(screen.getByText(/They stay separate from your wallets\./)).toBeInTheDocument();
    expect(
      screen.getByText(/Anyone can make a Safe with you as an owner, so only tick Safes you know\./),
    ).toBeVisible();
    expect(screen.queryByText("No Safes yet")).not.toBeInTheDocument();
    expect(button("Not now")).toBeInTheDocument();
    // Only the one that is nobody else's starts ticked.
    expect(tick(SAFE)).not.toBeChecked();
    expect(tick(SOLO)).toBeChecked();
    expect(button("Add 1 Safe")).toBeInTheDocument();
    expect(tick(SAFE)).toHaveAccessibleDescription(/2 of 3 owners sign/);
    expect(tick(SOLO)).toHaveAccessibleDescription(/Only you need to sign/);
    await user.click(tick(SAFE));
    expect(button("Add 2 Safes")).toBeInTheDocument();
    await user.click(tick(SAFE));
    await user.click(tick(SOLO));
    expect(button("Continue without Safes")).toBeInTheDocument();
    await user.click(tick(SAFE));
    await user.click(button("Add 1 Safe"));
    expect(saved()).toEqual([SAFE.toLowerCase()]);
    expect(screen.queryByText(/^We found/)).not.toBeInTheDocument();
    expect(refreshButton()).toHaveFocus();

    await user.click(refreshButton());
    expect(await screen.findByText(/Choose which ones to use in Octocash\./)).toBeInTheDocument();
    expect(screen.getByText(/Anyone can make a Safe with you as an owner/)).toBeInTheDocument();
    expect(button("Cancel")).toBeInTheDocument();
    expect(tick(SAFE)).toBeChecked();
    // The same rule again for one that wasn't added.
    expect(tick(SOLO)).toBeChecked();
    await user.click(button("Save"));
    expect(saved()).toEqual([SAFE.toLowerCase(), SOLO.toLowerCase()]);
  });

  test.each<[string, () => void]>([
    [
      "1 of 2 owners",
      () => {
        there[SOLO][BASE] = { owners: [YOU, ANA], threshold: 1 };
      },
    ],
    [
      "2 of 3 owners",
      () => {
        there[SOLO][BASE] = { owners: [YOU, ANA, BEN], threshold: 2 };
      },
    ],
    [
      "another owner on a second network",
      () => {
        there[SOLO][OP] = { owners: [BEN], threshold: 1 };
      },
    ],
    [
      "a network that couldn't be read",
      () => {
        failing.info = (chainId) => chainId === 1;
      },
    ],
    [
      "a module",
      () => {
        there[SOLO][BASE] = { owners: [YOU], threshold: 1, modules: [BEN] };
      },
    ],
    [
      "a guard",
      () => {
        there[SOLO][BASE] = { owners: [YOU], threshold: 1, guard: BEN };
      },
    ],
    [
      "an unknown implementation",
      () => {
        there[SOLO][BASE] = { owners: [YOU], threshold: 1, masterCopy: BEN };
      },
    ],
    [
      "an unknown handler",
      () => {
        there[SOLO][BASE] = { owners: [YOU], threshold: 1, fallbackHandler: BEN };
      },
    ],
    [
      "no creation data",
      () => {
        made = {};
      },
    ],
    [
      "creation data that doesn't answer",
      () => {
        vi.mocked(getSafeCreation).mockRejectedValue(new Error("ExternalAPIError: 503"));
      },
    ],
    [
      "creation data of another Safe",
      () => {
        made[SOLO] = madeSafe({ owners: [YOU], saltNonce: 2n }).creation;
      },
    ],
  ])("a found Safe with %s starts unticked", async (_, change) => {
    delete there[SAFE];
    change();
    const { user } = show();
    await user.click(refreshButton());
    await box();
    expect(tick(SOLO)).not.toBeChecked();
    expect(button("Continue without Safes")).toBeInTheDocument();
    await user.click(button("Continue without Safes"));
    expect(saved()).toEqual([]);
  });

  test("creation data that takes longer than 20 seconds in all: the Safe starts unticked", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(getSafeCreation).mockImplementation(() => new Promise(() => {}));
      const { user } = show();
      await user.click(refreshButton());
      await act(() => vi.advanceTimersByTimeAsync(19_000));
      expect(screen.queryByRole("region", { name: /Safes?/ })).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      await box();
      expect(tick(SOLO)).not.toBeChecked();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a Safe that was handed over starts unticked, and the page says nothing is wrong", async () => {
    const { address, creation } = madeSafe({ owners: [BEN] });
    there = { [address]: { [BASE]: { owners: [YOU], threshold: 1 } } };
    made = { [address]: creation };
    const { user } = show();
    await user.click(refreshButton());
    await box();
    expect(tick(address)).not.toBeChecked();
    expect(screen.queryByText(/couldn't check/)).not.toBeInTheDocument();
  });

  test("asks how a Safe was made only when the rest is fine, and not again", async () => {
    const { user } = show();
    await user.click(refreshButton());
    await box();
    expect(vi.mocked(getSafeCreation).mock.calls).toEqual([[BASE, SOLO]]);
    await user.click(button("Not now"));
    await user.click(refreshButton());
    await box();
    expect(tick(SOLO)).toBeChecked();
    expect(getSafeCreation).toHaveBeenCalledTimes(1);
  });

  const twinOf = (safe: string) => getAddress(`${safe.slice(0, 6)}${"3".repeat(32)}${safe.slice(-4)}`.toLowerCase());

  test.each(["found", "added"])("a Safe that looks like another one, which was %s, starts unticked", async (which) => {
    const TWIN = twinOf(SOLO);
    if (which === "added") save(TWIN);
    else there[TWIN] = { [BASE]: { owners: [YOU, ANA], threshold: 1 } };
    const { user } = show();
    await user.click(refreshButton());
    await box();
    expect(tick(SOLO)).not.toBeChecked();
    expect(getSafeCreation).not.toHaveBeenCalled();
  });

  test("the same for one that another tab adds during the search", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answer = vi.mocked(getSafeInfo).getMockImplementation() as typeof getSafeInfo;
    vi.mocked(getSafeInfo).mockImplementation(async (chainId, safe) => {
      await held;
      return answer(chainId, safe);
    });
    const { user } = show();
    await user.click(refreshButton());
    act(() => otherTab(twinOf(SOLO)));
    await act(async () => release());
    await box();
    expect(tick(SOLO)).not.toBeChecked();
  });

  test("a tick that isn't deserved any more goes, and one isn't added later by itself", async () => {
    failing.info = (chainId, safe) => chainId === 1 && safe === SOLO;
    const { user } = show();
    await user.click(refreshButton());
    await box();
    expect(tick(SOLO)).not.toBeChecked();
    failing.info = () => false;
    await user.click(button("Try again."));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again." })).not.toBeInTheDocument());
    expect(tick(SOLO)).not.toBeChecked();
  });

  test("when one of several owners is enough, it doesn't say that only you need to sign", async () => {
    there[SOLO][BASE] = { owners: [YOU, ANA], threshold: 1 };
    save(SOLO);
    const { user } = show();
    expect(await within(card(SOLO)).findByText("Any of 2 owners can sign alone")).toBeInTheDocument();
    await user.click(refreshButton());
    await box();
    expect(tick(SOLO)).toHaveAccessibleDescription(/Any of 2 owners can sign alone/);
    expect(document.body).not.toHaveTextContent("Only you need to sign");
  });

  test("two Safes with the same short address, found or added: a warning and the full address", async () => {
    const TWIN = twinOf(SOLO);
    there[TWIN] = { [BASE]: { owners: [YOU, ANA], threshold: 1 } };
    save(SOLO);
    const { user } = show();
    const warning = /Another Safe here has the same short address\. Compare the full address\./;
    await user.click(refreshButton());
    await box();
    expect(tick(SOLO)).toHaveAccessibleDescription(warning);
    expect(tick(TWIN)).toHaveAccessibleDescription(warning);
    expect(tick(SAFE)).not.toHaveAccessibleDescription(warning);
    expect(within(await box()).getByText(TWIN)).toBeVisible();

    // And on the cards, when both are added.
    await user.click(tick(TWIN));
    await user.click(button("Save"));
    const cards = within(screen.getByRole("list", { name: "Your Safes" }));
    expect(cards.getByText(TWIN)).toBeVisible();
    expect(cards.getByText(SOLO)).toBeVisible();
    expect(cards.getAllByText(warning)).toHaveLength(2);
  });

  test("a tick is named by the full address, and described with balance and networks", async () => {
    balances.tokens = [usdc(4008, SAFE)];
    const { user } = show();
    await user.click(refreshButton());
    const region = within(await box());
    expect(region.getByText(SAFE)).toBeVisible();
    expect(tick(SAFE)).toHaveAccessibleDescription(/2 of 3 owners sign.*\$4,008\.00.*on OP Mainnet and Base/);
  });

  test("another tab that saves doesn't change the ticks, and what it added isn't lost", async () => {
    const NEW = getAddress("0x5555555555555555555555555555555555555555");
    const { user } = show();
    await user.click(refreshButton());
    await box();
    act(() => {
      otherTab(SAFE, NEW);
    });
    expect(await screen.findByRole("list", { name: "Your Safes" })).toBeInTheDocument();
    expect(tick(SAFE)).not.toBeChecked();
    expect(tick(SOLO)).toBeChecked();
    expect(screen.queryByRole("checkbox", { name: `Safe ${NEW}` })).not.toBeInTheDocument();
    await user.click(button("Add 1 Safe"));
    // SAFE too: the person didn't touch it here, and the other tab added it.
    expect(saved()).toEqual([SAFE.toLowerCase(), NEW.toLowerCase(), SOLO.toLowerCase()]);
  });

  test("what another tab removed isn't put back, unless the person ticks it here", async () => {
    save(SAFE, SOLO);
    const { user } = show();
    await user.click(refreshButton());
    await box();
    act(() => otherTab(SOLO));
    await user.click(button("Save"));
    expect(saved()).toEqual([SOLO.toLowerCase()]);

    await user.click(refreshButton());
    await box();
    await user.click(tick(SAFE));
    act(() => otherTab());
    await user.click(button("Save"));
    expect(saved()).toEqual([SAFE.toLowerCase()]);
  });

  test("a tick that was changed and changed back is no change", async () => {
    save(SAFE, SOLO);
    const { user } = show();
    await user.click(refreshButton());
    await box();
    await user.click(tick(SAFE));
    await user.click(tick(SAFE));
    act(() => otherTab(SOLO));
    await user.click(button("Save"));
    expect(saved()).toEqual([SOLO.toLowerCase()]);
  });

  test("what the person unticks is removed, also when another tab saved meanwhile", async () => {
    const NEW = getAddress("0x5555555555555555555555555555555555555555");
    save(SAFE, SOLO);
    const { user } = show();
    await user.click(refreshButton());
    await box();
    await user.click(tick(SAFE));
    act(() => otherTab(NEW, SAFE, SOLO));
    await user.click(button("Save"));
    expect(saved()).toEqual([NEW.toLowerCase(), SOLO.toLowerCase()]);
  });

  test("Cancel and Not now change nothing", async () => {
    const { user } = show();
    await user.click(refreshButton());
    await box();
    await user.click(button("Not now"));
    expect(saved()).toEqual([]);
    expect(screen.getByText("No Safes yet")).toBeInTheDocument();
  });

  test("adding what was just found asks the service nothing again", async () => {
    const { user } = show();
    await user.click(refreshButton());
    await box();
    const asked = vi.mocked(getSafeInfo).mock.calls.length;
    await user.click(tick(SAFE));
    await user.click(button("Add 2 Safes"));
    expect(await within(card(SAFE)).findByText("2 of 3 owners sign")).toBeInTheDocument();
    expect(getSafeInfo).toHaveBeenCalledTimes(asked);
  });

  test("a Safe of two connected owners shows once and is read once", async () => {
    wallet.connected = [YOU, ANA];
    delete there[SOLO];
    const { user } = show();
    await user.click(refreshButton());
    expect(await screen.findByText("We found 1 Safe you can sign for")).toBeInTheDocument();
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    expect(vi.mocked(getSafeInfo).mock.calls.filter(([chainId]) => chainId === BASE)).toHaveLength(1);
  });

  test("a Safe that the person can't sign for on any network isn't offered", async () => {
    vi.mocked(getSafesByOwner).mockResolvedValue([SAFE, SOLO]);
    there[SOLO] = { [BASE]: { owners: [BEN], threshold: 1 } };
    const { user } = show();
    await user.click(refreshButton());
    expect(await screen.findByText("We found 1 Safe you can sign for")).toBeInTheDocument();
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  });

  test("nothing found, and everything answered", async () => {
    there = {};
    const { user } = show();
    await user.click(refreshButton());
    expect(await screen.findByText("We found no Safes you can sign for")).toBeInTheDocument();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    await user.click(button("Close"));
    expect(screen.getByText("No Safes yet")).toBeInTheDocument();
  });

  test("a saved Safe that nobody connected can sign for any more can still be removed", async () => {
    save(SAFE, SOLO);
    there[SOLO] = { [BASE]: { owners: [BEN], threshold: 1 } };
    const { user } = show();
    await user.click(refreshButton());
    expect(await screen.findByText("We found 1 Safe you can sign for")).toBeInTheDocument();
    expect(tick(SOLO)).toHaveAccessibleDescription(/None of your connected wallets can sign for this Safe/);
    await user.click(tick(SOLO));
    await user.click(button("Save"));
    expect(saved()).toEqual([SAFE.toLowerCase()]);
  });

  test("closing it during another search stops that search, so it doesn't open again", async () => {
    failing.byOwner = (chainId) => chainId === OP;
    const { user } = show();
    await user.click(refreshButton());
    await box();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(getSafesByOwner).mockImplementation(async () => {
      await held;
      return [];
    });
    await user.click(button("Try again."));
    await user.click(button("Not now"));
    expect(refreshButton()).toHaveAttribute("aria-disabled", "false");
    await act(async () => release());
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });

  test("asks for the balances of the same list again, or it would look for prices for ever", async () => {
    save(SAFE);
    const { user, update } = show();
    await user.click(refreshButton());
    await box();
    const lists = new Set(balances.asked).size;
    update();
    update();
    expect(new Set(balances.asked).size).toBe(lists);
  });

  test("shows what each Safe holds", async () => {
    balances.tokens = [usdc(4008, SAFE), usdc(12, SOLO)];
    const { user } = show();
    await user.click(refreshButton());
    const region = within(await box());
    // Nobody looked for other tokens yet.
    expect(region.getByText("~$4,008.00")).toBeInTheDocument();
    expect(region.getByText("~$12.00")).toBeInTheDocument();
    expect(region.getByText("An amount with ~ can miss some tokens.")).toBeInTheDocument();
  });
});

describe("a service that doesn't answer", () => {
  test("Try again asks only what failed", async () => {
    wallet.connected = [YOU, ANA];
    failing.byOwner = (chainId, owner) => chainId === OP && owner === ANA;
    failing.info = (chainId, safe) => chainId === 1 && safe === SAFE;
    const { user } = show();
    await user.click(refreshButton());
    await box();
    failing.byOwner = () => false;
    failing.info = () => false;
    vi.mocked(getSafesByOwner).mockClear();
    vi.mocked(getSafeInfo).mockClear();
    await user.click(button("Try again."));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again." })).not.toBeInTheDocument());
    expect(vi.mocked(getSafesByOwner).mock.calls).toEqual([[OP, ANA]]);
    expect(vi.mocked(getSafeInfo).mock.calls).toEqual([[1, SAFE]]);
    expect(screen.getByText("We found 2 Safes you can sign for")).toBeInTheDocument();
  });

  test("the result is in the status line that is always there", async () => {
    const { user } = show();
    const status = screen.getByRole("status");
    failing.byOwner = (chainId) => chainId === OP;
    await user.click(refreshButton());
    await box();
    expect(status).toHaveTextContent("Some networks didn't answer.");
    expect(status).not.toHaveTextContent("Finished");
    expect(screen.getAllByRole("status")).toEqual([status]);
    failing.byOwner = () => false;
    await user.click(button("Try again."));
    await waitFor(() => expect(status).toHaveTextContent("Finished looking for Safes."));
  });

  test("the cards' own check is announced there too", async () => {
    save(SAFE);
    failing.info = () => true;
    const { user } = show();
    const status = screen.getByRole("status");
    await waitFor(() => expect(status).toHaveTextContent("Some networks didn't answer."));
    expect(screen.getAllByRole("status")).toEqual([status]);
    failing.info = () => false;
    await user.click(button("Try again."));
    await waitFor(() => expect(status).toHaveTextContent("Every network answered."));
  });

  test("the number of signers is only said for the networks that were read", async () => {
    delete there[SOLO];
    failing.info = (chainId) => chainId === OP;
    const { user } = show();
    await user.click(refreshButton());
    await box();
    expect(tick(SAFE)).toHaveAccessibleDescription(
      /2 of 3 owners sign on Base\. We couldn't check who signs on OP Mainnet\./,
    );
  });

  test("a failed network: 'We couldn't check every network. Try again.' and saved Safes stay", async () => {
    save(SOLO);
    failing.byOwner = (chainId) => chainId === OP;
    failing.info = (_, safe) => safe === SOLO;
    const { user } = show();
    await user.click(refreshButton());
    const region = await box();
    expect(within(region).getByText(/We couldn't check every network\./)).toHaveTextContent(NOTICE);
    expect(tick(SAFE)).toBeInTheDocument();
    expect(tick(SOLO)).toBeChecked();
    await user.click(tick(SAFE));
    await user.click(button("Save"));
    expect(saved()).toEqual([SOLO.toLowerCase(), SAFE.toLowerCase()]);
    // What just failed isn't asked again by itself.
    expect(screen.getByText("We couldn't check this Safe right now.")).toBeInTheDocument();
  });

  test("a saved Safe that the search missed is shown as its card knows it", async () => {
    save(SOLO);
    balances.tokens = [usdc(12, SOLO)];
    failing.byOwner = (chainId) => chainId === BASE;
    const { user } = show();
    await within(card(SOLO)).findByText("Only you need to sign");
    await user.click(refreshButton());
    const region = within(await box());
    expect(tick(SOLO)).toHaveAccessibleDescription(/Only you need to sign/);
    expect(region.getByText("$12.00")).toBeInTheDocument();
  });

  test("a failed owner doesn't hide what was found for another, and trying again keeps the choices", async () => {
    wallet.connected = [ANA, YOU];
    failing.byOwner = (_, owner) => owner === ANA;
    const { user } = show();
    await user.click(refreshButton());
    expect(await screen.findByText("We found 2 Safes you can sign for")).toBeInTheDocument();
    await user.click(tick(SOLO));
    await user.click(tick(SAFE));
    failing.byOwner = (_, owner) => owner === YOU;
    await user.click(button("Try again."));
    await waitFor(() => expect(refreshButton()).toHaveAttribute("aria-disabled", "false"));
    // Only Ana answered this time.
    expect(tick(SOLO)).not.toBeChecked();
    expect(tick(SAFE)).toBeChecked();
  });

  test("a Safe that was found but couldn't be read is offered, without a number of owners", async () => {
    delete there[SOLO];
    failing.info = () => true;
    const { user } = show();
    await user.click(refreshButton());
    expect(await screen.findByText("We found 1 Safe you can sign for")).toBeInTheDocument();
    expect(tick(SAFE)).toHaveAccessibleDescription(/We couldn't check who signs/);
    expect(screen.getByRole("img", { name: "On OP Mainnet and Base" })).toBeInTheDocument();
  });

  test("nothing answered: it doesn't say that there are no Safes", async () => {
    failing.byOwner = () => true;
    const { user } = show();
    await user.click(refreshButton());
    const region = await box();
    expect(within(region).getByText("We couldn't finish looking for Safes")).toBeInTheDocument();
    expect(within(region).getByText(/We couldn't check every network\./)).toHaveTextContent(NOTICE);
    expect(screen.queryByText(/found no Safes/)).not.toBeInTheDocument();
  });

  test("service down: cards stay with their address and a message, never 'No Safes yet'", async () => {
    save(SAFE, SOLO);
    failing.info = () => true;
    const { user } = show();
    expect(await within(card(SAFE)).findByText("We couldn't check this Safe right now.")).toBeInTheDocument();
    expect(within(card(SAFE)).getByText("Safe 0x4De1..A91c")).toBeInTheDocument();
    expect(within(card(SOLO)).getByText("We couldn't check this Safe right now.")).toBeInTheDocument();
    expect(screen.queryByText("No Safes yet")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("$");
    expect(screen.getByText(/We couldn't check every network\./)).toHaveTextContent(NOTICE);

    failing.info = () => false;
    await user.click(button("Try again."));
    expect(await within(card(SAFE)).findByText("2 of 3 owners sign")).toBeInTheDocument();
    expect(screen.queryByText(/We couldn't check every network\./)).not.toBeInTheDocument();
    expect(getSafesByOwner).not.toHaveBeenCalled();
  });
});

describe("a card", () => {
  beforeEach(() => save(SAFE));

  test("says who signs, where, and what is in it, and opens the Safe", async () => {
    balances.tokens = [usdc(4008, SAFE), usdc(5, SOLO)];
    show();
    const inCard = within(card(SAFE));
    expect(await inCard.findByText("2 of 3 owners sign")).toBeInTheDocument();
    expect(inCard.getByRole("img", { name: "On OP Mainnet and Base" })).toBeInTheDocument();
    expect(inCard.getByText("Balance in this Safe")).toBeInTheDocument();
    expect(inCard.getByText("$4,008.00")).toBeInTheDocument();
    expect(inCard.getByRole("link")).toHaveAttribute("href", `/safe?address=${SAFE}`);
  });

  test("only networks where the Safe is controlled", async () => {
    there[SAFE][1] = { owners: [BEN], threshold: 1 };
    show();
    expect(await within(card(SAFE)).findByRole("img", { name: "On OP Mainnet and Base" })).toBeInTheDocument();
    expect(within(card(SAFE)).getByText("2 of 3 owners sign")).toBeInTheDocument();
  });

  test("another number of signatures per network: no single number", async () => {
    there[SAFE][OP] = { owners: [YOU], threshold: 1 };
    show();
    expect(await within(card(SAFE)).findByText("Who signs depends on the network")).toBeInTheDocument();
    expect(card(SAFE)).not.toHaveTextContent("2 of 3");
  });

  test("while it loads there is no amount", async () => {
    vi.mocked(getSafeInfo).mockImplementation(() => new Promise(() => {}));
    show();
    expect(within(card(SAFE)).getByText("Checking this Safe…")).toBeInTheDocument();
    expect(card(SAFE)).not.toHaveTextContent("$");
  });

  test("while the balance loads there is no amount", async () => {
    balances.tokens = [usdc(10, SAFE)];
    balances.isTotalReady = false;
    show();
    expect(await within(card(SAFE)).findByText("2 of 3 owners sign")).toBeInTheDocument();
    expect(within(card(SAFE)).getByText("Loading balance")).toBeInTheDocument();
    expect(card(SAFE)).not.toHaveTextContent("$");
  });

  test.each([
    ["a balance", () => void Object.assign(balances, { failedChainIds: [OP] })],
    ["the list of other tokens", () => void Object.assign(balances, { discovery: { [SAFE]: "missing" } })],
    ["a network", () => void Object.assign(failing, { info: (chainId: number) => chainId === 1 })],
  ])("%s that couldn't be read: the amount isn't final", async (_, fail) => {
    balances.tokens = [usdc(4008, SAFE)];
    fail();
    show();
    expect(await within(card(SAFE)).findByText("~$4,008.00")).toBeInTheDocument();
    expect(
      within(card(SAFE)).getByText("We couldn't read every balance, so this amount may be wrong."),
    ).toBeInTheDocument();
  });

  test("a network where the Safe isn't: that it couldn't be read doesn't matter", async () => {
    balances.tokens = [usdc(4008, SAFE)];
    balances.failedChainIds = [100];
    show();
    expect(await within(card(SAFE)).findByText("$4,008.00")).toBeInTheDocument();
  });

  test.each([
    ["a price", () => void balances.pending.push("NEW")],
    [
      "other tokens",
      () => {
        balances.discovery[SAFE] = "busy";
      },
    ],
    [
      "another scan",
      () => {
        balances.isStillReading = true;
      },
    ],
  ])("%s that is still loading: the amount isn't final, and without any amount it waits", async (_, load) => {
    balances.tokens = [usdc(4008, SAFE), usdc(1, SAFE, "NEW")];
    load();
    const { unmount } = show();
    expect(await within(card(SAFE)).findByText(/^~\$4,00[89]\.00$/)).toBeInTheDocument();
    expect(within(card(SAFE)).getByText("Still looking for more.")).toBeInTheDocument();
    unmount();
    balances.tokens = balances.pending.length > 0 ? [usdc(1, SAFE, "NEW")] : [];
    show();
    expect(await within(card(SAFE)).findByText("2 of 3 owners sign")).toBeInTheDocument();
    expect(within(card(SAFE)).getByText("Loading balance")).toBeInTheDocument();
    expect(card(SAFE)).not.toHaveTextContent("$");
  });

  test("nothing could be read: not 0", async () => {
    balances.failedChainIds = [BASE];
    show();
    expect(await within(card(SAFE)).findByText("Not known")).toBeInTheDocument();
    expect(within(card(SAFE)).getByText("We couldn't read every balance.")).toBeInTheDocument();
    expect(card(SAFE)).not.toHaveTextContent("$");
  });

  test("tokens without a price are named", async () => {
    balances.tokens = [usdc(10, SAFE), usdc(3, SAFE, "ODD")];
    balances.unpriced = ["ODD"];
    show();
    expect(await within(card(SAFE)).findByText("$10.00")).toBeInTheDocument();
    expect(within(card(SAFE)).getByText("1 token has no price and isn't counted")).toBeInTheDocument();
  });

  test("a Safe that nobody connected can sign for stays, and says so", async () => {
    there = {};
    show();
    expect(
      await within(card(SAFE)).findByText("None of your connected wallets can sign for this Safe."),
    ).toBeInTheDocument();
    expect(card(SAFE)).not.toHaveTextContent("$");
  });

  test("what needs doing comes from the runs of that Safe and what the Safe says now", async () => {
    vi.mocked(getSafeTx).mockImplementation(async (_, safeTxHash) =>
      inService(safeTxHash === hash(70) ? [YOU, ANA] : [YOU]),
    );
    saveRuns(
      { ...waitingRun(), id: "ready" },
      { ...safePayment({ safeTxHash: hash(80) }), id: "waiting" },
      { ...safeRun({ status: "paused" }), id: "paused" },
      { ...safeRun({ status: "completed" }), id: "done" },
      // From a wallet, also when it pays the Safe.
      consolidation({
        id: "to-safe",
        status: "paused",
        destinationToken: usdc(0, SAFE),
        accounts: safeRun().accounts,
      }),
    );
    show();
    expect(
      await within(card(SAFE)).findByText("1 ready to continue, 1 waiting for signatures, 1 unfinished"),
    ).toBeInTheDocument();
  });

  test("as long as nobody looked, it doesn't say that a run waits for signatures", async () => {
    vi.mocked(getSafeTx).mockImplementation(() => new Promise(() => {}));
    saveRuns(waitingRun());
    show();
    expect(await within(card(SAFE)).findByText("1 unfinished")).toBeInTheDocument();
  });

  test("with nothing to do there is no such line", async () => {
    saveRuns(safeRun({ status: "completed" }));
    show();
    await within(card(SAFE)).findByText("2 of 3 owners sign");
    expect(card(SAFE)).not.toHaveTextContent(/ready|waiting|unfinished/);
  });
});

describe("unticking", () => {
  const open = async () => {
    save(SAFE);
    const view = show();
    await view.user.click(refreshButton());
    await box();
    return view;
  };

  test("unticking a Safe with an unfinished run says so; its history returns when added again", async () => {
    delete there[SOLO];
    saveRuns(safeRun({ status: "paused" }));
    const { user } = await open();
    const text = "This Safe has an unfinished run. Its history comes back when you add the Safe again.";
    expect(screen.queryByText(text)).not.toBeInTheDocument();
    await user.click(tick(SAFE));
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(tick(SAFE)).toHaveAccessibleDescription(/unfinished run/);
    expect(document.body).not.toHaveTextContent("withdraw");
    await user.click(button("Save"));
    expect(saved()).toEqual([]);
    expect(screen.getByText("No Safes yet")).toBeInTheDocument();
    expect(localStorage.getItem("octocash:consolidations")).toContain("run-1");

    await user.click(refreshButton());
    await box();
    await user.click(tick(SAFE));
    await user.click(button("Add 1 Safe"));
    expect(await within(card(SAFE)).findByText("1 unfinished")).toBeInTheDocument();
  });

  test("a request that waits in the Safe isn't withdrawn", async () => {
    saveRuns(waitingRun());
    const { user } = await open();
    await waitFor(() => expect(card(SAFE)).toHaveTextContent("1 waiting for signatures"));
    await user.click(tick(SAFE));
    expect(
      screen.getByText(/A request still waits in the Safe\. Removing the Safe here doesn't withdraw it\./),
    ).toBeInTheDocument();
  });

  test("when nobody can tell whether it still waits, it says that", async () => {
    vi.mocked(getSafeTx).mockRejectedValue(new Error("down"));
    saveRuns(waitingRun());
    const { user } = await open();
    await user.click(tick(SAFE));
    expect(
      screen.getByText(/If a request still waits in the Safe, removing the Safe here doesn't withdraw it\./),
    ).toBeInTheDocument();
  });

  test("a run that goes on now counts as unfinished", async () => {
    saveRuns(safeRun({ status: "executing" }));
    active.run = { id: "run-1" };
    const { user } = await open();
    await user.click(tick(SAFE));
    expect(screen.getByText(/This Safe has an unfinished run\./)).toBeInTheDocument();
  });

  test("a Safe without one is simply unticked", async () => {
    saveRuns(safeRun({ status: "completed" }));
    const { user } = await open();
    await user.click(tick(SAFE));
    expect(screen.queryByText(/unfinished/)).not.toBeInTheDocument();
  });
});
