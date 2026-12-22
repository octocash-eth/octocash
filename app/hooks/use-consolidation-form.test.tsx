import { bech32m } from "@scure/base";
import { act, cleanup, render } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { type Address, getAddress, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RunProvider, useDashboardForm } from "~/context/run-provider";
import { forgetTabRuns, getTabRuns } from "~/context/tab-runs";
import { USDC } from "~/data/token-contracts";
import type { AccountsMap } from "~/lib/accounts";
import { ACCOUNTS, type RunScope } from "~/lib/run-scope";
import { getTokenId } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";
import { type ConsolidationForm, useConsolidationForm, withSelection } from "./use-consolidation-form";
import type { SafeCheck } from "./use-enabled-safe-accounts";
import { useEnabledSafes } from "./use-spendable-accounts";

vi.mock("~/context/token-price-provider", () => ({
  usePriceMap: () => ({ priceFor: () => 2, isPending: () => false }),
  useRegisterPrices: () => {},
}));
// A draft mounts the planner and the executor; neither has to do anything here.
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useWalletClient: () => ({
    data: undefined,
    status: "pending",
    isFetching: false,
    errorUpdateCount: 0,
    refetch: () => {},
  }),
}));
vi.mock("~/hooks/use-consolidation-planning", () => ({
  useConsolidationPlanning: () => ({
    state: null,
    isPlanning: true,
    isFetching: false,
    planningPhase: null,
    hasError: false,
    planError: "",
    planWarnings: [],
    attemptCount: 0,
    generatePlan: async () => {},
  }),
}));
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

const W1 = "0x1111111111111111111111111111111111111111" as Address;
const W2 = "0x2222222222222222222222222222222222222222" as Address;
const SAFE = getAddress("0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe");
const IN_SAFE: RunScope = { kind: "safe", safe: SAFE };
const BASE = 8453;
const ARBITRUM = 42161;
const GNOSIS = 100;

function makeRailgunAddress(): string {
  const data = new Uint8Array(73);
  data[0] = 1;
  data.fill(0x42, 1, 33);
  const networkId = new Uint8Array(8).fill(0xff);
  const mask = new TextEncoder().encode("railgun");
  for (let i = 0; i < mask.length; i++) networkId[i] ^= mask[i];
  data.set(networkId, 33);
  data.fill(0x24, 41, 73);
  return bech32m.encode("0zk", bech32m.toWords(data), 127);
}
const ZK = makeRailgunAddress();

const token = (symbol: string, amount: bigint, decimals: number, walletAddress: Address = W1): TokenAmount => ({
  symbol,
  name: symbol,
  chainId: 1,
  walletAddress,
  token: `0x${symbol.toLowerCase().padStart(40, "a").slice(-40)}` as Address,
  amount,
  decimals,
});
const WETH = token("eeee", 1_234_567_890_123_456_789n, 18);
const DAI = token("dddd", 100_000_000n, 6);
const LINK = token("cccc", 20_000_000n, 6);

type Probe = ConsolidationForm & {
  select: (ids: string[]) => void;
  enableSafes: (safes: string[]) => void;
};
let form: Probe;

const checks = (status: SafeCheck["status"], failedChainIds: number[] = []): ReadonlyMap<string, SafeCheck> =>
  new Map([["0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe", { status, failedChainIds }]]);

function Dashboard({
  scope,
  tokens,
  accounts,
  safeChecks,
}: {
  scope: RunScope;
  tokens: TokenAmount[];
  accounts?: AccountsMap;
  safeChecks?: ReadonlyMap<string, SafeCheck>;
}) {
  const [stored, update] = useDashboardForm(scope);
  const [, setEnabledSafes] = useEnabledSafes();
  const rowSelection = Object.fromEntries(stored.selection.map((id) => [id, true as const]));
  const result = useConsolidationForm({
    scope,
    tokens,
    rowSelection,
    accounts,
    safeChecks,
    usdOf: (t) => Number(t.amount) / 1e6,
  });
  form = {
    ...result,
    select: (ids) => update((f) => withSelection(f, ids)),
    enableSafes: (safes) => setEnabledSafes(safes.map((safe) => safe.toLowerCase())),
  };
  return null;
}

