import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { type Address, formatUnits, getAddress, parseUnits, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RunProvider } from "~/context/run-provider";
import { forgetTabRuns } from "~/context/tab-runs";
import { USDC } from "~/data/token-contracts";
import type { AccountsMap } from "~/lib/accounts";
import { feeReserve, paymentFee } from "~/lib/payment-picker";
import { ACCOUNTS, type RunScope } from "~/lib/run-scope";
import { getTokenId } from "~/lib/tokens";
import type { ConsolidationState, TokenAmount } from "~/lib/types";
import type { SafeCheck } from "./use-enabled-safe-accounts";
import {
  formatExactAmount,
  type PaymentFields,
  type PaymentForm,
  parsePaymentAmount,
  usePaymentForm,
  withPaymentRaised,
} from "./use-payment-form";

vi.mock("~/context/token-price-provider", () => ({
  usePriceMap: () => ({ priceFor: () => 1, isPending: () => false }),
  useRegisterPrices: () => {},
}));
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
const records = vi.hoisted(() => ({ list: [] as ConsolidationState[] }));
vi.mock("~/hooks/use-consolidation-records", () => ({
  useConsolidationRecords: () => ({ consolidations: records.list }),
}));
vi.mock("~/lib/payment-picker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/payment-picker")>()),
  feeReserve: vi.fn(),
  paymentFee: vi.fn(),
}));
const ens = vi.hoisted(() => ({ resolve: (_name: string): Promise<string | null> => Promise.resolve(null) }));
vi.mock("~/lib/public-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/public-client")>()),
  getPublicClient: () => ({ getEnsAddress: vi.fn(({ name }: { name: string }) => ens.resolve(name)) }),
}));

const W1 = "0x1111111111111111111111111111111111111111" as Address;
const W2 = "0x2222222222222222222222222222222222222222" as Address;
const SAFE = getAddress("0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe");
const R = getAddress("0x9e21c4d7a03b58fe6612da97c0b3f845e1a6b7d4");
const A = getAddress("0xd8da6bf26964af9d7eed9e03e53415d37aa96045");
const B = getAddress("0x7a3f51c9b2e84d06f19a8bc35de27640fa91c8e2");
const BASE = 8453;
const POLYGON = 137;
const OPTIMISM = 10;
const ARBITRUM = 42161;
const MAINNET = 1;

/** USD price per token address. */
const prices = new Map<string, number>();
let next = 0;
function token(
  symbol: string,
  chainId: number,
  amount: string,
  {
    wallet = W1,
    decimals = 6,
    price = 1,
    address,
  }: { wallet?: Address; decimals?: number; price?: number; address?: Address } = {},
): TokenAmount {
  const tokenAddress = address ?? (`0x${(++next).toString(16).padStart(40, "c")}` as Address);
  prices.set(`${chainId}:${tokenAddress.toLowerCase()}`, price);
  return {
    symbol,
    name: symbol,
    chainId,
    walletAddress: wallet,
    token: tokenAddress,
    amount: parseUnits(amount, decimals),
    decimals,
  };
}
const usdc = (chainId: number, amount: string, wallet: Address = W1) =>
  token("USDC", chainId, amount, { wallet, address: USDC[chainId] });
const eth = (chainId: number, amount: string, wallet: Address = W1) =>
  token("ETH", chainId, amount, { wallet, decimals: 18, price: 2000, address: zeroAddress });
const usdOf = (t: TokenAmount) => {
  const price = prices.get(`${t.chainId}:${t.token.toLowerCase()}`);
  return price === undefined ? undefined : Number(formatUnits(t.amount, t.decimals)) * price;
};

let form: PaymentForm;
let client: QueryClient;
function Probe({
  scope,
  tokens,
  safeChecks,
  connected,
  accounts,
}: {
  scope: RunScope;
  tokens: TokenAmount[];
  safeChecks?: ReadonlyMap<string, SafeCheck>;
  connected: Address[];
  accounts?: AccountsMap;
}) {
  form = usePaymentForm({ scope, tokens, connected, accounts, safeChecks, usdOf });
  return null;
}
function renderForm(
  tokens: TokenAmount[],
  {
    connected = [W1, W2],
    accounts,
    safeChecks,
    scope = ACCOUNTS,
    chainId = BASE,
  }: {
    connected?: Address[];
    accounts?: AccountsMap;
    safeChecks?: ReadonlyMap<string, SafeCheck>;
    scope?: RunScope;
    /** The chain that is chosen; null leaves the form as it starts. */
    chainId?: number | null;
  } = {},
) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (list: TokenAmount[]) => (
    <QueryClientProvider client={client}>
      <RunProvider>
        <Probe scope={scope} safeChecks={safeChecks} tokens={list} connected={connected} accounts={accounts} />
      </RunProvider>
    </QueryClientProvider>
  );
  const view = render(ui(tokens));
  if (chainId !== null) set({ chainId });
  return { rerender: (list: TokenAmount[] = tokens) => view.rerender(ui(list)) };
}
const set = (patch: Partial<PaymentFields>) => act(() => form.set(patch));
const amountOf = (t: TokenAmount) => form.pick.amounts.get(getTokenId(t));
const usdcUnits = (n: string) => parseUnits(n, 6);