function renderForm(
  tokens: TokenAmount[],
  {
    accounts,
    selected = tokens,
    safeChecks,
    scope = ACCOUNTS,
  }: {
    accounts?: AccountsMap;
    selected?: TokenAmount[];
    safeChecks?: ReadonlyMap<string, SafeCheck>;
    scope?: RunScope;
  } = {},
) {
  const view = render(
    <RunProvider>
      <Dashboard scope={scope} tokens={tokens} accounts={accounts} safeChecks={safeChecks} />
    </RunProvider>,
  );
  act(() => form.select(selected.map(getTokenId)));
  return {
    rerender: (
      next: TokenAmount[],
      show = true,
      nextAccounts = accounts,
      safeChecks?: ReadonlyMap<string, SafeCheck>,
    ) =>
      view.rerender(
        <RunProvider>
          {show && <Dashboard scope={scope} tokens={next} accounts={nextAccounts} safeChecks={safeChecks} />}
        </RunProvider>,
      ),
  };
}

const deployment = (chainId: number, controlled = true) => ({
  chainId,
  owners: [W1],
  threshold: 1,
  nonce: 0,
  version: "1.4.1",
  controlled,
});
const safeAccount = (address: Address, chains: Record<number, boolean>) =>
  [
    address.toLowerCase(),
    {
      kind: "safe" as const,
      address,
      ownerAddress: W1,
      deployments: Object.fromEntries(Object.entries(chains).map(([id, on]) => [id, deployment(Number(id), on)])),
      fetchedAt: 0,
    },
  ] as const;

const amounts = () => form.request?.sourceTokens.map((t) => `${t.symbol} ${t.amount}`);

beforeEach(() => {
  wallets.connected = [W1, W2];
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  forgetTabRuns();
});

test("a selected token starts at its exact full balance", () => {
  renderForm([WETH]);
  expect(form.amounts[getTokenId(WETH)]).toBe("1.234567890123456789");
  expect(form.amountError(getTokenId(WETH))).toBeNull();
  expect(form.request?.sourceTokens[0].amount).toBe(WETH.amount);
});

test("tokens of different precision keep their exact balances", () => {
  renderForm([WETH, DAI]);
  expect(form.amounts[getTokenId(WETH)]).toBe("1.234567890123456789");
  expect(form.amounts[getTokenId(DAI)]).toBe("100");
  expect(form.request?.sourceTokens.map((source) => source.amount)).toEqual([WETH.amount, DAI.amount]);
});

test("one unit more than the exact balance of 18 decimals is an error, never rounded down", () => {
  renderForm([WETH]);
  act(() => form.setAmount(getTokenId(WETH), "1.234567890123456790"));
  expect(form.amountError(getTokenId(WETH))).not.toBeNull();
  expect(form.request).toBeNull();
});

test("too high, zero, text and too many decimals give an error and no request", () => {
  renderForm([DAI, LINK]);
  const id = getTokenId(DAI);
  const cases: [string, string][] = [
    ["100.000001", "More than your balance of 100 dddd"],
    ["0", "Enter an amount above 0"],
    ["abc", "Enter a number"],
    ["1.0000001", "dddd has at most 6 decimals"],
  ];
  for (const [value, error] of cases) {
    act(() => form.setAmount(id, value));
    expect(form.amounts[id]).toBe(value);
    expect(form.amountError(id)).toBe(error);
    expect(form.request).toBeNull();
  }
  act(() => form.setAmount(id, "100"));
  expect(form.amountError(id)).toBeNull();
  expect(amounts()).toEqual(["dddd 100000000", "cccc 20000000"]);
});