let reserve: Record<number, bigint>;
/** What sending a native payment costs, per chain. */
let sendFee: Record<number, bigint>;

beforeEach(() => {
  wallets.connected = [W1, W2];
  records.list = [];
  prices.clear();
  reserve = {};
  sendFee = {};
  vi.mocked(feeReserve)
    .mockReset()
    .mockImplementation(async (chainId) => reserve[chainId] ?? 0n);
  vi.mocked(paymentFee)
    .mockReset()
    .mockImplementation(async (chainId) => sendFee[chainId] ?? 0n);
  ens.resolve = () => Promise.resolve(null);
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  forgetTabRuns();
  vi.useRealTimers();
});

describe("the fields", () => {
  test("it starts with USDC on Ethereum", () => {
    renderForm([usdc(BASE, "1000")], { chainId: null });
    expect(form.fields).toMatchObject({ chainId: MAINNET, token: { address: USDC[MAINNET], symbol: "USDC" } });
  });

  test.each<[string, Partial<PaymentFields>, (f: PaymentForm) => string | null | undefined, string]>([
    [
      "zero address",
      { recipient: zeroAddress },
      (f) => f.recipientNote?.text,
      "This is the zero address. Anything sent there is lost.",
    ],
    [
      "the token's own contract",
      { recipient: USDC[BASE] },
      (f) => f.recipientNote?.text,
      "This is the USDC contract, not a wallet. Anything sent there is lost.",
    ],
    [
      "0zk address",
      {
        recipient:
          "0zk1qyk9nn28x0u3rwn5pknglda68wrn7gw6anjw8gg94mcj6eq5u48tlrv7j6fe3z53lama02nutwtcqc979wnce0qwly4y7w4rls5cq040g7z8eagshxrw5ajy990",
      },
      (f) => f.recipientNote?.text,
      "Payments to a Railgun address aren't available yet.",
    ],
    ["7 decimals for USDC", { amount: "1.0000001" }, (f) => f.amountError, "USDC has at most 6 decimals"],
    ["0", { amount: "0" }, (f) => f.amountError, "Enter an amount above 0"],
  ])("%s gives an error and no request", (_, patch, errorOf, error) => {
    renderForm([usdc(BASE, "1000")]);
    set({ recipient: R, amount: "100" });
    expect(form.request).not.toBeNull();
    set(patch);
    expect(errorOf(form)).toBe(error);
    if (patch.recipient) expect(form.recipientNote?.kind).toBe("error");
    expect(form.request).toBeNull();
  });

  test("notes: 'This is one of your own wallets.', 'You last sent here on Dec 10.', 'You haven't sent to this address before. Check every character.'", () => {
    records.list = [paid(R, new Date(new Date().getFullYear(), 11, 10, 12).getTime())];
    renderForm([usdc(BASE, "1000")]);
    set({ recipient: W2 });
    expect(form.recipientNote).toEqual({ kind: "own", text: "This is one of your own wallets." });
    set({ recipient: R });
    expect(form.recipientNote).toEqual({ kind: "paid-before", text: "You last sent here on Dec 10." });
    set({ recipient: A });
    expect(form.recipientNote).toEqual({
      kind: "new",
      text: "You haven't sent to this address before. Check every character.",
    });
  });

  test("only payments that were paid count as sent before", () => {
    const at = Date.now();
    records.list = [
      paid(R, at, "not-sent"),
      paid(R, at, null),
      {
        ...paid(R, at),
        kind: "consolidation",
        payment: undefined,
        destinationToken: { ...paid(R, at).destinationToken, walletAddress: R },
      },
    ];
    const view = renderForm([usdc(BASE, "1000")]);
    set({ recipient: R });
    expect(form.recipientNote?.kind).toBe("new");
    records.list = [...records.list, paid(R, at)];
    view.rerender();
    expect(form.recipientNote?.kind).toBe("paid-before");
  });

  test("ENS: the request has the resolved address; a later change of the name doesn't alter it", async () => {
    ens.resolve = async (name) => (name === "alice.eth" ? A : null);
    const view = renderForm([usdc(BASE, "1000")]);
    set({ recipient: "alice.eth", amount: "100" });
    await waitFor(() => expect(form.request).not.toBeNull());
    expect(form.request?.payment).toMatchObject({ recipient: A, amount: usdcUnits("100"), recipientName: "alice.eth" });
    let reviewed: Awaited<ReturnType<PaymentForm["review"]>> = null;
    await act(async () => {
      reviewed = await form.review();
    });
    expect(reviewed).toMatchObject({ kind: "payment", payment: { recipient: A } });

    // The name now points elsewhere: what was shown is still what is paid.
    ens.resolve = async () => B;
    view.rerender();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(form.request?.payment?.recipient).toBe(A);
    expect(reviewed).toMatchObject({ payment: { recipient: A } });
  });

  test("no request while a name is still resolving", async () => {
    ens.resolve = () => new Promise(() => {});
    renderForm([usdc(BASE, "1000")]);
    set({ recipient: "alice.eth", amount: "100" });
    expect(form.isResolving).toBe(true);
    expect(form.request).toBeNull();
    expect(form.blockedReason).toBe("Looking up alice.eth…");
    let reviewed: unknown = "not called";
    await act(async () => {
      reviewed = await form.review();
    });
    expect(reviewed).toBeNull();
  });
});

describe("adjusting", () => {
  test("moving a slider locks it; release frees it; 'Pick for me' frees all", () => {
    const pol = usdc(POLYGON, "1000");
    const usdt = token("USDT", OPTIMISM, "1000");
    renderForm([pol, usdt]);
    set({ recipient: R, amount: "1500" });
    expect(amountOf(pol)).toBe(usdcUnits("1000"));
    const before = amountOf(usdt) ?? 0n;

    act(() => form.setAmountOf(getTokenId(pol), usdcUnits("600")));
    expect(form.locked.has(getTokenId(pol))).toBe(true);
    expect(amountOf(pol)).toBe(usdcUnits("600"));
    expect(amountOf(usdt)).toBeGreaterThan(before);

    act(() => form.release(getTokenId(pol)));
    expect(form.locked.size).toBe(0);
    expect(amountOf(pol)).toBe(usdcUnits("1000"));
    expect(amountOf(usdt)).toBe(before);

    act(() => form.setAmountOf(getTokenId(pol), usdcUnits("600")));
    act(() => form.setAmountOf(getTokenId(usdt), usdcUnits("950")));
    expect(form.locked.size).toBe(2);
    act(() => form.reset());
    expect(form.locked.size).toBe(0);
    expect(form.isAdjusted).toBe(false);
    expect(amountOf(pol)).toBe(usdcUnits("1000"));
    expect(amountOf(usdt)).toBe(before);
  });

  test("sliders snap at 98.5% to full and at 1.5% to zero", () => {
    const pol = usdc(POLYGON, "1000");
    renderForm([pol, token("USDT", OPTIMISM, "10000")]);
    set({ recipient: R, amount: "5000" });
    const id = getTokenId(pol);
    act(() => form.setAmountOf(id, usdcUnits("984"), { snap: true }));
    expect(amountOf(pol)).toBe(usdcUnits("984"));
    act(() => form.setAmountOf(id, usdcUnits("985"), { snap: true }));
    expect(amountOf(pol)).toBe(usdcUnits("1000"));
    act(() => form.setAmountOf(id, usdcUnits("16"), { snap: true }));
    expect(amountOf(pol)).toBe(usdcUnits("16"));
    act(() => form.setAmountOf(id, usdcUnits("15"), { snap: true }));
    // Zero takes the token out.
    expect(form.pick.amounts.has(id)).toBe(false);
  });

  test("a typed amount or a lock never snaps: 1% stays 1%, 99% stays 99%", () => {
    const pol = usdc(POLYGON, "10000");
    renderForm([pol, token("USDT", OPTIMISM, "50000")]);
    set({ recipient: R, amount: "30000" });
    const id = getTokenId(pol);
    act(() => form.setAmountOf(id, usdcUnits("100")));
    expect(amountOf(pol)).toBe(usdcUnits("100"));
    act(() => form.setAmountOf(id, usdcUnits("9900")));
    expect(amountOf(pol)).toBe(usdcUnits("9900"));
  });

  test("locking a small pick keeps it", () => {
    const inPlace = usdc(BASE, "1000");
    const pol = usdc(POLYGON, "10000");
    renderForm([inPlace, pol]);
    set({ recipient: R, amount: "1010" });
    const small = amountOf(pol) ?? 0n;
    expect(small).toBeGreaterThan(0n);
    expect(small * 1000n).toBeLessThan(pol.amount * 15n);
    // The lock button sets the amount it shows.
    act(() => form.setAmountOf(getTokenId(pol), small));
    expect(form.locked.has(getTokenId(pol))).toBe(true);
    expect(amountOf(pol)).toBe(small);
  });

  test("a slider stops where the payment is covered", () => {
    const pol = usdc(POLYGON, "1000");
    const usdt = token("USDT", OPTIMISM, "1000");
    renderForm([pol, usdt]);
    set({ recipient: R, amount: "500" });
    act(() => form.setAmountOf(getTokenId(usdt), usdcUnits("400")));
    act(() => form.setAmountOf(getTokenId(pol), usdcUnits("900")));
    // 400 USDT covers 396.039603; the rest, 103.960397, needs 105.000001 USDC with the margin.
    expect(amountOf(pol)).toBe(105_000_001n);
    expect(form.pick.missing).toBe(0n);
  });

  test("ticking a card replaces the most expensive pick; unticking removes it", () => {
    const inPlace = usdc(BASE, "500");
    const pol = usdc(POLYGON, "300");
    const usdt = token("USDT", OPTIMISM, "640");
    const dai = token("DAI", POLYGON, "512");
    renderForm([inPlace, pol, usdt, dai, token("ARB", ARBITRUM, "620", { price: 0.42 })]);
    set({ recipient: R, amount: "1000" });
    expect([...form.pick.amounts.keys()].sort()).toEqual([inPlace, pol, usdt].map(getTokenId).sort());

    act(() => form.toggle(getTokenId(dai)));
    expect([...form.pick.amounts.keys()].sort()).toEqual([inPlace, pol, dai].map(getTokenId).sort());
    expect(form.pick.missing).toBe(0n);

    act(() => form.toggle(getTokenId(dai)));
    expect(form.pick.amounts.has(getTokenId(dai))).toBe(false);
    expect(form.pick.amounts.has(getTokenId(usdt))).toBe(false);
    expect(form.pick.missing).toBe(0n);
  });

  test("a token the app adds after a change is marked as added", () => {
    const pol = usdc(POLYGON, "1000");
    const usdt = token("USDT", OPTIMISM, "1000");
    renderForm([pol, usdt]);
    set({ recipient: R, amount: "900" });
    expect(form.pick.amounts.has(getTokenId(usdt))).toBe(false);
    act(() => form.setAmountOf(getTokenId(pol), usdcUnits("500")));
    expect([...form.added]).toEqual([getTokenId(usdt)]);
  });
});