test("defaults: first connected wallet, Base, USDC", () => {
  renderForm([DAI]);
  expect(form.destination).toEqual({
    walletAddress: W1,
    chainId: BASE,
    tokenInfo: { address: USDC[BASE], decimals: 6, symbol: "USDC" },
  });
  expect(form.request?.destinationToken).toMatchObject({ token: USDC[BASE], chainId: BASE, walletAddress: W1 });
  expect(form.request?.scope).toEqual({ kind: "accounts" });
});

test("changing the chain picks USDC there", () => {
  renderForm([DAI]);
  act(() =>
    form.setDestination({
      ...form.destination,
      tokenInfo: { address: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", decimals: 18, symbol: "DAI" },
    }),
  );
  expect(form.destination.tokenInfo?.symbol).toBe("DAI");
  act(() => form.setDestination({ ...form.destination, chainId: ARBITRUM, tokenInfo: undefined }));
  expect(form.destination).toEqual({
    walletAddress: W1,
    chainId: ARBITRUM,
    tokenInfo: { address: USDC[ARBITRUM], decimals: 6, symbol: "USDC" },
  });
  expect(form.request?.destinationToken.token).toBe(USDC[ARBITRUM]);
});

test("0zk: zeroAddress + railgunAddress, and no request before the beta box", () => {
  renderForm([DAI]);
  act(() => form.setDestination({ walletAddress: ZK, chainId: ARBITRUM, tokenInfo: undefined }));
  expect(form.destination.tokenInfo?.symbol).toBe("USDC");
  expect(form.betaAccepted).toBe(false);
  expect(form.request).toBeNull();

  act(() => form.setBetaAccepted(true));
  expect(form.request?.destinationToken).toMatchObject({
    walletAddress: zeroAddress,
    railgunAddress: ZK,
    chainId: ARBITRUM,
    token: USDC[ARBITRUM],
  });
});

describe("in a Safe", () => {
  const ANOTHER = getAddress("0xb000000000000000000000000000000000000002");
  const held = token("ffff", 5_000_000n, 6, SAFE);
  const inSafe = (chains: Record<number, boolean>, ...others: ReturnType<typeof safeAccount>[]) => ({
    accounts: new Map([safeAccount(SAFE, chains), ...others]) as AccountsMap,
    scope: IN_SAFE,
  });

  test("the default destination is this Safe, with USDC on Base", () => {
    const { accounts, scope } = inSafe({ 1: true, [ARBITRUM]: true, [BASE]: true });
    renderForm([held], { accounts, scope });
    expect(form.destination).toMatchObject({ walletAddress: SAFE, chainId: BASE, tokenInfo: { symbol: "USDC" } });
    expect(form.request?.scope).toEqual(IN_SAFE);
    expect(form.request?.destinationToken).toMatchObject({ walletAddress: SAFE, chainId: BASE });
    // The request keeps every account, also those that can't hold this money.
    expect(form.request?.accounts).toBe(accounts);
  });

  test.each<[string, Record<number, boolean>, number]>([
    ["another network when it isn't on Base", { 1: true, [GNOSIS]: true, [BASE]: false }, GNOSIS],
    ["mainnet when it is nowhere else", { 1: true }, 1],
  ])("the default chain is %s", (_, chains, chainId) => {
    renderForm([held], inSafe(chains));
    expect(form.destination.chainId).toBe(chainId);
    expect(form.request?.destinationToken.chainId).toBe(chainId);
  });

  test("only the networks where it is controlled, also when another Safe receives", () => {
    renderForm([held], inSafe({ 1: true, [GNOSIS]: true, [BASE]: false }, safeAccount(ANOTHER, { [ARBITRUM]: true })));
    expect([...(form.allowedChainIds ?? [])].sort((a, b) => a - b)).toEqual([1, GNOSIS]);
    act(() => form.setDestination({ walletAddress: ANOTHER, chainId: undefined, tokenInfo: undefined }));
    expect([...(form.allowedChainIds ?? [])].sort((a, b) => a - b)).toEqual([1, GNOSIS]);
    act(() => form.setDestination({ ...form.destination, chainId: ARBITRUM }));
    expect(form.request).toBeNull();
    expect(form.blockedReason).toBe("Arbitrum One can't receive these tokens any more. Choose another chain.");
  });

  test("what is chosen in it never shows on the dashboard", () => {
    const { accounts } = inSafe({ [BASE]: true });
    const both = (scope: RunScope) => (
      <RunProvider>
        <Dashboard scope={scope} tokens={[scope === ACCOUNTS ? DAI : held]} accounts={accounts} />
      </RunProvider>
    );
    const view = render(both(IN_SAFE));
    act(() => form.select([getTokenId(held)]));
    act(() => form.setAmount(getTokenId(held), "2"));
    act(() => form.setDestination({ ...form.destination, walletAddress: W2 }));
    view.rerender(both(ACCOUNTS));
    expect(form.request).toBeNull();
    act(() => form.select([getTokenId(DAI)]));
    expect(form.destination.walletAddress).toBe(W1);
    view.rerender(both(IN_SAFE));
    expect(form.amounts).toEqual({ [getTokenId(held)]: "2" });
    expect(form.destination.walletAddress).toBe(W2);
  });
});

test("changing wallets clears amounts, destination and the Railgun beta box, but not during a run", () => {
  renderForm([DAI, LINK]);
  act(() => form.setAmount(getTokenId(DAI), "40"));
  act(() => form.setDestination({ ...form.destination, chainId: ARBITRUM, tokenInfo: undefined }));
  act(() => form.setBetaAccepted(true));

  // A run goes on in this tab: switching accounts in the wallet is part of it.
  act(() => getTabRuns().store.set({ runningId: "consolidation-1" }));
  connect(W2, W1, "0x3333333333333333333333333333333333333333");
  expect(form.amounts[getTokenId(DAI)]).toBe("40");
  expect(form.destination.chainId).toBe(ARBITRUM);
  expect(form.betaAccepted).toBe(true);

  act(() => getTabRuns().store.set({ runningId: null }));
  connect(W2);
  expect(form.request).toBeNull(); // nothing selected anymore
  expect(form.betaAccepted).toBe(false);
  act(() => form.select([getTokenId(DAI)]));
  expect(form.amounts[getTokenId(DAI)]).toBe("100");
  expect(form.destination).toMatchObject({ walletAddress: W2, chainId: BASE });
});

test("coming back from review keeps everything", () => {
  const view = renderForm([DAI, LINK]);
  act(() => form.setAmount(getTokenId(DAI), "40"));
  act(() => form.setDestination({ walletAddress: ZK, chainId: ARBITRUM, tokenInfo: undefined }));
  act(() => form.setBetaAccepted(true));
  const before = form.request;
  expect(before).not.toBeNull();

  // As Review does: the draft gets the request, and the dashboard is left for the review page.
  act(() => getTabRuns().actions.openDraft(before as NonNullable<typeof before>));
  view.rerender([DAI, LINK], false);
  view.rerender([DAI, LINK]);
  expect(form.amounts).toEqual({ [getTokenId(DAI)]: "40", [getTokenId(LINK)]: "20" });
  expect(form.destination).toEqual(before?.form?.destination);
  expect(form.destination.walletAddress).toBe(ZK);
  expect(form.betaAccepted).toBe(true);
  expect(form.request?.sourceTokens).toEqual(before?.sourceTokens);
  expect(form.request?.destinationToken).toEqual(before?.destinationToken);
});

test("a clear, an empty field and a token that leaves and comes back: field and request agree", () => {
  const view = renderForm([DAI, LINK]);
  const dai = getTokenId(DAI);
  const link = getTokenId(LINK);

  // An empty field counts as 0, and its token is left out.
  act(() => form.setAmount(dai, ""));
  expect(form.amounts[dai]).toBe("");
  expect(form.amountError(dai)).toBeNull();
  expect(amounts()).toEqual(["cccc 20000000"]);
  act(() => form.setAmount(link, ""));
  expect(form.request).toBeNull();

  // A token that a rescan loses is out of the request, and comes back with what its field had.
  act(() => form.setAmount(dai, "40"));
  act(() => form.setAmount(link, "5"));
  view.rerender([DAI]);
  expect(Object.keys(form.amounts)).toEqual([dai]);
  expect(amounts()).toEqual(["dddd 40000000"]);
  view.rerender([DAI, LINK]);
  expect(form.amounts[link]).toBe("5");
  expect(amounts()).toEqual(["dddd 40000000", "cccc 5000000"]);

  // A balance that dropped: an untouched field follows it, an entered one says it is too high.
  view.rerender([DAI, { ...LINK, amount: 3_000_000n }]);
  expect(form.amountError(link)).toBe("More than your balance of 3 cccc");
  expect(form.request).toBeNull();

  // A clear forgets the amounts: selected again, a token starts at its full balance.
  act(() => form.select([]));
  act(() => form.select([dai, link]));
  expect(form.amounts).toEqual({ [dai]: "100", [link]: "3" });
  expect(amounts()).toEqual(["dddd 100000000", "cccc 3000000"]);
  expect(form.selectedUsd).toBe(103);
});

describe("the destination only changes by the person's hand", () => {
  const A = "0xa000000000000000000000000000000000000001" as Address;
  const DAI_ARBITRUM = {
    address: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1" as Address,
    decimals: 18,
    symbol: "DAI",
  };

  test("(a) a chosen chain where this Safe isn't controlled any more becomes empty, with a reason, and stays so", () => {
    const both: AccountsMap = new Map([safeAccount(A, { [BASE]: true, [ARBITRUM]: true })]);
    const onlyBase: AccountsMap = new Map([safeAccount(A, { [BASE]: true, [ARBITRUM]: false })]);
    const inA = token("aaa1", 5_000_000n, 6, A);
    const view = renderForm([inA], { accounts: both, scope: { kind: "safe", safe: A } });
    act(() => form.setDestination({ walletAddress: W1, chainId: ARBITRUM, tokenInfo: DAI_ARBITRUM }));
    expect(form.destination).toMatchObject({ chainId: ARBITRUM, tokenInfo: DAI_ARBITRUM });

    view.rerender([inA], true, onlyBase);
    expect(form.destination).toEqual({ walletAddress: W1, chainId: undefined, tokenInfo: undefined });
    expect(form.request).toBeNull();
    expect(form.blockedReason).toBe("Arbitrum One can't receive these tokens any more. Choose another chain.");

    view.rerender([inA], true, both);
    expect(form.destination).toEqual({ walletAddress: W1, chainId: undefined, tokenInfo: undefined });
  });

  test("(a) a destination Safe whose deployment is no longer controlled there: the chain becomes empty", () => {
    const S = "0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe" as Address;
    const accounts: AccountsMap = new Map([safeAccount(S, { [ARBITRUM]: true, [BASE]: true })]);
    const view = renderForm([DAI], { accounts });
    act(() => form.setDestination({ walletAddress: S, chainId: ARBITRUM, tokenInfo: undefined }));
    expect(form.destination).toMatchObject({ walletAddress: S, chainId: ARBITRUM });

    view.rerender([DAI], true, new Map([safeAccount(S, { [ARBITRUM]: false, [BASE]: true })]));
    expect(form.destination).toEqual({ walletAddress: S, chainId: undefined, tokenInfo: undefined });
    expect(form.blockedReason).toBe("Arbitrum One can't receive these tokens any more. Choose another chain.");
  });

  test("(b) a destination Safe that is turned off during a run empties Send to, with a reason", () => {
    const S = "0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe" as Address;
    localStorage.setItem("octocash:enabled-safes", JSON.stringify([S.toLowerCase()]));
    const accounts: AccountsMap = new Map([safeAccount(S, { [BASE]: true })]);
    const view = renderForm([DAI], { accounts });
    act(() => form.setDestination({ ...form.destination, walletAddress: S }));
    expect(form.destination.walletAddress).toBe(S);

    act(() => getTabRuns().store.set({ runningId: "consolidation-1" }));
    act(() => form.enableSafes([]));
    view.rerender([DAI], true, new Map());
    expect(form.destination.walletAddress).toBeUndefined();
    expect(form.blockedReason).toBe("The Safe you chose was turned off. Choose where to send it.");
  });

  test("(c) the default wallet stays when the wallet lists its accounts in another order", () => {
    renderForm([DAI]);
    expect(form.destination.walletAddress).toBe(W1);
    connect(W2, W1);
    expect(form.destination.walletAddress).toBe(W1);
    expect(form.request?.destinationToken.walletAddress).toBe(W1);
  });
});

describe("what clears the form", () => {
  test("turning a Safe on or off clears it, but not during a run", () => {
    renderForm([DAI, LINK]);
    act(() => form.setAmount(getTokenId(DAI), "40"));
    act(() => getTabRuns().store.set({ runningId: "consolidation-1" }));
    act(() => form.enableSafes([SAFE]));
    expect(form.amounts[getTokenId(DAI)]).toBe("40");

    act(() => getTabRuns().store.set({ runningId: null }));
    expect(form.request).toBeNull();
    act(() => form.select([getTokenId(DAI)]));
    act(() => form.setAmount(getTokenId(DAI), "30"));
    act(() => form.enableSafes([]));
    expect(form.request).toBeNull();
  });

  test.each<[string, (on: boolean) => void]>([
    ["in this tab", (on) => getTabRuns().store.set({ runningId: on ? "consolidation-1" : null })],
    ["in another tab", (on) => getTabRuns().store.set({ elsewhereId: on ? "consolidation-1" : null })],
    [
      "that is starting",
      (on) => {
        const { store } = getTabRuns();
        store.busyId = on ? "consolidation-1" : null;
        store.set({ startingId: on ? "consolidation-1" : null });
      },
    ],
  ])("a wallet change during a run %s clears the form when it ends", (_, running) => {
    renderForm([DAI]);
    act(() => form.setAmount(getTokenId(DAI), "40"));
    act(() => running(true));
    connect(W1);
    expect(form.amounts[getTokenId(DAI)]).toBe("40");
    act(() => running(false));
    expect(form.request).toBeNull();
  });

  test("what is filled in after a wallet change during a run stays when the run ends", () => {
    renderForm([DAI, LINK]);
    act(() => form.setAmount(getTokenId(DAI), "40"));
    act(() => getTabRuns().store.set({ runningId: "consolidation-1" }));
    connect(W1);
    act(() => form.select([getTokenId(LINK)]));
    act(() => form.setAmount(getTokenId(LINK), "5"));
    act(() => getTabRuns().store.set({ runningId: null }));
    expect(form.amounts).toEqual({ [getTokenId(LINK)]: "5" });
    expect(amounts()).toEqual(["cccc 5000000"]);
  });

  test("a wallet change that is undone during the run leaves the form", () => {
    renderForm([DAI]);
    act(() => form.setAmount(getTokenId(DAI), "40"));
    act(() => getTabRuns().store.set({ runningId: "consolidation-1" }));
    connect(W1);
    connect(W1, W2);
    act(() => getTabRuns().store.set({ runningId: null }));
    expect(form.amounts[getTokenId(DAI)]).toBe("40");
  });
});

describe("small things", () => {
  test("a comma: say to use a dot", () => {
    renderForm([DAI]);
    act(() => form.setAmount(getTokenId(DAI), "1,5"));
    expect(form.amountError(getTokenId(DAI))).toBe("Use a dot for decimals, like 1.5");
  });

  test("the Railgun beta box resets when the destination stops being 0zk", () => {
    renderForm([DAI]);
    act(() => form.setDestination({ walletAddress: ZK, chainId: ARBITRUM, tokenInfo: undefined }));
    act(() => form.setBetaAccepted(true));
    act(() => form.setDestination({ ...form.destination, walletAddress: W2 }));
    expect(form.betaAccepted).toBe(false);
  });

  test("blockedReason says what Review waits for, first the amounts", () => {
    renderForm([DAI]);
    expect(form.blockedReason).toBeNull();
    act(() => form.setDestination({ walletAddress: ZK, chainId: undefined, tokenInfo: undefined }));
    expect(form.blockedReason).toBe("Choose a chain and a token.");
    act(() => form.setDestination({ ...form.destination, chainId: ARBITRUM }));
    expect(form.blockedReason).toBe("Confirm the Railgun beta notice.");
    act(() => form.setAmount(getTokenId(DAI), ""));
    expect(form.blockedReason).toBe("Enter an amount to send.");
    expect(form.amountReason).toBe("Enter an amount to send.");
    act(() => form.setAmount(getTokenId(DAI), "x"));
    expect(form.blockedReason).toBe("Fix the amounts marked in red.");
    expect(form.amountReason).toBe("Fix the amounts marked in red.");
  });

  test("a late answer for an address merges only the address", () => {
    renderForm([DAI]);
    act(() => form.setDestination({ ...form.destination, chainId: ARBITRUM, tokenInfo: undefined }));
    act(() => form.setDestination((current) => ({ ...current, walletAddress: W2 })));
    expect(form.destination).toMatchObject({ walletAddress: W2, chainId: ARBITRUM });
  });
});

describe("a destination chosen as a Safe stays a Safe", () => {
  const S = "0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe" as Address;
  const loaded = (): AccountsMap => new Map([safeAccount(S, { [GNOSIS]: true })]);
  const chooseSafeOnGnosis = () => {
    localStorage.setItem("octocash:enabled-safes", JSON.stringify([S.toLowerCase()]));
    const view = renderForm([DAI], { accounts: loaded() });
    act(() => form.setDestination({ walletAddress: S, chainId: GNOSIS, tokenInfo: undefined }));
    expect(form.request?.form?.isToSafe).toBe(true);
    return view;
  };

  test("while it loads: the fields stay, no request, and Review waits for it", () => {
    const view = chooseSafeOnGnosis();
    // As after "Back" from the review, or a wallet change: the Safe is probed again.
    view.rerender([DAI], true, new Map(), checks("loading"));
    expect(form.destination).toMatchObject({ walletAddress: S, chainId: GNOSIS });
    expect(form.isSafeLoading).toBe(true);
    expect(form.request).toBeNull();
    expect(form.blockedReason).toBe("Loading your Safe…");
    expect(form.destinationNote).toBeNull();

    view.rerender([DAI], true, loaded(), checks("read"));
    expect(form.isSafeLoading).toBe(false);
    expect(form.request?.destinationToken.walletAddress.toLowerCase()).toBe(S.toLowerCase());
    expect(form.request?.destinationToken.chainId).toBe(GNOSIS);
    expect(form.request?.form?.isToSafe).toBe(true);
  });

  test("an enabled Safe typed in while it loads is waited for too", () => {
    localStorage.setItem("octocash:enabled-safes", JSON.stringify([S.toLowerCase()]));
    renderForm([DAI], { accounts: new Map(), safeChecks: checks("loading") });
    act(() => form.setDestination({ walletAddress: S, chainId: GNOSIS, tokenInfo: undefined }));
    expect(form.request).toBeNull();
    expect(form.blockedReason).toBe("Loading your Safe…");
  });

  test("a failed probe empties Send to, with a reason on that field, and it stays empty", () => {
    const view = chooseSafeOnGnosis();
    view.rerender([DAI], true, new Map(), checks("unread"));
    expect(form.destination.walletAddress).toBeUndefined();
    expect(form.request).toBeNull();
    const reason = "Your Safe couldn't be loaded. Choose where to send it.";
    expect(form.blockedReason).toBe(reason);
    expect(form.destinationNote).toEqual({ field: "wallet", message: reason });

    view.rerender([DAI], true, loaded(), checks("read"));
    expect(form.destination.walletAddress).toBeUndefined();
  });

  test("a Safe that lost control of every chain empties Send to, with a reason", () => {
    const view = chooseSafeOnGnosis();
    // useSpendableAccounts leaves out a Safe without a controlled deployment.
    view.rerender([DAI], true, new Map(), checks("read"));
    expect(form.destination.walletAddress).toBeUndefined();
    expect(form.request).toBeNull();
    expect(form.blockedReason).toBe("You no longer control the Safe you chose on any chain. Choose where to send it.");
    expect(form.destinationNote?.field).toBe("wallet");
  });

  test("an emptied chain is named as the field it emptied", () => {
    const view = chooseSafeOnGnosis();
    view.rerender([DAI], true, new Map([safeAccount(S, { [GNOSIS]: false, [BASE]: true })]));
    expect(form.destinationNote).toEqual({
      field: "chain",
      message: "Gnosis can't receive these tokens any more. Choose another chain.",
    });
  });
});

describe("a network of a Safe that couldn't be checked", () => {
  const S = "0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe" as Address;
  const UNCHECKED = "We couldn't check your Safe on Gnosis. Try again, or choose another chain.";
  const inSafe = token("ffff", 5_000_000n, 6, S);

  test("the chosen chain stays, with the reason, and planning is blocked until it is checked", () => {
    localStorage.setItem("octocash:enabled-safes", JSON.stringify([S]));
    const both: AccountsMap = new Map([safeAccount(S, { [GNOSIS]: true, [BASE]: true })]);
    const view = renderForm([DAI], { accounts: both });
    act(() => form.setDestination({ walletAddress: S, chainId: GNOSIS, tokenInfo: undefined }));
    const chosen = form.destination;
    expect(form.request).not.toBeNull();

    const onlyBase: AccountsMap = new Map([safeAccount(S, { [BASE]: true })]);
    view.rerender([DAI], true, onlyBase, checks("read", [GNOSIS]));
    expect(form.destination).toEqual(chosen);
    expect(form.request).toBeNull();
    expect(form.blockedReason).toBe(UNCHECKED);
    expect(form.destinationNote).toEqual({ field: "chain", message: UNCHECKED });

    view.rerender([DAI], true, both, checks("read"));
    expect(form.destination).toEqual(chosen);
    expect(form.request).not.toBeNull();
    expect(form.destinationNote).toBeNull();
  });

  test("read, and not controlled there any more: that is still said, and the chain is emptied", () => {
    localStorage.setItem("octocash:enabled-safes", JSON.stringify([S]));
    const view = renderForm([DAI], { accounts: new Map([safeAccount(S, { [GNOSIS]: true, [BASE]: true })]) });
    act(() => form.setDestination({ walletAddress: S, chainId: GNOSIS, tokenInfo: undefined }));
    view.rerender([DAI], true, new Map([safeAccount(S, { [BASE]: true })]), checks("read", [1]));
    expect(form.destination.chainId).toBeUndefined();
    expect(form.blockedReason).toBe("Gnosis can't receive these tokens any more. Choose another chain.");
  });

  test("tokens of a Safe that show from an earlier check can't be planned with", () => {
    const all = new Map([safeAccount(S, { [inSafe.chainId]: true, [GNOSIS]: true })]);
    const view = renderForm([inSafe], { accounts: all, scope: { kind: "safe", safe: S } });
    act(() => form.setDestination({ walletAddress: W1, chainId: GNOSIS, tokenInfo: undefined }));
    expect(form.request).not.toBeNull();
    const unchecked = checks("read", [inSafe.chainId]);
    view.rerender([inSafe], true, new Map([safeAccount(S, { [GNOSIS]: true })]), unchecked);
    expect(form.request).toBeNull();
    expect(form.blockedReason).toMatch(
      /^We couldn't check your Safe on .+\. Try again, or leave out its tokens there\.$/,
    );
    expect(form.destination.chainId).toBe(GNOSIS);
  });
});