describe("the amount", () => {
  const USDC_BASE = { address: USDC[BASE], decimals: 6, symbol: "USDC" };
  test.each([
    ["1,500", null, "Use a dot for decimals, like 1.5"],
    ["1,5", null, "Use a dot for decimals, like 1.5"],
    ["1,500.00", 1_500_000_000n, null],
    ["2,000.", 2_000_000_000n, null],
    ["1,234,567", 1_234_567_000_000n, null],
    ["1500", 1_500_000_000n, null],
  ])("%s reads as %s", (text, raw, error) => {
    expect(parsePaymentAmount(text, USDC_BASE)).toEqual({ raw, error });
  });

  test("the exact amount is written out with every decimal: 0.0123456 ETH, 2,000.00 USDC", () => {
    expect(formatExactAmount(12_345_600_000_000_000n, 18)).toBe("0.0123456");
    expect(formatExactAmount(2_000_000_000n, 6)).toBe("2,000.00");
    expect(formatExactAmount(1_234_567n, 6)).toBe("1.234567");
    expect(formatExactAmount(5n, 0)).toBe("5");
  });

  test("written out again, the amount is the same: a raised pick stays", () => {
    renderForm([usdc(POLYGON, "5000")]);
    set({ recipient: R, amount: "1000" });
    act(() => form.raiseBy(usdcUnits("3.20")));
    const raised = form.pick.amounts.values().next().value;
    set({ amount: "1,000.00" });
    expect(form.pick.amounts.values().next().value).toBe(raised);
  });
});

describe("what the app can't do", () => {
  test("short: 'You need 12.40 USDC more.'; impossible: 'You can send up to about 4,100 USDC.'", () => {
    const six = [W1, W2, A, B, R, SAFE.replace("5afe", "6afe") as Address];
    const view = renderForm(
      six.map((w) => usdc(BASE, "197.52", w)),
      { connected: six },
    );
    set({ recipient: "0x000000000000000000000000000000000000dEaD", amount: "1000" });
    // At most five tokens by themselves: the sixth is in the list.
    expect(form.message).toBe("You need 12.40 USDC more.");
    expect(form.isShort).toBe(true);
    expect(form.request).toBeNull();

    view.rerender([usdc(BASE, "4100")]);
    set({ amount: "5000" });
    expect(form.message).toBe("You can send up to about 4,100 USDC.");
    expect(form.isShort).toBe(false);
    expect(form.request).toBeNull();
  });

  test('recipient is the only wallet: "Choose a different recipient. This is already your wallet."', () => {
    renderForm([usdc(BASE, "1000")], { connected: [W1] });
    set({ recipient: W1, amount: "100" });
    expect(form.message).toBe("Choose a different recipient. This is already your wallet.");
    expect(form.holding).toBeNull();
    expect(form.request).toBeNull();
  });

  test("Safes' tokens are never offered", () => {
    const accounts: AccountsMap = new Map([
      [
        SAFE.toLowerCase(),
        {
          kind: "safe",
          address: SAFE,
          ownerAddress: W1,
          deployments: {
            [BASE]: { chainId: BASE, owners: [W1], threshold: 1, nonce: 0, version: "1.4.1", controlled: true },
          },
          fetchedAt: 0,
        },
      ],
    ]);
    const inSafe = usdc(BASE, "5000", SAFE);
    const own = usdc(POLYGON, "2000");
    renderForm([inSafe, own], { connected: [W1, SAFE], accounts });
    set({ recipient: R, amount: "1000" });
    expect(form.candidates.has(getTokenId(inSafe))).toBe(false);
    expect([...form.pick.amounts.keys()]).toEqual([getTokenId(own)]);
    expect(form.holding).toBe(W1);
    expect(form.request?.sourceTokens.map((t) => t.walletAddress)).toEqual([W1]);
    expect(form.request?.destinationToken.walletAddress).toBe(W1);
  });
});

describe("from a Safe", () => {
  const ANOTHER = getAddress("0xb000000000000000000000000000000000000002");
  const IN_SAFE: RunScope = { kind: "safe", safe: SAFE };
  const safeOn = (address: Address, chainIds: number[], threshold = 2, notYours: number[] = []) =>
    [
      address.toLowerCase(),
      {
        kind: "safe" as const,
        address,
        ownerAddress: W1,
        deployments: Object.fromEntries(
          [...chainIds, ...notYours].map((chainId) => [
            chainId,
            {
              chainId,
              owners: [W1, A, B],
              threshold,
              nonce: 0,
              version: "1.4.1",
              controlled: chainIds.includes(chainId),
            },
          ]),
        ),
        fetchedAt: 0,
      },
    ] as const;
  const mapOf = (...safes: ReturnType<typeof safeOn>[]): AccountsMap => new Map(safes);

  test("only its own tokens pay, only where it is controlled, and it gathers the money itself", () => {
    const held = usdc(POLYGON, "2000", SAFE);
    const notControlled = usdc(ARBITRUM, "9000", SAFE);
    const mine = usdc(BASE, "5000");
    const other = usdc(BASE, "5000", ANOTHER);
    renderForm([mine, other, notControlled, held], {
      scope: IN_SAFE,
      accounts: mapOf(safeOn(SAFE, [BASE, POLYGON], 2, [ARBITRUM]), safeOn(ANOTHER, [BASE])),
    });
    set({ recipient: R, amount: "1000" });
    expect([...form.candidates.keys()]).toEqual([getTokenId(held)]);
    expect(form.holding).toBe(SAFE);
    expect(form.request?.scope).toEqual(IN_SAFE);
    expect(form.request?.sourceTokens.map((t) => t.walletAddress)).toEqual([SAFE]);
    expect(form.request?.destinationToken).toMatchObject({ walletAddress: SAFE, chainId: BASE });
  });

  test("it starts on a network of the Safe, and can't send on another one", () => {
    const held = usdc(POLYGON, "2000", SAFE);
    const accounts = mapOf(safeOn(SAFE, [POLYGON, ARBITRUM], 2, [BASE]));
    renderForm([held], { scope: IN_SAFE, accounts, chainId: null });
    expect(form.fields.chainId).toBe(POLYGON);
    expect([...form.chainIds].sort((a, b) => a - b)).toEqual([POLYGON, ARBITRUM]);
    set({ recipient: R, chainId: BASE });
    set({ amount: "100" });
    expect(form.request).toBeNull();
    // It is there, but with other owners.
    expect(form.message).toBe("You can't sign for this Safe on Base. Choose another chain.");
  });

  test("a network that couldn't be checked says that, and not that the Safe isn't there", () => {
    const held = usdc(POLYGON, "2000", SAFE);
    renderForm([held], {
      scope: IN_SAFE,
      accounts: mapOf(safeOn(SAFE, [POLYGON])),
      safeChecks: new Map([[SAFE.toLowerCase(), { status: "read" as const, failedChainIds: [BASE] }]]),
    });
    set({ recipient: R, amount: "100", chainId: BASE });
    set({ amount: "100" });
    expect(form.request).toBeNull();
    expect(form.message).toBe("We couldn't check this Safe on Base. Try again, or choose another chain.");
  });

  test("paying the Safe itself is refused", () => {
    renderForm([usdc(BASE, "2000", SAFE)], { scope: IN_SAFE, accounts: mapOf(safeOn(SAFE, [BASE])) });
    set({ recipient: SAFE, amount: "100" });
    expect(form.message).toBe("Choose a different recipient. The money is already in this Safe.");
    expect(form.request).toBeNull();
  });

  test("its owner pays the fees: all of its native coin can pay, and no fee comes on top", () => {
    const coin = eth(BASE, "1", SAFE);
    sendFee = { [BASE]: parseUnits("0.01", 18) };
    reserve = { [BASE]: parseUnits("0.05", 18) };
    renderForm([coin], { scope: IN_SAFE, accounts: mapOf(safeOn(SAFE, [BASE])) });
    set({ recipient: R, token: { address: zeroAddress, decimals: 18, symbol: "ETH" } });
    set({ amount: "1" });
    expect(amountOf(coin)).toBe(parseUnits("1", 18));
    expect(form.request).not.toBeNull();
    expect(feeReserve).not.toHaveBeenCalled();
    expect(paymentFee).not.toHaveBeenCalled();
  });

  test("several owners: tokens on the payment's network rank before USDC on other networks", () => {
    const near = token("DAI", BASE, "3000", { wallet: SAFE });
    const far = usdc(POLYGON, "3000", SAFE);
    const view = { scope: IN_SAFE, accounts: mapOf(safeOn(SAFE, [BASE, POLYGON])) };
    renderForm([far, near], view);
    set({ recipient: R, amount: "1000" });
    // With the 1% margin of a token that is swapped.
    expect([...form.pick.amounts]).toEqual([[getTokenId(near), parseUnits("1010", 6)]]);
    cleanup();
    forgetTabRuns();

    renderForm([far, near], { ...view, accounts: mapOf(safeOn(SAFE, [BASE, POLYGON], 1)) });
    set({ recipient: R, amount: "1000" });
    expect([...form.pick.amounts.keys()]).toEqual([getTokenId(far)]);
  });

  test("a ticked token still goes before what the app would pick on the payment's network", () => {
    const near = token("DAI", BASE, "3000", { wallet: SAFE });
    const far = usdc(POLYGON, "3000", SAFE);
    renderForm([far, near], { scope: IN_SAFE, accounts: mapOf(safeOn(SAFE, [BASE, POLYGON])) });
    set({ recipient: R });
    act(() => form.toggle(getTokenId(far)));
    set({ amount: "1000" });
    expect([...form.pick.amounts.keys()]).toEqual([getTokenId(far)]);
  });

  test("what is typed in a Safe isn't on the dashboard", () => {
    const held = usdc(BASE, "2000", SAFE);
    const accounts = mapOf(safeOn(SAFE, [BASE]));
    client = new QueryClient();
    const ui = (scope: RunScope) => (
      <QueryClientProvider client={client}>
        <RunProvider>
          <Probe scope={scope} tokens={[held]} connected={[W1]} accounts={accounts} />
        </RunProvider>
      </QueryClientProvider>
    );
    const view = render(ui(IN_SAFE));
    set({ recipient: R, amount: "100" });
    view.rerender(ui(ACCOUNTS));
    expect(form.fields).toMatchObject({ recipient: "", amount: "" });
    view.rerender(ui(IN_SAFE));
    expect(form.fields).toMatchObject({ recipient: R, amount: "100" });
  });
});

describe("a Safe of the person receives", () => {
  const accounts: AccountsMap = new Map([
    [
      SAFE.toLowerCase(),
      {
        kind: "safe",
        address: SAFE,
        ownerAddress: W1,
        deployments: {
          [BASE]: { chainId: BASE, owners: [W1], threshold: 1, nonce: 0, version: "1.4.1", controlled: true },
        },
        fetchedAt: 0,
      },
    ],
  ]);

  test("only on the networks where that Safe is theirs", () => {
    renderForm([usdc(BASE, "1000")], { accounts });
    set({ recipient: SAFE, amount: "100" });
    expect(form.recipientNote).toEqual({ kind: "own", text: "This is one of your Safes." });
    expect(form.chainIds).toEqual([BASE]);
    expect(form.request).not.toBeNull();
    set({ chainId: ARBITRUM });
    expect(form.request).toBeNull();
    expect(form.message).toBe("That Safe isn't on Arbitrum One. Choose another chain.");
  });

  test.each<[SafeCheck["status"], string]>([
    ["loading", "Checking that Safe…"],
    ["unread", "We couldn't check that Safe. Try again later."],
  ])("one that is %s isn't paid as if it were any address", (status, text) => {
    renderForm([usdc(BASE, "1000")], {
      safeChecks: new Map([[SAFE.toLowerCase(), { status, failedChainIds: [] }]]),
    });
    set({ recipient: SAFE, amount: "100" });
    expect(form.message).toBe(text);
    expect(form.request).toBeNull();
  });
});

describe("fees", () => {
  /** 500 USDC locked on Polygon, ETH on Arbitrum that runs out, USDC on Ethereum for the rest. */
  const setup = () => {
    const pol = usdc(POLYGON, "1000");
    const coin = eth(ARBITRUM, "0.5");
    const onMainnet = usdc(MAINNET, "5000");
    reserve = { [ARBITRUM]: parseUnits("0.01", 18) };
    return { pol, coin, onMainnet, tokens: [pol, coin, onMainnet] };
  };

  test("fees rise while the form is open: the pick changes, locked tokens don't", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { pol, coin, onMainnet, tokens } = setup();
    renderForm(tokens);
    set({ recipient: R, amount: "2000" });
    await waitFor(() => expect(amountOf(coin)).toBe(parseUnits("0.49", 18)));
    act(() => form.setAmountOf(getTokenId(pol), usdcUnits("500")));
    const before = amountOf(onMainnet) ?? 0n;

    reserve = { [ARBITRUM]: parseUnits("0.1", 18) };
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await waitFor(() => expect(amountOf(coin)).toBe(parseUnits("0.4", 18)));
    expect(amountOf(onMainnet)).toBeGreaterThan(before);
    expect(amountOf(pol)).toBe(usdcUnits("500"));
  });

  test("Review reads the fees again before it builds the request", async () => {
    const { coin, tokens } = setup();
    renderForm(tokens);
    set({ recipient: R, amount: "2000" });
    await waitFor(() => expect(amountOf(coin)).toBe(parseUnits("0.49", 18)));
    const calls = vi.mocked(feeReserve).mock.calls.length;

    reserve = { [ARBITRUM]: parseUnits("0.1", 18) };
    let reviewed: Awaited<ReturnType<PaymentForm["review"]>> = null;
    await act(async () => {
      reviewed = await form.review();
    });
    expect(vi.mocked(feeReserve).mock.calls.length).toBeGreaterThan(calls);
    const sources = (reviewed as Awaited<ReturnType<PaymentForm["review"]>>)?.sourceTokens ?? [];
    expect(sources.find((t) => t.chainId === ARBITRUM)?.amount).toBe(parseUnits("0.4", 18));
  });
});

describe("paying in a native coin", () => {
  const ETH_BASE = { address: zeroAddress, decimals: 18, symbol: "ETH" };
  const FEE = parseUnits("0.00002", 18);

  test("pay ETH from ETH in place: the pick gathers the fee for sending it too, and review has no shortfall", async () => {
    reserve = { [BASE]: parseUnits("0.01", 18) };
    sendFee = { [BASE]: FEE };
    const coin = eth(BASE, "1.1");
    renderForm([coin]);
    set({ recipient: R, amount: "1", token: ETH_BASE });

    await waitFor(() => expect(form.request).not.toBeNull());
    expect(form.request?.payment?.amount).toBe(parseUnits("1", 18));
    expect(form.request?.sourceTokens).toEqual([expect.objectContaining({ amount: parseUnits("1", 18) + FEE })]);
    expect(form.staysEstimate).toBe(0n);

    let reviewed: Awaited<ReturnType<PaymentForm["review"]>> = null;
    await act(async () => {
      reviewed = await form.review();
    });
    expect(vi.mocked(paymentFee)).toHaveBeenCalledWith(BASE);
    expect((reviewed as Awaited<ReturnType<PaymentForm["review"]>>)?.sourceTokens).toEqual([
      expect.objectContaining({ amount: parseUnits("1", 18) + FEE }),
    ]);
  });

  test("the most that can be sent leaves the fee", async () => {
    reserve = { [BASE]: parseUnits("0.01", 18) };
    sendFee = { [BASE]: FEE };
    renderForm([eth(BASE, "1.1")]);
    set({ recipient: R, amount: "2", token: ETH_BASE });
    // 1.09 spendable, less the fee
    await waitFor(() => expect(form.message).toBe("You can send up to about 1.08 ETH."));
  });

  test("while the fee isn't known there is no request: 'Checking network fees…'", async () => {
    reserve = { [BASE]: parseUnits("0.01", 18) };
    vi.mocked(paymentFee).mockImplementation(() => new Promise(() => {}));
    renderForm([eth(BASE, "1.1")]);
    set({ recipient: R, amount: "1", token: ETH_BASE });
    await waitFor(() => expect(form.pick.amounts.size).toBeGreaterThan(0));

    expect(form.request).toBeNull();
    expect(form.blockedReason).toBe("Checking network fees…");
    expect(form.message).toBeNull();
    let reviewed: Awaited<ReturnType<PaymentForm["review"]>> | "not yet" = "not yet";
    void form.review().then((r) => {
      reviewed = r;
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(reviewed).toBe("not yet");
  });

  test("a token payment needs no fee on top", () => {
    renderForm([usdc(BASE, "2500")]);
    set({ recipient: R, amount: "2000" });
    expect(form.request?.sourceTokens.map((t) => t.amount)).toEqual([usdcUnits("2000")]);
    expect(vi.mocked(paymentFee)).not.toHaveBeenCalled();
  });
});

describe("the request", () => {
  test("pays the exact amount from the holding wallet, with the picked tokens as sources", () => {
    const inPlace = usdc(BASE, "1250.42", W1);
    const pol = usdc(POLYGON, "318.07", W2);
    renderForm([inPlace, pol, token("USDT", OPTIMISM, "640")]);
    set({ recipient: R, amount: "2,000.00" });
    expect(form.holding).toBe(W1);
    expect(form.request).toMatchObject({
      kind: "payment",
      scope: { kind: "accounts" },
      destinationToken: { token: USDC[BASE], chainId: BASE, walletAddress: W1, decimals: 6 },
      payment: { recipient: R, amount: usdcUnits("2000") },
    });
    expect(form.request?.sourceTokens.map((t) => t.symbol)).toEqual(["USDC", "USDC", "USDT"]);
    expect(form.staysEstimate).toBeGreaterThan(0n);
  });

  test("a raised pick gathers more, and the amount stays", async () => {
    renderForm([usdc(POLYGON, "5000")]);
    set({ recipient: R, amount: "1000" });
    const before = form.pick.amounts.values().next().value ?? 0n;
    act(() => form.raiseBy(usdcUnits("3.20")));
    expect(form.pick.amounts.values().next().value).toBeGreaterThan(before);
    expect(form.request?.payment?.amount).toBe(usdcUnits("1000"));
    set({ amount: "900" });
    expect(withPaymentRaised).toBeTypeOf("function");
  });
});

function paid(recipient: Address, at: number, outcome: "paid" | "not-sent" | null = "paid"): ConsolidationState {
  return {
    id: `payment-${at}-${outcome}`,
    kind: "payment",
    plan: [],
    currentStepIndex: 0,
    status: "completed",
    results: {},
    sourceTokens: [],
    destinationToken: { token: USDC[BASE], chainId: BASE, walletAddress: W1, symbol: "USDC", decimals: 6 },
    payment: { recipient, amount: 1n, ...(outcome ? { outcome } : {}) },
    createdAt: at,
    updatedAt: at,
  } as ConsolidationState;
}
describe("review 5B: a Safe of the person that is on the network, but not theirs there", () => {
  test("paying it there is refused without saying that it isn't there", () => {
    const deployment = (chainId: number, owners: Address[], controlled: boolean) => ({
      chainId,
      owners,
      threshold: 1,
      nonce: 0,
      version: "1.4.1",
      controlled,
    });
    const accounts: AccountsMap = new Map([
      [
        SAFE.toLowerCase(),
        {
          kind: "safe",
          address: SAFE,
          ownerAddress: W1,
          deployments: { [BASE]: deployment(BASE, [W1], true), [ARBITRUM]: deployment(ARBITRUM, [A, B], false) },
          fetchedAt: 0,
        },
      ],
    ]);
    renderForm([usdc(BASE, "1000")], { accounts });
    set({ recipient: SAFE, amount: "100" });
    set({ chainId: ARBITRUM });
    expect(form.request).toBeNull();
    expect(form.message).toMatch(/Arbitrum One/);
    expect(form.message).not.toMatch(/isn't on Arbitrum One/);
  });
});
