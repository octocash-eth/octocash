import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { firstVersionClaim, firstVersionCutClaim, usdc as savedUsdc } from "test/history-records";
import {
  ANA,
  BEN,
  bySafe,
  failedWith,
  hash as hashOf,
  inService,
  neverPosted,
  onChain,
  QUEUE,
  SAFE,
  safePayment,
  safeRun,
  waitingRun,
  YOU,
} from "test/safe-records";
import { makeState, makeStep, makeToken, WALLET } from "test/test-helpers";
import { type Address, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { RunView } from "~/context/run-provider";
import { safeAppQueueUrl } from "~/data/safe-contracts";
import { toAccountsMap } from "~/lib/accounts";
import { getPendingSafeTxs, getSafeTx } from "~/lib/api/safe-transaction-service";
import { createTransactionError, EarlierSendOpenError, getErrorMessage } from "~/lib/errors";
import { addSend, retireSends } from "~/lib/open-sends";
import { withAlreadyPaid, withKeptMoney } from "~/lib/payment-topup";
import type { RunRequest } from "~/lib/run-record";
import { EMPTY_FORM, priceKey } from "~/lib/run-record";
import type { RunScope } from "~/lib/run-scope";
import { findSafeExecution, readSafeInfo } from "~/lib/safe";
import { saveDraft } from "~/lib/saved-draft";
import { getTokenBalance, getTokenId } from "~/lib/tokens";
import {
  type ConsolidationState,
  ERROR_CODES,
  type ErrorCode,
  type TokenAmount,
  type TransactionStep,
} from "~/lib/types";
import RunPage from "./route";

const flags = vi.hoisted(() => ({ safes: true }));
vi.mock("~/data/features", () => ({
  get SAFES_ENABLED() {
    return flags.safes;
  },
}));
beforeEach(() => {
  flags.safes = true;
});

vi.mock("~/lib/tokens", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/tokens")>()),
  getTokenBalance: vi.fn(),
}));
// What the chain says about a step of an ended run that may have been sent. By itself: no answer yet.
const looks = vi.hoisted(() => ({ answer: undefined as object | undefined }));
vi.mock("~/lib/look-up", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/look-up")>()),
  lookUpStep: vi.fn(() => Promise.resolve(looks.answer ?? { kind: "checking" })),
}));

const run = vi.hoisted(() => ({
  view: {} as unknown,
  active: null as { id: string; kind: "consolidation" | "payment" } | null,
  askedFor: [] as (string | null)[],
  actions: {
    openDraft: vi.fn(),
    start: vi.fn(),
    resume: vi.fn(),
    retry: vi.fn(),
    skip: vi.fn(),
    replan: vi.fn(),
    forgetForms: vi.fn(),
    updateForm: vi.fn(),
    addTopUp: vi.fn(),
    keepMoney: vi.fn(),
    askAgain: vi.fn(),
    goOnAnyway: vi.fn(),
    sendPaymentAgain: vi.fn(),
    confirmPaid: vi.fn(),
    closeWithoutOutcome: vi.fn(),
    closeAsPaid: vi.fn(),
  },
}));
vi.mock("~/components/run/run-bar", () => ({ RunBar: () => null }));
vi.mock("~/context/run-provider", () => ({
  useRun: (id: string | null) => {
    run.askedFor.push(id);
    return run.view;
  },
  useRunActions: () => run.actions,
  useActiveRun: () => run.active,
}));
const live = vi.hoisted(() => ({ prices: {} as Record<string, number>, pending: false }));
vi.mock("~/context/token-price-provider", () => ({
  TokenPriceProvider: () => null, // for test-helpers
  usePriceMap: () => ({
    priceFor: (t: { chainId: number; token: string }) => live.prices[`${t.chainId}:${t.token.toLowerCase()}`],
    isPending: (t: { chainId: number; token: string }) =>
      live.pending && live.prices[`${t.chainId}:${t.token.toLowerCase()}`] === undefined,
  }),
  useRegisterPrices: () => {},
}));
const wallet = vi.hoisted(() => ({ connected: [] as string[], status: "connected" }));
const ens = vi.hoisted(() => ({ names: {} as Record<string, string> }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useConfig: () => ({}),
  usePublicClient: () => ({}),
  useAccount: () => ({
    addresses: wallet.connected,
    isConnected: wallet.connected.length > 0,
    status: wallet.status,
  }),
  useEnsName: ({ address }: { address?: string }) => ({ data: address && ens.names[address] }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
// The balances of now, for a token to add to a payment that is short.
const balances = vi.hoisted(() => ({ tokens: [] as TokenAmount[], isTotalReady: true, refresh: vi.fn() }));
vi.mock("~/hooks/use-wallet-tokens", () => ({
  useWalletTokens: () => ({
    tokens: balances.tokens,
    usdOf: (t: TokenAmount) => {
      const price = live.prices[`${t.chainId}:${t.token.toLowerCase()}`];
      return price === undefined ? undefined : (Number(t.amount) / 10 ** t.decimals) * price;
    },
    isPricePending: () => false,
    isLoading: false,
    isTotalReady: balances.isTotalReady,
    isRefreshing: false,
    error: null,
    refresh: balances.refresh,
  }),
}));
vi.mock("~/lib/payment-picker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/payment-picker")>()),
  feeReserve: vi.fn(async () => 1_000_000_000_000_000n),
}));
vi.mock("~/components/site", () => ({
  SiteHeader: ({ isInSafe }: { isInSafe?: boolean }) => <header data-in-safe={isInSafe} />,
}));
vi.mock("~/lib/api/safe-transaction-service", () => ({ getSafeTx: vi.fn(), getPendingSafeTxs: vi.fn() }));
vi.mock("~/lib/safe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/safe")>()),
  readSafeInfo: vi.fn(),
  findSafeExecution: vi.fn(),
}));

const ARB = 42161;
const BASE = 8453;
const USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" as Address;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const EXTERNAL = "0x9E21aBcd00000000000000000000000000b7D4aa" as Address;
const MISSING = "0x7A3f00000000000000000000000000000000C8E2" as Address;
const HASH = `0x${"ab".repeat(32)}`;

const eth = makeToken(zeroAddress, 842_100_000_000_000_000n, ARB, { symbol: "ETH", decimals: 18 });
const usdcBase = (amount: number, over = {}) => ({
  ...makeToken(USDC_BASE, BigInt(Math.round(amount * 1e6)), BASE),
  ...over,
});
const PRICES: Record<string, number> = {
  [priceKey(eth)]: 4781.18,
  [priceKey({ chainId: BASE, token: USDC_BASE })]: 1,
  [priceKey({ chainId: ARB, token: USDC_ARB })]: 1,
  [priceKey({ chainId: BASE, token: zeroAddress })]: 4781.18,
};
const gas = { gasUnits: 1n, maxFeePerGas: 1n, gasCostWei: 4_000_000_000_000n, nativeSymbol: "ETH" };

/** 0.8421 ETH on Arbitrum (4,026.23) and 1,250.19 USDC that is already on Base: 5,276.42 together. */
const PLAN: TransactionStep[] = [
  {
    ...makeStep({
      id: "burn",
      type: "route",
      status: "pending",
      estimatedGas: gas,
      inputTokens: [eth],
      outputToken: usdcBase(4019.56, { provenance: "burn" }),
    }),
    route: {
      mode: "allowance-holder",
      legs: [],
      ending: { kind: "burn", destinationChainId: BASE, mintRecipient: WALLET },
    },
  } as unknown as TransactionStep,
  makeStep({
    id: "wait",
    type: "attestation",
    status: "pending",
    chainId: BASE,
    inputTokens: [usdcBase(4019.56, { provenance: "burn" })],
    outputToken: usdcBase(4019.56, { provenance: "wait" }),
  }),
  makeStep({
    id: "claim",
    type: "claim",
    status: "pending",
    chainId: BASE,
    estimatedGas: gas,
    inputTokens: [usdcBase(4019.56, { provenance: "burn" })],
    outputToken: usdcBase(4019.56),
  }),
];
const makeRun = (over: Partial<ConsolidationState> = {}): ConsolidationState =>
  makeState({
    id: "run-1",
    status: "executing",
    currentStepIndex: 0,
    sourceTokens: [eth, usdcBase(1250.19)],
    destinationToken: usdcBase(0),
    plan: PLAN,
    prices: PRICES,
    destinationIsOwn: true,
    ...over,
  });
const withSteps = (...over: Partial<TransactionStep>[]) =>
  PLAN.map((step, index) => ({ ...step, ...over[index] }) as TransactionStep);
const failure = (code: ErrorCode, over: Partial<TransactionStep> = {}): Partial<TransactionStep> => {
  const [title, message] = getErrorMessage(code);
  return { status: "failed", error: { code, title, message, recoverable: true, timestamp: 1 }, ...over };
};

const NOTHING: RunView = {
  phase: "missing",
  state: null,
  request: null,
  planningPhase: null,
  planError: "",
  planWarnings: [],
  planMissing: null,
  attemptCount: 0,
  liveProgress: {},
  missingSigners: [],
  canSkip: true,
  startError: null,
  isStarting: false,
  isChecking: false,
  mayRunInOlderTab: false,
};
const request = (state: ConsolidationState): RunRequest => ({
  id: state.id,
  kind: "consolidation",
  scope: { kind: "accounts" },
  sourceTokens: state.sourceTokens,
  destinationToken: state.destinationToken,
});
/** A draft has none of what is only saved at the start. */
function draft(over: Partial<ConsolidationState> = {}, view: Partial<RunView> = {}) {
  const state = makeRun({ status: "ready", ...over });
  delete state.prices;
  delete state.destinationIsOwn;
  return { ...NOTHING, phase: "review" as const, state, request: request(state), ...view };
}

let client = new QueryClient();
const page = (id: string | null = "run-1") => (
  <QueryClientProvider client={client}>
    <MemoryRouter initialEntries={[id === null ? "/run" : `/run?id=${id}`]}>
      <RunPage />
    </MemoryRouter>
  </QueryClientProvider>
);
function show(view: Partial<RunView>, id: string | null = "run-1") {
  run.view = { ...NOTHING, ...view };
  const { rerender, container } = render(page(id));
  return {
    container,
    update: (next: Partial<RunView>) => {
      run.view = { ...NOTHING, ...next };
      rerender(page(id));
    },
  };
}
/** What a screen reader gets: without the icons. */
function text(element: Element | null) {
  const copy = element?.cloneNode(true) as Element | undefined;
  for (const hidden of copy?.querySelectorAll("[aria-hidden=true]") ?? []) hidden.remove();
  return (copy?.textContent ?? "").replace(/\s+/g, " ").trim();
}
const heading = () => screen.getByRole("heading", { level: 1 });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const noButton = (name: string | RegExp) => expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
/** What an (i) says. It is closed again after that. */
const about = (subject: string | RegExp) => {
  const name = typeof subject === "string" ? `About ${subject}` : subject;
  const icon = button(name);
  fireEvent.click(icon);
  const said = text(screen.getByRole("dialog", { name }));
  fireEvent.click(icon);
  return said;
};
/** All but those that open the costs and what they are made of. */
const buttons = () =>
  screen
    .queryAllByRole("button")
    .filter(({ textContent }) => textContent && !/^(Fees and price changes$|Cost: )/.test(textContent));
const region = (name: string | RegExp) => screen.getByRole("region", { name });
/** The value next to a label or a heading in the summary. */
const line = (label: string) => {
  // One can have a link in it, such as "Stays in 0x1234..7890".
  const whole = [...region("Summary").querySelectorAll("dt")].filter((term) => text(term) === label);
  const labels = whole.length > 0 ? whole : within(region("Summary")).getAllByText(label);
  return text(labels.map((label) => label.closest("dt, h2")).find((label) => label)?.nextElementSibling ?? null);
};
const steps = () => within(screen.getByRole("list", { name: "Steps" })).getAllByRole("listitem");

beforeEach(() => {
  ens.names = {};
  vi.clearAllMocks();
  sessionStorage.clear();
  client = new QueryClient();
  run.view = NOTHING;
  run.active = null;
  run.askedFor = [];
  live.prices = PRICES;
  live.pending = false;
  balances.tokens = [];
  balances.isTotalReady = true;
  wallet.connected = [WALLET];
  wallet.status = "connected";
});

describe("review", () => {
  test("review: what you use, what you receive, fees, steps, 'Change' and 'Consolidate tokens'", async () => {
    show(draft());
    expect(heading()).toHaveTextContent("Review consolidation");

    const used = region("You use");
    expect(text(used)).toContain("$5,276.42");
    expect(within(used).getAllByRole("listitem").map(text)).toEqual([
      expect.stringMatching(/0\.8421 ETH.*Arbitrum One.*0x1234\.\.7890.*\$4,026\.23/),
      expect.stringMatching(/1,250\.19 USDC.*Base.*0x1234\.\.7890.*\$1,250\.19/),
    ]);
    expect(text(region("You receive"))).toMatch(/~\$5,269\.75.*~5,269\.75 USDC.*Base.*0x1234\.\.7890.*Change$/);
    expect(text(region("You receive")).match(/\$/g)).toHaveLength(1);
    expect(screen.queryByText("External")).not.toBeInTheDocument();

    expect(line("You use")).toBe("$5,276.42");
    expect(line("Total cost")).toBe("~$6.71");
    expect(line("Fees and price changes")).toBe("$6.67");
    expect(line("Network fees")).toBe("~$0.04");
    expect(line("You receive")).toBe("~$5,269.75");

    expect(steps().map(text)).toEqual([
      expect.stringContaining(
        "Swap 0.8421 ETH ($4,026.23) and bridge 4,019.56 USDC ($4,019.56) from Arbitrum One to Base",
      ),
      expect.stringContaining("Wait for attestation on Base"),
      // With the wallet that gets it.
      expect.stringMatching(/Claim 4,019\.56 USDC \(\$4,019\.56\) on Base \(0x1234\.\.7890\)/),
    ]);
    // An address opens on the network that the step is about: where it leaves, or where it is claimed.
    const explorers = steps().map((step) =>
      within(step)
        .queryAllByRole("link")
        .map((link) => link.getAttribute("href")),
    );
    expect(explorers).toEqual([
      [`https://arbiscan.io/address/${WALLET}`],
      [],
      [`https://basescan.org/address/${WALLET}`],
    ]);
    expect(screen.getByText("Your wallet will ask you to confirm each transaction.")).toBeInTheDocument();

    // Where the difference comes from starts closed.
    expect(screen.queryByText(/Swap ETH and bridge from Arbitrum One ·/)).not.toBeInTheDocument();
    await userEvent.click(button("Fees and price changes"));
    expect(text(region("Summary"))).toMatch(/Swap ETH and bridge from Arbitrum One · 0\.2% ?\$6\.67/);
    expect(about(/^About the cost of: Swap ETH and bridge/)).toMatch(
      /^Octocash fee 0\.1%.*Exchanges, bridge and price/,
    );
    expect(about("fees and price changes")).toBe(
      "The difference with market prices. Up to $20.10 more if prices move.",
    );
    await userEvent.click(button("Fees and price changes"));
    expect(screen.queryByText(/Swap ETH and bridge from Arbitrum One ·/)).not.toBeInTheDocument();

    expect(buttons().map(text)).toEqual(["Consolidate tokens", "Change"]);
    // Below the steps, outside their box and the summary.
    expect(region("Steps").compareDocumentPosition(button("Consolidate tokens"))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(screen.getByRole("complementary", { name: "Summary and next step" })).not.toContainElement(
      button("Consolidate tokens"),
    );
    await userEvent.click(button("Consolidate tokens"));
    expect(run.actions.start).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
  });

  describe("Change", () => {
    const open = async (view: Partial<RunView> = draft()) => {
      const user = userEvent.setup();
      show(view);
      await user.click(screen.getByRole("button", { name: "Change where it goes" }));
      return { user, dialog: within(screen.getByRole("dialog", { name: "Where should it go instead?" })) };
    };

    test("another token: the same request is planned again with it, and the dashboard knows it too", async () => {
      const view = draft();
      const { user, dialog } = await open(view);
      await user.click(dialog.getByLabelText(/^Token/));
      await user.click(await screen.findByRole("option", { name: /ETH$/ }));
      await user.click(dialog.getByRole("button", { name: "Update" }));

      expect(run.actions.openDraft).toHaveBeenCalledTimes(1);
      const next = vi.mocked(run.actions.openDraft).mock.calls[0][0] as RunRequest;
      const before = view.request as RunRequest;
      expect(next).toMatchObject({ id: before.id, sourceTokens: before.sourceTokens, scope: before.scope });
      expect(next.destinationToken).toMatchObject({
        symbol: "ETH",
        chainId: BASE,
        walletAddress: before.destinationToken.walletAddress,
      });
      expect(next.form).toMatchObject({
        destination: { chainId: BASE, tokenInfo: { symbol: "ETH" } },
        isDestinationChosen: true,
      });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    test("the same destination, or Cancel, keeps the plan", async () => {
      const { user, dialog } = await open();
      await user.click(dialog.getByRole("button", { name: "Update" }));
      await user.click(screen.getByRole("button", { name: "Change where it goes" }));
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(run.actions.openDraft).not.toHaveBeenCalled();
    });

    test("also when no plan could be made, but not once it starts", () => {
      const { update } = show(draft({}, { phase: "plan-error", planError: "No route" }));
      const link = () => screen.queryByRole("button", { name: "Change where it goes" });
      expect(link()).toBeInTheDocument();
      update(draft({}, { isStarting: true }));
      expect(link()).not.toBeInTheDocument();
      update({ phase: "running", state: makeRun() });
      expect(link()).not.toBeInTheDocument();
    });
  });

  describe("the pencil next to an amount", () => {
    const pencil = (symbol: string) =>
      screen.queryByRole("button", { name: new RegExp(`^Change the amount of ${symbol} on `) });
    const field = () => screen.getByRole("textbox", { name: /^Amount of USDC on Base/ });
    const open = async (view: Partial<RunView> = draft()) => {
      const user = userEvent.setup();
      const shown = show(view);
      await user.click(pencil("USDC") as HTMLElement);
      return { user, ...shown };
    };
    beforeEach(() => {
      vi.mocked(getTokenBalance).mockResolvedValue(2_000_000_000n);
    });

    const planned = () =>
      vi.mocked(run.actions.openDraft).mock.calls.map(([next]) => (next as RunRequest).sourceTokens[1].amount);
    const replace = async (user: ReturnType<typeof userEvent.setup>, value: string) => {
      await user.clear(field());
      await user.type(field(), value);
    };

    test("the amount is selected, so typing replaces it; Enter plans the same request again, and the dashboard knows it too", async () => {
      const view = draft();
      const { user } = await open(view);
      expect(field()).toHaveValue("1250.19");
      expect(field()).toHaveFocus();
      const { selectionStart, selectionEnd } = field() as HTMLInputElement;
      expect([selectionStart, selectionEnd]).toEqual([0, 7]);
      await user.keyboard("1255.19{Enter}");

      const before = view.request as RunRequest;
      const [first, second] = before.sourceTokens;
      expect(run.actions.openDraft).toHaveBeenCalledExactlyOnceWith({
        ...before,
        sourceTokens: [first, { ...second, amount: 1_255_190_000n }],
        form: { ...EMPTY_FORM, amounts: { [getTokenId(second)]: "1255.19" } },
      });
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      expect(pencil("USDC")).toHaveFocus();
    });

    test("going elsewhere saves it, and 'Consolidate tokens' never starts with the old amount", async () => {
      const { user } = await open();
      await replace(user, "500");
      await user.click(button("Consolidate tokens"));
      expect(planned()).toEqual([500_000_000n]);
    });

    test("where a click doesn't leave the field, 'Consolidate tokens' saves it instead of starting", async () => {
      const { user } = await open();
      await replace(user, "500");
      fireEvent.click(button("Consolidate tokens"));
      expect(planned()).toEqual([500_000_000n]);
      expect(run.actions.start).not.toHaveBeenCalled();
    });

    test("without a change it starts, also when the row only shows a rounded amount", async () => {
      const { user } = await open(draft({ sourceTokens: [eth, usdcBase(1250.194567)] }));
      expect(field()).toHaveValue("1250.19");
      await user.keyboard("{Enter}");
      await user.click(pencil("USDC") as HTMLElement);
      await user.click(button("Consolidate tokens"));
      expect(run.actions.openDraft).not.toHaveBeenCalled();
      expect(run.actions.start).toHaveBeenCalledTimes(1);
    });

    test("more than the balance or nothing can't be saved, and Escape keeps the plan", async () => {
      const { user } = await open();
      await waitFor(() => expect(getTokenBalance).toHaveBeenCalled());
      await replace(user, "2000.01{Enter}");
      expect(screen.getAllByText("More than your balance of 2,000 USDC")).toHaveLength(2);
      expect(button("Consolidate tokens")).toBeDisabled();
      expect(screen.getByText("Fix the new amount first.")).toBeInTheDocument();
      await user.click(document.body);
      expect(field()).toBeInTheDocument();
      await user.clear(field());
      expect(field()).toBeInvalid();
      await user.type(field(), "{Escape}");
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      expect(button("Consolidate tokens")).toBeEnabled();
      expect(run.actions.openDraft).not.toHaveBeenCalled();
    });

    test("0 leaves the token out, and its row stays to change it back", async () => {
      const view = draft();
      const { user, update } = await open(view);
      await replace(user, "0");
      expect(field()).toBeValid();
      await user.keyboard("{Enter}");
      const next = vi.mocked(run.actions.openDraft).mock.calls[0][0] as RunRequest;
      expect(next.sourceTokens.map(({ amount }) => amount)).toEqual([eth.amount, 0n]);
      // On the dashboard an empty field leaves it out.
      expect(next.form?.amounts).toEqual({ [getTokenId(next.sourceTokens[1])]: "" });

      // The plan itself is without it.
      update({ ...draft({ sourceTokens: [eth] }), request: next });
      expect(text(within(region("You use")).getAllByRole("listitem")[1])).toMatch(/^0(\.0+)? USDC.*\$0\.00$/);
      await user.click(pencil("USDC") as HTMLElement);
      await replace(user, "5{Enter}");
      expect(planned().at(-1)).toBe(5_000_000n);
    });

    test("the only token with an amount can't be 0", async () => {
      const { user } = await open(draft({ sourceTokens: [{ ...eth, amount: 0n }, usdcBase(1250.19)] }));
      await replace(user, "0{Enter}");
      expect(screen.getAllByText("Enter an amount above 0")).toHaveLength(2);
      expect(run.actions.openDraft).not.toHaveBeenCalled();
    });

    test("the arrow switches to '$ worth of USDC' and back", async () => {
      const { user } = await open();
      await user.click(button("Amount in USDC. Change."));
      await user.click(await screen.findByRole("menuitemradio", { name: "$ worth of USDC" }));
      // The menu doesn't save, and the field goes on.
      expect(run.actions.openDraft).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Amount in $ worth of USDC. Change." })).toBeInTheDocument();
      await waitFor(() => expect(field()).toHaveFocus());
      await replace(user, "20.5");
      await user.click(button("Amount in $ worth of USDC. Change."));
      await user.click(await screen.findByRole("menuitemradio", { name: "USDC" }));
      expect(field()).toHaveValue("20.5");
      await waitFor(() => expect(field()).toHaveFocus());
      await user.keyboard("{Enter}");
      expect(planned()).toEqual([20_500_000n]);
    });

    test("a balance that doesn't come doesn't stop it: planning compares again", async () => {
      vi.mocked(getTokenBalance).mockReturnValue(new Promise(() => {}));
      const { user } = await open();
      await replace(user, "3000{Enter}");
      expect(planned()).toEqual([3_000_000_000n]);
    });

    test("also when no plan could be made, but not once it starts, nor for a payment", () => {
      const { update } = show(draft({}, { phase: "plan-error", planError: "Not enough USDC" }));
      expect(pencil("USDC")).toBeInTheDocument();
      expect(pencil("ETH")).toBeInTheDocument();
      update(draft({}, { isStarting: true }));
      expect(pencil("USDC")).not.toBeInTheDocument();
      update({ phase: "running", state: makeRun() });
      expect(pencil("USDC")).not.toBeInTheDocument();
      const plain = draft();
      update({ ...plain, request: { ...(plain.request as RunRequest), kind: "payment" } });
      expect(pencil("USDC")).not.toBeInTheDocument();
    });
  });

  test("a bridge to another wallet links the sender on its own network, and the receiver on the other one", () => {
    const there = usdcBase(100, { walletAddress: EXTERNAL });
    const here = makeToken(zeroAddress, 100_000_000n, ARB, { symbol: "USDC", decimals: 6 });
    const plan = [
      makeStep({ id: "b", type: "bridge", status: "pending", chainId: ARB, inputTokens: [here], outputToken: there }),
    ];
    show(draft({ sourceTokens: [here], destinationToken: there, plan }));
    expect(
      within(steps()[0])
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual([`https://arbiscan.io/address/${WALLET}`, `https://basescan.org/address/${EXTERNAL}`]);
  });

  test("an external destination shows External, the full address and 'The external wallet receives'", () => {
    const destinationToken = usdcBase(0, { walletAddress: EXTERNAL });
    const plan = [
      makeStep({
        id: "t",
        type: "transfer",
        status: "pending",
        inputTokens: [usdcBase(1250.19)],
        outputToken: usdcBase(1250.19, { walletAddress: EXTERNAL }),
      }),
    ];
    const { update } = show(draft({ sourceTokens: [usdcBase(1250.19)], destinationToken, plan }));
    const receives = region("The external wallet receives");
    expect(within(receives).getByText("External")).toBeInTheDocument();
    expect(within(receives).getByText(EXTERNAL)).toBeInTheDocument();
    expect(line("The external wallet receives")).toBe("~$1,250.19");
    expect(text(receives)).toContain("~1,250.19 USDC");
    expect(screen.queryByText("You receive")).not.toBeInTheDocument();

    // After the start it is what was saved, whatever is connected now.
    wallet.connected = [EXTERNAL];
    const state = makeRun({ sourceTokens: [usdcBase(1250.19)], destinationToken, plan, destinationIsOwn: false });
    update({ phase: "running", state });
    expect(within(region("The external wallet receives")).getByText(EXTERNAL)).toBeInTheDocument();
  });

  test("of many tokens the first four show, and those with something to say, until the person asks for all", async () => {
    const tokens = Array.from({ length: 9 }, (_, i) =>
      usdcBase(i + 1, { token: `0x${String(i + 1).padStart(40, "0")}`, symbol: `T${i + 1}` }),
    );
    // The plan takes in all but the eighth.
    const plan = [
      makeStep({
        id: "s",
        type: "swap",
        status: "pending",
        inputTokens: tokens.filter((_, i) => i !== 7) as [TokenAmount, ...TokenAmount[]],
        outputToken: usdcBase(37),
      }),
    ];
    show(draft({ sourceTokens: tokens, plan }));
    const symbols = () =>
      within(region("You use"))
        .getAllByRole("listitem")
        .map((item) => text(item).match(/T\d/)?.[0]);
    expect(symbols()).toEqual(["T1", "T2", "T3", "T4", "T8"]);
    await userEvent.click(button("Show all 9 tokens"));
    expect(symbols()).toHaveLength(9);
    await userEvent.click(button("Show fewer"));
    expect(symbols()).toHaveLength(5);
  });

  test("a price that isn't known leaves out the lines that need it", () => {
    live.prices = { [priceKey(eth)]: 4781.18 };
    show(draft());
    const summary = within(region("Summary"));
    expect(line("You use")).toBe("");
    for (const label of ["Total cost", "Fees and price changes"])
      expect(summary.queryByText(label)).not.toBeInTheDocument();
    expect(line("You receive")).toBe("~5,269.75 USDC");
    expect(document.body.textContent).not.toMatch(/NaN|undefined/);
  });

  test("planning shows its phase, and there is nothing to start yet", () => {
    const { state: _state, ...view } = draft();
    show({ ...view, phase: "planning", planningPhase: "gas-data" });
    expect(heading()).toHaveTextContent("Review consolidation");
    expect(screen.getByRole("status", { name: "Loading transaction plan" })).toBeInTheDocument();
    expect(text(region("You use"))).toContain("0.8421 ETH");
    expect(text(region("You receive"))).not.toMatch(/\d USDC/);
    noButton("Consolidate tokens");
  });

  test("a planning error shows Retry, and tries by itself only when an outside service failed", () => {
    vi.useFakeTimers();
    try {
      const { state: _state, ...view } = draft();
      const failed = { ...view, phase: "plan-error" as const, attemptCount: 1 };
      const { update } = show({ ...failed, planError: "Not enough ETH in this wallet." });
      expect(screen.getByText("Not enough ETH in this wallet")).toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/attempt \d/);
      act(() => void vi.advanceTimersByTime(20_000));
      expect(run.actions.replan).not.toHaveBeenCalled();
      act(() => button("Try again").click());
      expect(run.actions.replan).toHaveBeenCalledTimes(1);

      update({ ...failed, planError: "ExternalAPIError: Delora is down", attemptCount: 2 });
      for (let i = 0; i < 6; i++) act(() => void vi.advanceTimersByTime(1000));
      expect(run.actions.replan).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("tokens that planning left out are named", () => {
    show(draft({}, { planWarnings: ["0.001 ETH is too little to cover its own gas."] }));
    expect(screen.getByText("Some tokens were left out")).toBeInTheDocument();
    expect(screen.getByText("0.001 ETH is too little to cover its own gas.")).toBeInTheDocument();
  });

  test("while it is starting the button is disabled and says so", () => {
    show(draft({}, { isStarting: true }));
    expect(button(/Starting/)).toBeDisabled();
    noButton("Consolidate tokens");
  });

  test("why it didn't start is shown, and the button works again", () => {
    show(draft({}, { startError: "Not enough USDC on Base." }));
    expect(screen.getByRole("alert")).toHaveTextContent("Not enough USDC on Base.");
    expect(button("Consolidate tokens")).toBeEnabled();
  });

  test("why it didn't start stays there while it is planned again, and when that fails", () => {
    const { state: _state, ...view } = draft({}, { startError: "The plan has changed. Check it, then start again." });
    const { update } = show({ ...view, phase: "planning" });
    expect(screen.getByText(/The plan has changed/)).toBeInTheDocument();
    update({ ...view, phase: "plan-error", planError: "Not enough ETH in this wallet." });
    expect(screen.getByText(/The plan has changed/)).toBeInTheDocument();
  });

  test("native coin kept back for gas is called that, and isn't part of what is used", () => {
    const plan = withSteps({ inputTokens: [{ ...eth, amount: 800_000_000_000_000_000n }] });
    const { update } = show(draft({ plan }));
    const card = () => text(within(region(/^You use/)).getAllByRole("listitem")[0]);
    expect(card()).toContain("0.80 ETH");
    expect(about("network fees in ETH")).toBe("0.0421 ETH kept for network fees");
    expect(card()).toContain("$3,824.94");
    expect(line("You use")).toBe("$5,075.13");
    update({ phase: "done", state: makeRun({ status: "completed", plan: plan.map(succeeded) }) });
    expect(about("network fees in ETH")).toBe("0.0421 ETH kept for network fees");
    expect(screen.queryByText(/stayed in this wallet/)).not.toBeInTheDocument();
    expect(screen.queryByText("Not moved")).not.toBeInTheDocument();
    // Below the last step, and not in the summary too.
    const arrived = screen.getByText("Everything arrived");
    expect(region("Steps")).toContainElement(arrived);
    expect(steps().at(-1)?.compareDocumentPosition(arrived)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  test("a gas top-up is one line like the others, with the rest behind its (i)", () => {
    const deposit = makeStep({
      id: "deposit",
      type: "gas-topup",
      status: "pending",
      chainId: ARB,
      inputTokens: [{ ...eth, amount: 25000000000000n }],
      outputToken: eth,
      estimatedGas: gas,
      gasTopUpDestinations: [{ chainId: BASE, address: WALLET, amountWei: "19000000000000" }],
      gasFunding: {
        maxDepositWei: "25000000000000",
        expectedWei: "20000000000000",
        requiredBalanceWei: "19000000000000",
        destinationGasUnits: "1",
        destinationNativeWei: "0",
        sourceGasUnits: "1",
        sourceNativeWei: "0",
        minimumApplied: true,
        estimatedProviderCostUsd: 0.02,
      },
    });
    show(draft({ plan: [deposit, ...PLAN] }));
    const row = text(steps()[0]);
    expect(row).toContain("Top up gas with 0.000025 ETH");
    expect(row).not.toMatch(/deposit|shortfall|expected|provider/i);
    fireEvent.click(button("About this gas top-up"));
    const details = text(screen.getByRole("dialog", { name: "About this gas top-up" }));
    expect(details).toContain("Sends at most0.000025 ETH");
    expect(details).toContain("Arrives~0.00002 ETH");
    expect(details).toContain("Provider cost~$0.02");
    expect(details).toContain("The provider has a minimum.");
  });
  test("a gas top-up paid from a selected coin says which chain it was for", () => {
    const plan = [
      makeStep({
        id: "gas",
        type: "gas-topup",
        status: "pending",
        chainId: BASE,
        inputTokens: [usdcBase(5)],
        outputToken: usdcBase(5),
        gasTopUpDestinations: [{ chainId: ARB, address: WALLET, amountWei: "1" }],
      }),
      ...PLAN,
    ];
    show(draft({ plan }));
    expect(about("network fees in USDC")).toBe("5 USDC used for network fees on Arbitrum One");
  });

  test("another run that is going on is linked, and nothing can be started", () => {
    run.active = { id: "run 2", kind: "consolidation" };
    show(draft({}, { startError: "Another consolidation is running" }));
    expect(screen.getAllByText(/Another consolidation is running/)).toHaveLength(1);
    expect(screen.getByRole("link", { name: "View it" })).toHaveAttribute("href", "/run?id=run%202");
    expect(button("Consolidate tokens")).toBeDisabled();
  });

  test("a wallet that isn't connected anymore blocks the start", () => {
    show(draft({}, { missingSigners: [MISSING] }));
    expect(screen.getByText("Connect 0x7A3f..C8E2 to continue.")).toBeInTheDocument();
    expect(button("Consolidate tokens")).toBeDisabled();
  });
});

describe("running", () => {
  const running = (over: Partial<RunView> = {}): Partial<RunView> => ({
    phase: "running",
    state: makeRun({
      currentStepIndex: 1,
      plan: withSteps({ status: "success" }, { status: "executing" }),
      results: {
        burn: {
          stepId: "burn",
          chainId: ARB,
          status: "success",
          transactionHash: HASH,
          actualOutput: usdcBase(4018.5),
        },
      },
    }),
    liveProgress: { wait: { stage: "Waiting for Circle attestation…" } },
    ...over,
  });

  test("running: 'Consolidating $5,276.42' and 'You can keep using Octocash.'", () => {
    show(running());
    expect(heading()).toHaveTextContent("Consolidating $5,276.42");
    expect(screen.getByText("Octo is carrying your tokens across.")).toBeInTheDocument();
    expect(screen.getByText("You can keep using Octocash.").parentElement).toHaveTextContent(
      "You can keep using Octocash. Just don't close this window until it's done.",
    );
    expect(screen.getByRole("link", { name: "Minimize" })).toHaveAttribute("href", "/dashboard");
    // The step that is going on says it, and the announcement.
    expect(screen.getByTestId("run-announcement")).toHaveTextContent("Waiting for attestation");
    expect(within(region("Summary")).queryByText("Waiting for attestation")).not.toBeInTheDocument();

    const [burn, wait, claim] = steps();
    expect(text(burn)).toContain("Done");
    expect(text(burn)).toContain(
      "Swapped 0.8421 ETH ($4,026.23) and bridged 4,018.50 USDC ($4,018.50) from Arbitrum One to Base",
    );
    expect(within(burn).getByRole("link", { name: /View tx/ })).toHaveAttribute(
      "href",
      `https://arbiscan.io/tx/${HASH}`,
    );
    expect(text(wait)).toContain("Waiting for Circle attestation…");
    expect(wait).toHaveAttribute("aria-current", "step");
    expect(text(claim)).toContain("Claim 4,019.56 USDC ($4,019.56) on Base");
    expect(buttons()).toHaveLength(0);
  });

  test("uses the prices from the start, not the ones of now", () => {
    live.prices = { ...PRICES, [priceKey(eth)]: 1 };
    show(running());
    expect(heading()).toHaveTextContent("Consolidating $5,276.42");
  });

  test("a record without prices says how many tokens", () => {
    const view = running();
    show({ ...view, state: { ...(view.state as ConsolidationState), prices: undefined } });
    expect(heading()).toHaveTextContent("Consolidating 2 tokens");
  });

  test("in another tab: what is stored, and no buttons", () => {
    const { liveProgress: _live, ...view } = running();
    show({ ...view, phase: "running-elsewhere" });
    expect(heading()).toHaveTextContent("Consolidating $5,276.42");
    expect(screen.getByText(/This is running in another tab/)).toBeInTheDocument();
    expect(text(steps()[0])).toContain("Swapped");
    expect(buttons()).toHaveLength(0);
    expect(screen.queryByText(/don't close this window/)).not.toBeInTheDocument();
  });

  test("the phase change is announced", () => {
    const { update } = show(draft());
    const announced = () => text(screen.getByTestId("run-announcement"));
    expect(screen.getByTestId("run-announcement")).toHaveAttribute("aria-live", "polite");
    expect(announced()).toContain("Review consolidation");
    update(running());
    expect(announced()).toContain("Waiting for attestation");
    update({ phase: "done", state: makeRun({ status: "completed", plan: PLAN.map(succeeded) }) });
    expect(announced()).toContain("Consolidation complete");
  });
});

const succeeded = (step: TransactionStep): TransactionStep => ({ ...step, status: "success" });

describe("paused", () => {
  const paused = (code: ErrorCode, over: Partial<TransactionStep> = {}) =>
    makeRun({ status: "paused", plan: withSteps(failure(code, over)) });

  test("paused: Retry and Skip and continue; SEND_UNCERTAIN has Check again, which only looks, and Send again anyway", async () => {
    const { update } = show({ phase: "paused", state: paused(ERROR_CODES.USER_REJECTED) });
    expect(heading()).toHaveTextContent("Consolidation paused");
    // The banner stays, and what to do is below the steps.
    expect(screen.getByText("Octo is waiting. See below the steps.")).toBeInTheDocument();
    expect(region("Steps").compareDocumentPosition(screen.getByRole("alert"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const alert = () => screen.getByRole("alert");
    expect(alert()).toHaveTextContent("Transaction cancelled");
    expect(within(alert()).queryAllByText(/./, { selector: "p" })).toHaveLength(0);
    expect(about("this step")).toBe(
      "The money is in your wallet: 0.8421 ETH on Arbitrum One in 0x1234..7890.Skip and continue leaves this step out, and every step that needs it.",
    );
    await userEvent.click(button("Retry"));
    expect(run.actions.retry).toHaveBeenCalledWith("run-1");
    await userEvent.click(button("Skip and continue"));
    expect(run.actions.skip).toHaveBeenCalledWith("run-1");

    update({ phase: "paused", state: paused(ERROR_CODES.SEND_UNCERTAIN) });
    expect(alert()).toHaveTextContent("We can't tell if this was sent");
    expect(alert()).toHaveTextContent(
      "Check your wallet's activity. If the request is still open in your wallet, reject it first.",
    );
    expect(alert()).toHaveTextContent("If you send it again, both can go through.");
    expect(about("this step")).toMatch(/^Check again only looks for it, and never sends a second one\./);
    expect(alert().textContent?.match(/activity/g)).toHaveLength(1);
    expect(within(alert()).getAllByText(/./, { selector: "p" })).toHaveLength(2);
    expect(text(steps()[0])).toMatch(/^May have been sent: Swap /);
    expect(alert()).not.toHaveTextContent("The money is");
    noButton("Retry");
    run.actions.retry.mockClear();
    await userEvent.click(button("Check again"));
    expect(run.actions.retry).toHaveBeenCalledExactlyOnceWith("run-1");
    expect(run.actions.goOnAnyway).not.toHaveBeenCalled();
    await userEvent.click(button("Send again anyway"));
    expect(run.actions.goOnAnyway).toHaveBeenCalledExactlyOnceWith("run-1");
    expect(run.actions.retry).toHaveBeenCalledTimes(1);
    expect(button("Skip and continue")).toBeEnabled();
  });

  test("SEND_UNCERTAIN after Send again anyway that sent nothing: only Check again is left", () => {
    const state = paused(ERROR_CODES.SEND_UNCERTAIN);
    const again = {
      ...state,
      plan: state.plan.map((step) => ({
        ...step,
        ...(step.error ? { error: { ...step.error, isRepeated: true as const } } : {}),
      })),
    };
    show({ phase: "paused", state: again });
    expect(screen.getByRole("alert")).toHaveTextContent("We couldn't send it again, so nothing new was sent.");
    noButton("Send again anyway");
    expect(button("Check again")).toBeEnabled();
    expect(button("Skip and continue")).toBeEnabled();
  });

  test("SEND_UNCERTAIN, and nobody can tell which part is left: the page says why, and Skip is the way on", async () => {
    const state = paused(ERROR_CODES.SEND_UNCERTAIN);
    const plan = state.plan.map((step) =>
      step.error ? { ...step, error: { ...step.error, isPartUnknown: true as const } } : step,
    );
    show({ phase: "paused", state: { ...state, plan } });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Part of this step went through, but we can't tell which part is left, so it can't be sent again. Skip it, and start a new run for what is left in your wallet.",
    );
    noButton("Send again anyway");
    await userEvent.click(button("Skip and continue"));
    expect(run.actions.skip).toHaveBeenCalledTimes(1);
  });

  describe("something sent before", () => {
    const alert = () => screen.getByRole("alert");

    test("can still go through: look again, or go on and know that both can", async () => {
      show({ phase: "paused", state: paused(ERROR_CODES.EARLIER_SEND_OPEN) });
      expect(alert()).toHaveTextContent("An earlier transaction may still go through");
      expect(alert()).toHaveTextContent("If you continue this run, both can go through.");
      expect(alert()).not.toHaveTextContent("The money is");
      noButton("Retry");
      await userEvent.click(button("Check again"));
      expect(run.actions.retry).toHaveBeenCalledWith("run-1");
      expect(run.actions.goOnAnyway).not.toHaveBeenCalled();
      await userEvent.click(button("Continue anyway"));
      expect(run.actions.goOnAnyway).toHaveBeenCalledExactlyOnceWith("run-1");
      expect(button("Skip and continue")).toBeEnabled();
    });

    test("would be cancelled: says so, and only goes on when the person says so", async () => {
      show({ phase: "paused", state: paused(ERROR_CODES.WOULD_CANCEL_EARLIER) });
      expect(alert()).toHaveTextContent("An earlier transaction is still waiting");
      expect(alert()).toHaveTextContent("this transaction takes its place, and the earlier one won't go through.");
      noButton("Retry");
      await userEvent.click(button("Continue anyway"));
      expect(run.actions.goOnAnyway).toHaveBeenCalledExactlyOnceWith("run-1");
    });

    test("can't be read: says that one may be missing", async () => {
      show({ phase: "paused", state: paused(ERROR_CODES.EARLIER_SENDS_UNREADABLE) });
      expect(alert()).toHaveTextContent("We can't read all your earlier transactions");
      expect(alert()).toHaveTextContent("Check your wallet's activity before you continue.");
      noButton("It isn't in my wallet, don't ask again");
      await userEvent.click(button("Continue anyway"));
      expect(run.actions.goOnAnyway).toHaveBeenCalledExactlyOnceWith("run-1");
    });

    test("has no hash or id: only then it can be put aside for good", async () => {
      const run1 = (areUntraceable?: true) => {
        const state = paused(ERROR_CODES.EARLIER_SEND_OPEN);
        const plan = state.plan.map((step) =>
          step.error ? { ...step, error: { ...step.error, sends: ["a"], areUntraceable } } : step,
        );
        return { ...state, plan };
      };
      const { update } = show({ phase: "paused", state: run1() });
      noButton("It isn't in my wallet, don't ask again");
      update({ phase: "paused", state: run1(true) });
      await userEvent.click(button("It isn't in my wallet, don't ask again"));
      expect(run.actions.goOnAnyway).toHaveBeenCalledExactlyOnceWith("run-1", { forget: true });
    });

    test("is the same payment, and waits in a Safe: says so, with a link to it", async () => {
      const safe = { address: SAFE };
      const about = [{ id: "a", hashes: [], kind: "payment-in-safe" as const, chainId: 1, safe }];
      const error = createTransactionError(new EarlierSendOpenError(about));
      const state = paused(ERROR_CODES.EARLIER_SEND_OPEN);
      show({ phase: "paused", state: { ...state, plan: state.plan.map((s) => (s.error ? { ...s, error } : s)) } });
      expect(alert()).toHaveTextContent("The same payment already waits for signatures");
      expect(alert()).toHaveTextContent("Wait for that one, or continue this run to send a second payment.");
      expect(screen.getByRole("link", { name: /View the waiting request in Safe/ })).toHaveAttribute(
        "href",
        safeAppQueueUrl(1, SAFE),
      );
      noButton("It isn't in my wallet, don't ask again");
      await userEvent.click(button("Continue anyway"));
      expect(run.actions.goOnAnyway).toHaveBeenCalledExactlyOnceWith("run-1");
    });

    test("the same for a run from a Safe", async () => {
      const state = waitingRun({ confirmations: neverPosted().confirmations }, ERROR_CODES.EARLIER_SEND_OPEN);
      show({ phase: "paused", state });
      expect(alert()).toHaveTextContent("An earlier transaction may still go through");
      expect(alert()).not.toHaveTextContent("the request may be waiting"); // it isn't about this step's request
      await userEvent.click(button("Continue anyway"));
      expect(run.actions.goOnAnyway).toHaveBeenCalledExactlyOnceWith("run-1");
    });

    test("went through after all: says so, and nothing new was sent", async () => {
      show({ phase: "paused", state: paused(ERROR_CODES.EARLIER_SEND_LANDED) });
      expect(alert()).toHaveTextContent("An earlier transaction went through after all");
      expect(alert()).toHaveTextContent("Nothing new was sent.");
      expect(alert()).not.toHaveTextContent("The money is"); // it may have been that money
      noButton("Retry");
      expect(button("Check again")).toBeEnabled();
      await userEvent.click(button("Continue anyway"));
      expect(run.actions.goOnAnyway).toHaveBeenCalledExactlyOnceWith("run-1");
    });

    test.each([ERROR_CODES.TIMEOUT, ERROR_CODES.TX_NOT_BROADCAST])("%s: the main button only looks", (code) => {
      show({ phase: "paused", state: paused(code) });
      noButton("Retry");
      noButton("Send again anyway");
      expect(button("Check again")).toBeEnabled();
    });

    test("the wallet didn't replace it: both can go through, and nobody says that nothing was sent", () => {
      show({ phase: "paused", state: paused(ERROR_CODES.NONCE_IGNORED) });
      expect(alert()).toHaveTextContent("Your wallet didn't replace the earlier transaction");
      expect(alert()).toHaveTextContent("both can go through");
      expect(alert()).not.toHaveTextContent("The money is");
      expect(alert()).not.toHaveTextContent("We can't tell");
      expect(button("Check again")).toBeEnabled();
      expect(button("Send again anyway")).toBeEnabled();
      noButton("Retry");
    });

    test("isn't final yet: not called a failure, and Retry keeps waiting", () => {
      show({ phase: "paused", state: paused(ERROR_CODES.NOT_FINAL) });
      expect(alert()).toHaveTextContent("Waiting for the network");
      expect(button("Retry")).toBeEnabled();
    });

    test("while it waits for that, the step says what for", () => {
      const stage = "Waiting until Ethereum has confirmed an earlier transaction for good…";
      const state = makeRun({ status: "executing" });
      show({ phase: "running", state, liveProgress: { [state.plan[0].id]: { stage } } });
      expect(text(steps()[0])).toContain(stage);
    });
  });

  test("what was sent for a Safe's step may still go through: said next to Skip", () => {
    const MAY_GO_THROUGH = "What was sent may still go through, also after you skip this step.";
    const state = waitingRun(neverPosted(), ERROR_CODES.TIMEOUT);
    const attempt = { nonce: 5, startedAt: 1, sent: [{ hash: `0x${"4".repeat(64)}` as const, isFinalCall: true }] };
    const plan = state.plan.map((step) => {
      if (step.status !== "failed" || step.execution?.via !== "safe") return step;
      return { ...step, attempt, execution: { ...step.execution, threshold: 1 } };
    });
    const { update } = show({ phase: "paused", state: { ...state, plan } });
    expect(button("Skip and continue")).toBeEnabled();
    expect(document.body).toHaveTextContent(MAY_GO_THROUGH);
    update({ phase: "paused", state: paused(ERROR_CODES.USER_REJECTED) });
    expect(document.body).not.toHaveTextContent(MAY_GO_THROUGH);
  });

  test("one owner and a send nobody can tell about: Skip also says that it may still go through", () => {
    const MAY_GO_THROUGH = "What was sent may still go through, also after you skip this step.";
    const state = waitingRun(neverPosted(), ERROR_CODES.SEND_UNCERTAIN);
    const attempt = { nonce: 5, startedAt: 1, sent: [{ hash: `0x${"4".repeat(64)}` as const, isFinalCall: true }] };
    const plan = state.plan.map((step) => {
      if (step.status !== "failed" || step.execution?.via !== "safe") return step;
      return { ...step, attempt, execution: { ...step.execution, threshold: 1 } };
    });
    show({ phase: "paused", state: { ...state, plan } });
    expect(button("Skip and continue")).toBeEnabled();
    expect(document.body).toHaveTextContent(MAY_GO_THROUGH);
  });

  test("money in a bridge is on its way", () => {
    const plan = withSteps({ status: "success" }, failure(ERROR_CODES.ATTESTATION_TIMEOUT));
    show({ phase: "paused", state: makeRun({ status: "paused", currentStepIndex: 1, plan }) });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("4,019.56 USDC is on its way from Arbitrum One to Base.");
    // Its usual text sends people to History to resume, which is what this page does.
    expect(alert).not.toHaveTextContent(/history page/i);
  });

  describe("saved by the first version, without inputs for the wait and the claim", () => {
    const stoppedAt = (id: string, over: Partial<TransactionStep> = {}) => {
      const state = firstVersionClaim({ status: "pending" });
      const plan = state.plan.map((step) =>
        step.id === id ? ({ ...step, ...failure(ERROR_CODES.USER_REJECTED), ...over } as TransactionStep) : step,
      );
      return { ...state, plan };
    };
    const onItsWay = "100 USDC is on its way from OP Mainnet to Base.";

    test("a claim that stopped: what it gives is on its way", () => {
      show({ phase: "paused", state: stoppedAt("claim") });
      expect(screen.getByRole("alert")).toHaveTextContent(onItsWay);
      expect(document.body.textContent).not.toMatch(/NaN|undefined/);
    });

    test("a wait that stopped: what its claim gives, because the wait itself was saved with 0", () => {
      show({ phase: "paused", state: stoppedAt("wait", { outputToken: savedUsdc(0) }) });
      expect(screen.getByRole("alert")).toHaveTextContent(onItsWay);
      expect(document.body.textContent).not.toMatch(/NaN|undefined/);
    });

    test("the bridge carried less than planned: no amount either", () => {
      show({ phase: "paused", state: firstVersionCutClaim(failure(ERROR_CODES.USER_REJECTED)) });
      expect(screen.getByRole("alert")).toHaveTextContent("Transaction cancelled");
      expect(screen.getByRole("alert")).not.toHaveTextContent("on its way");
      expect(text(region("The destination receives"))).toContain("Less than planned");
    });

    test.each(["claim", "wait"])("one bridge was skipped: no amount, because it isn't known (%s)", (id) => {
      const state = stoppedAt(id);
      const skipped = { ...state.plan[0], id: "other", status: "skipped" as const };
      show({ phase: "paused", state: { ...state, plan: [skipped, ...state.plan] } });
      expect(screen.getByRole("alert")).toHaveTextContent("Transaction cancelled");
      expect(screen.getByRole("alert")).not.toHaveTextContent("on its way");
      expect(document.body.textContent).not.toMatch(/NaN|undefined/);
    });
  });

  test("missing wallet: 'Connect 0x7A3f..C8E2 to continue.' and no Retry; Skip only when the rest doesn't need it", async () => {
    const view = { phase: "paused", state: paused(ERROR_CODES.USER_REJECTED), missingSigners: [MISSING] } as const;
    const { update } = show({ ...view, missingSigners: [MISSING], canSkip: false });
    expect(screen.getByText("Connect 0x7A3f..C8E2 to continue.")).toBeInTheDocument();
    noButton("Retry");
    noButton("Skip and continue");

    update({ ...view, missingSigners: [MISSING], canSkip: true });
    expect(screen.getByText("Connect 0x7A3f..C8E2 to retry this step.")).toBeInTheDocument();
    noButton("Retry");
    await userEvent.click(button("Skip and continue"));
    expect(run.actions.skip).toHaveBeenCalledWith("run-1");
  });

  test("an earlier try that may have been sent: no place, also when the last one was rejected", () => {
    const attempt = { startedAt: 1, sent: [{ hash: HASH as `0x${string}`, isFinalCall: true }] };
    const { update } = show({ phase: "paused", state: paused(ERROR_CODES.USER_REJECTED, { attempt }) });
    const alert = () => screen.getByRole("alert");
    expect(alert()).not.toHaveTextContent("The money is");
    expect(alert()).toHaveTextContent(
      "We can't tell if an earlier try was sent, so check your wallet's activity first.",
    );
    expect(within(steps()[0]).getByRole("link", { name: /View tx/ })).toHaveAttribute(
      "href",
      `https://arbiscan.io/tx/${HASH}`,
    );
    // Its usual text says that nothing was sent.
    update({ phase: "paused", state: paused(ERROR_CODES.SWAP_ROUTE_FAILED, { attempt }) });
    expect(alert()).not.toHaveTextContent("Nothing was sent");
    update({ phase: "paused", state: paused(ERROR_CODES.INSUFFICIENT_INPUT_BALANCE) });
    expect(alert()).not.toHaveTextContent("The money is");
    update({ phase: "paused", state: paused(ERROR_CODES.SAFE_CONFIRMATION_TIMEOUT) });
    expect(alert()).not.toHaveTextContent("The money is");
  });

  test("while the wallets reconnect after a reload, none is called missing", () => {
    wallet.status = "reconnecting";
    show({ phase: "paused", state: paused(ERROR_CODES.USER_REJECTED), missingSigners: [MISSING] });
    expect(screen.queryByText(/^Connect 0x/)).not.toBeInTheDocument();
    expect(button("Retry")).toBeDisabled();
  });

  test("a run that stopped without an error, such as a closed tab, has Resume", async () => {
    show({ phase: "paused", state: makeRun({ plan: withSteps({ status: "executing" }) }) });
    expect(text(steps()[0])).toMatch(/^Interrupted: Swap /); // not "Busy"
    expect(heading()).toHaveTextContent("Consolidation paused");
    expect(screen.queryByText(/The money is/)).not.toBeInTheDocument();
    noButton("Skip and continue");
    await userEvent.click(button("Resume"));
    expect(run.actions.resume).toHaveBeenCalledWith("run-1");
  });

  test.each<[string, Partial<TransactionStep>, "resume" | "retry" | "skip", string]>([
    ["Resume", { status: "executing" }, "resume", "Resume anyway"],
    ["Retry", failure(ERROR_CODES.RPC_ERROR), "retry", "Retry anyway"],
    ["Skip and continue", failure(ERROR_CODES.RPC_ERROR), "skip", "Skip and continue anyway"],
  ])(
    "a run that may still be running in a tab of an older version: says so, and %s asks for a second click",
    async (name, step, action, again) => {
      show({ phase: "paused", state: makeRun({ plan: withSteps(step) }), canSkip: true, mayRunInOlderTab: true });
      expect(
        screen.getByText(
          "This may still be running in another tab with an older version of Octocash. Close other Octocash tabs, then resume.",
        ),
      ).toBeInTheDocument();
      await userEvent.click(button(name));
      expect(run.actions[action]).not.toHaveBeenCalled();
      await userEvent.click(button(again));
      expect(run.actions[action]).toHaveBeenCalledTimes(1);
    },
  );

  test("other runs go on at the first click, without that line", async () => {
    show({ phase: "paused", state: makeRun({ plan: withSteps({ status: "executing" }) }) });
    expect(screen.queryByText(/older version of Octocash/)).not.toBeInTheDocument();
    await userEvent.click(button("Resume"));
    expect(run.actions.resume).toHaveBeenCalledTimes(1);
  });

  test("full storage: History, where old runs can be deleted, is linked; on review too", () => {
    const { update } = show({ phase: "paused", state: paused(ERROR_CODES.RUN_NOT_SAVED) });
    expect(screen.getByText(/storage is full, so nothing was sent/)).toHaveTextContent(
      "Your browser's storage is full, so nothing was sent. Delete old runs in History, then try again.",
    );
    expect(screen.getByRole("link", { name: "History" })).toHaveAttribute("href", "/history");

    update({
      phase: "review",
      state: makeRun({ status: "ready" }),
      startError:
        "We couldn't save this run. Your browser's storage is full, so nothing was sent. Delete old runs in History, then try again.",
    });
    expect(screen.getByRole("link", { name: "History" })).toHaveAttribute("href", "/history");
  });

  test("saved runs that can't be read aren't called full", () => {
    localStorage.setItem("octocash:consolidations", "{not json");
    try {
      show({ phase: "paused", state: paused(ERROR_CODES.RUN_NOT_SAVED) });
      expect(
        screen.getByText(
          "Your saved runs couldn't be read, so nothing was sent. Check that your browser lets this site store data, then try again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(/full/)).not.toBeInTheDocument();
    } finally {
      localStorage.removeItem("octocash:consolidations");
    }
  });

  test("while it goes on again both buttons are disabled, and an error after that is shown", () => {
    const state = paused(ERROR_CODES.USER_REJECTED);
    const { update } = show({ phase: "paused", state, isStarting: true });
    expect(button(/Starting/)).toBeDisabled();
    expect(button("Skip and continue")).toBeDisabled();
    update({ phase: "paused", state, startError: "Connect your wallet to continue." });
    expect(screen.getByText("Connect your wallet to continue.")).toBeInTheDocument();
    expect(button("Retry")).toBeEnabled();
  });

  test("a record of an older version, without prices or owner, shows and resumes", async () => {
    const state = makeRun({ status: "paused", plan: withSteps(failure(ERROR_CODES.RPC_ERROR)) });
    delete state.prices;
    delete state.destinationIsOwn;
    wallet.connected = [];
    show({ phase: "paused", state });
    expect(screen.queryByText("External")).not.toBeInTheDocument();
    expect(region("The destination receives")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/NaN|undefined/);
    await userEvent.click(button("Retry"));
    expect(run.actions.retry).toHaveBeenCalledWith("run-1");
  });
});

describe("done", () => {
  test("done and partly done titles; Railgun shows the one-hour notice", () => {
    const complete = makeRun({ status: "completed", plan: PLAN.map(succeeded), results: {} });
    const { update } = show({ phase: "done", state: complete });
    expect(heading()).toHaveTextContent("Consolidation complete");
    expect(screen.getByText("All in one place. Nice haul.")).toBeInTheDocument();
    expect(line("You used")).toBe("$5,276.42");
    expect(line("Total cost")).toBe("~$6.71"); // the gas that was really paid isn't saved
    expect(line("You received")).toBe("$5,269.75");
    expect(text(region("You received"))).toContain("5,269.75 USDC");
    expect(screen.getByRole("link", { name: "Back to dashboard" })).toHaveAttribute("href", "/dashboard");
    expect(screen.getByRole("link", { name: "View in History" })).toHaveAttribute("href", "/history");
    expect(screen.queryByText("Privacy screening in progress")).not.toBeInTheDocument();

    const skipped = PLAN.map((step): TransactionStep => ({ ...step, status: "skipped" }));
    update({ phase: "done", state: makeRun({ status: "partial", plan: skipped }) });
    expect(heading()).toHaveTextContent("Partly complete");
    expect(line("Not moved")).toBe("-$4,026.23");
    expect(line("You received")).toBe("$1,250.19");
    expect(text(within(region("You used")).getAllByRole("listitem")[0])).toContain("Not moved");
    expect(text(steps()[0])).toContain("Skipped");

    const shield = makeStep({ id: "sh", type: "shield", inputTokens: [usdcBase(10)], outputToken: usdcBase(9.97) });
    const private_ = makeRun({
      status: "completed",
      plan: [shield],
      sourceTokens: [usdcBase(10)],
      destinationToken: { ...usdcBase(0), walletAddress: zeroAddress, railgunAddress: `0zk1${"q".repeat(123)}` },
      destinationIsOwn: undefined,
    });
    const failedShield = { ...shield, status: "failed" as const };
    update({ phase: "done", state: { ...private_, status: "partial", plan: [failedShield] } });
    expect(screen.queryByText("Privacy screening in progress")).not.toBeInTheDocument();
    update({ phase: "done", state: private_ });
    expect(screen.getByText("Privacy screening in progress")).toBeInTheDocument();
    expect(screen.getByText(/takes about 1 hour/)).toBeInTheDocument();
    expect(screen.queryByText("External")).not.toBeInTheDocument();
    update({ phase: "done", state: { ...private_, updatedAt: Date.now() - 24 * 3_600_000 } });
    expect(screen.queryByText("Privacy screening in progress")).not.toBeInTheDocument();
  });

  test("partly done says where money stopped halfway", () => {
    const plan = withSteps({ status: "success" }, { status: "success" }, { status: "skipped" });
    show({ phase: "done", state: makeRun({ status: "partial", plan }) });
    expect(screen.getByText(/4,019\.56 USDC left Arbitrum One but wasn't claimed on Base/)).toBeInTheDocument();
  });
});

describe("done, but not everything is certain or arrived", () => {
  test("a token that planning left out: not 'Everything arrived'", () => {
    const left = makeToken(USDC_ARB, 5_000_000n, ARB);
    const state = makeRun({
      status: "completed",
      plan: PLAN.map(succeeded),
      sourceTokens: [eth, usdcBase(1250.19), left],
    });
    show({ phase: "done", state });
    expect(screen.queryByText("Everything arrived")).not.toBeInTheDocument();
    expect(text(region("Steps"))).toContain("Some tokens were left out");
    expect(line("Not moved")).toBe("-$5.00");
  });

  test("a part of a token that stays: how much next to it, and afterwards the reason behind an (i)", async () => {
    const usdt = (amount: bigint) => makeToken(USDC_ARB, amount, ARB, { symbol: "USDT" });
    const sourceTokens = [usdt(1_200_000_000n), usdcBase(1250.19)];
    const plan = withSteps({ inputTokens: [usdt(800_000_000n)] });
    const first = () => within(region(/^You use/)).getAllByRole("listitem")[0];
    const { update } = show(draft({ plan, sourceTokens }));
    expect(text(first())).toContain("400 stays here");
    expect(within(first()).queryByRole("button", { name: /^About/ })).not.toBeInTheDocument();

    update({ phase: "done", state: makeRun({ status: "completed", plan: plan.map(succeeded), sourceTokens }) });
    expect(text(first())).toContain("400 stayed");
    expect(text(first())).not.toContain("in this wallet");
    await userEvent.click(within(first()).getByRole("button", { name: "About USDT: 400 stayed" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("400 USDT stayed in this wallet.");
  });

  test("a skipped step that may have been sent", () => {
    const plan = withSteps(
      { ...failure(ERROR_CODES.TIMEOUT), status: "skipped", transactionHash: HASH },
      { status: "skipped" },
      { status: "skipped" },
    );
    show({ phase: "done", state: makeRun({ status: "partial", plan }) });
    expect(text(region("Steps"))).toContain("Checking if everything arrived");
    expect(line("You received")).toBe("At least 1,250.19 USDC");
    for (const label of ["Not moved", "Total cost", "Fees and price changes", "Network fees"])
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    expect(text(region("You received"))).toContain("At least 1,250.19 USDC");
    expect(text(within(region("You used")).getAllByRole("listitem")[0])).toContain("Checking");
    // Only for a moment, so nothing has to be done.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(text(steps()[0])).toContain("Checking");
    expect(document.body.textContent).not.toMatch(/[Cc]heck (if|your|that) /);
    expect(within(steps()[0]).getByRole("link", { name: /View tx/ })).toBeInTheDocument();
  });

  describe("what the chain says about a skipped step", () => {
    const plan = () =>
      withSteps(
        { ...failure(ERROR_CODES.TIMEOUT), status: "skipped", transactionHash: HASH },
        { status: "skipped" },
        { status: "skipped" },
      );
    const showWith = async (answer: object) => {
      looks.answer = answer;
      show({ phase: "done", state: makeRun({ status: "partial", plan: plan() }) });
      await waitFor(() => expect(document.body.textContent).not.toContain("Checking"));
      expect(document.body.textContent).not.toMatch(/can't tell|not sure|not certain/i);
    };
    afterEach(() => {
      looks.answer = undefined;
    });

    test("it went through: a done step with its transaction, and nothing to check", async () => {
      await showWith({ kind: "sent", hash: `0x${"cd".repeat(32)}`, isFinal: true });
      expect(text(steps()[0])).toContain("This went through after you skipped it.");
      expect(within(steps()[0]).getByRole("link", { name: /View tx/ })).toHaveAttribute(
        "href",
        expect.stringContaining("cdcd"),
      );
    });

    test("it can't go through any more: nothing was sent, and the tokens stayed", async () => {
      await showWith({ kind: "not-sent" });
      expect(text(steps()[0])).toContain("Nothing was sent.");
      expect(text(region("Steps"))).toContain("Some steps were skipped");
      expect(text(within(region("You used")).getAllByRole("listitem")[0])).toContain("Not moved");
    });

    test("not sent so far: it can still go through, so it isn't called not sent", async () => {
      await showWith({ kind: "waiting" });
      expect(text(region("Steps"))).toContain("Not everything has been sent yet");
      expect(screen.getByRole("alert")).toHaveTextContent("It can still go through, so don't send it again yet.");
      expect(document.body.textContent).not.toContain("Nothing was sent");
    });

    test("only a part of a token isn't sent yet: how much, and why not to send it again", async () => {
      await showWith({ kind: "part", moved: [{ token: eth.token, amount: eth.amount / 2n }] });
      const row = within(region("You used")).getAllByRole("listitem")[0];
      await userEvent.click(within(row).getByRole("button", { name: "About ETH: 0.42105 not sent yet" }));
      expect(screen.getByRole("dialog")).toHaveTextContent("It can still go through, so don't send it again yet.");
    });

    test("only a part went through: says so, and that the rest can still come", async () => {
      await showWith({ kind: "part", moved: [] });
      expect(screen.getByRole("alert")).toHaveTextContent("It can still go through, so don't send it again yet.");
      expect(text(steps()[0])).toContain("Some of it went through.");
      expect(document.body.textContent).not.toMatch(/[Cc]heck (if|your|that) /);
    });
  });

  test("on the way to Gnosis: it arrives by itself, and there is nothing to claim", () => {
    const usdc = makeToken(USDC_BASE, 50_000_000n, 1);
    const onGnosis = makeToken(USDC_BASE, 50_000_000n, 100, { provenance: "b" });
    const plan = [
      makeStep({ id: "b", type: "gnosis-bridge", chainId: 1, inputTokens: [usdc], outputToken: onGnosis }),
      makeStep({
        id: "w",
        type: "gnosis-wait",
        chainId: 100,
        status: "skipped",
        inputTokens: [onGnosis],
        outputToken: onGnosis,
      }),
    ];
    show({
      phase: "done",
      state: makeRun({ status: "partial", sourceTokens: [usdc], destinationToken: onGnosis, plan }),
    });
    expect(screen.getByRole("alert")).toHaveTextContent("50 USDC left Ethereum and arrives by itself on Gnosis.");
    // That is also true when this is opened much later.
    expect(document.body.textContent).not.toMatch(/still on its way|not arrived/i);
    expect(document.body.textContent).not.toMatch(/claim/i);
    expect(document.body.textContent).not.toContain("Not moved");
  });
});

describe("what isn't there", () => {
  test("an unknown id: 'This plan is no longer open'", () => {
    const { update } = show(NOTHING, "nope");
    expect(run.askedFor.at(-1)).toBe("nope");
    expect(heading()).toHaveTextContent("This plan is no longer open");
    expect(screen.getByRole("link", { name: "Go to dashboard" })).toHaveAttribute("href", "/dashboard");
    update(NOTHING);
    expect(heading()).toHaveTextContent("This plan is no longer open");
  });

  test("after a reload the plan that wasn't started is asked for again, once the wallets are back", () => {
    const { request } = draft();
    saveDraft(request as RunRequest);
    wallet.status = "reconnecting";
    const { update } = show(NOTHING, "run-1");
    // Looks like planning from the start: one loading state, not two. Nothing can be changed yet.
    expect(heading()).toHaveTextContent("Review consolidation");
    expect(screen.getByRole("status", { name: "Loading transaction plan" })).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    noButton("Change");
    expect(screen.queryByText("This plan is no longer open")).not.toBeInTheDocument();
    expect(run.actions.openDraft).not.toHaveBeenCalled();
    wallet.status = "connected";
    update(NOTHING);
    expect(run.actions.openDraft).toHaveBeenCalledExactlyOnceWith(request);
  });

  test("before hydration it only says that it is loading", () => {
    const html = renderToString(page());
    expect(html).not.toContain("no longer open");
    expect(html).toContain("Loading");
  });

  test("a run that may be running in another tab isn't called paused yet", () => {
    show({ phase: "paused", state: makeRun(), isChecking: true });
    expect(screen.queryByText("Consolidation paused")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Loading");
    noButton("Resume");
  });

  test("focus goes to the heading when the page opens", async () => {
    show(draft());
    await waitFor(() => expect(heading()).toHaveFocus());
  });
});

describe("payments", () => {
  const OP = 10;
  const USDT_OP = "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58" as Address;
  const PAID = 2_000_000_000n;
  const TO = "0x9E21..D4aa"; // EXTERNAL, as the page shortens it
  /** $756.38 */
  const ethArb = makeToken(zeroAddress, 158_200_000_000_000_000n, ARB, { symbol: "ETH", decimals: 18 });
  const held = usdcBase(1250.42);
  const claimed = (amount: number) => usdcBase(amount, { provenance: "claim" });
  const usdt = (amount: number) =>
    makeToken(USDT_OP, BigInt(Math.round(amount * 1e6)), OP, { symbol: "USDT", decimals: 6 });
  const error = (code: ErrorCode, missing?: bigint) => {
    const [title, message] = getErrorMessage(code);
    return { code, title, message, recoverable: true, timestamp: 1, ...(missing === undefined ? {} : { missing }) };
  };
  const sentOnce = {
    nonce: 5,
    startedAt: 1,
    sent: [{ hash: HASH as `0x${string}`, isFinalCall: true }],
    reported: true,
  };

  /** Pays 2,000 USDC on Base to EXTERNAL from WALLET: 1,250.42 are there already, 0.1582 ETH on Arbitrum brings the rest. */
  function payPlan(arrived = 756.33, pay: Partial<TransactionStep> = {}, isGathered = false): TransactionStep[] {
    const done = isGathered ? ({ status: "success" } as const) : {};
    return [
      {
        ...makeStep({
          id: "burn",
          type: "route",
          status: "pending",
          estimatedGas: gas,
          inputTokens: [ethArb],
          outputToken: usdcBase(756.33, { provenance: "burn" }),
          ...done,
        }),
        route: {
          mode: "allowance-holder",
          legs: [],
          ending: { kind: "burn", destinationChainId: BASE, mintRecipient: WALLET },
        },
      } as unknown as TransactionStep,
      makeStep({
        id: "wait",
        type: "attestation",
        status: "pending",
        chainId: BASE,
        inputTokens: [usdcBase(756.33, { provenance: "burn" })],
        outputToken: usdcBase(756.33, { provenance: "wait" }),
        ...done,
      }),
      makeStep({
        id: "claim",
        type: "claim",
        status: "pending",
        chainId: BASE,
        estimatedGas: gas,
        inputTokens: [usdcBase(756.33, { provenance: "burn" })],
        outputToken: claimed(arrived),
        ...done,
      }),
      makeStep({
        id: "pay",
        type: "transfer",
        status: "pending",
        chainId: BASE,
        estimatedGas: gas,
        inputTokens: [held, claimed(arrived)],
        outputToken: usdcBase(2000, { walletAddress: EXTERNAL, provenance: "pay" }),
        exactAmount: PAID,
        ...pay,
      }),
    ];
  }
  const payRun = (over: Partial<ConsolidationState> = {}) =>
    makeRun({
      kind: "payment",
      sourceTokens: [ethArb, held],
      destinationToken: usdcBase(0),
      payment: { recipient: EXTERNAL, amount: PAID },
      plan: payPlan(),
      ...over,
    });
  function payDraft(view: Partial<RunView> = {}) {
    const state = payRun({ status: "ready" });
    delete state.prices;
    delete state.destinationIsOwn;
    const payRequest: RunRequest = {
      ...request(state),
      kind: "payment",
      payment: { recipient: EXTERNAL, amount: PAID },
    };
    return { ...NOTHING, phase: "review" as const, state, request: payRequest, ...view };
  }
  /** Paused at the payment: 746.38 came in instead of 756.33, so it is 3.20 short. */
  const short = (over: Partial<ConsolidationState> = {}) =>
    payRun({
      status: "paused",
      currentStepIndex: 3,
      plan: payPlan(746.38, { status: "failed", error: error(ERROR_CODES.PAYMENT_SHORTFALL, 3_200_000n) }, true),
      ...over,
    });
  const unsure = (pay: Partial<TransactionStep> = {}, over: Partial<ConsolidationState> = {}) =>
    payRun({
      status: "paused",
      currentStepIndex: 3,
      plan: payPlan(
        756.33,
        { status: "failed", error: error(ERROR_CODES.PAYMENT_UNCERTAIN), attempt: sentOnce, ...pay },
        true,
      ),
      ...over,
    });
  const alert = () => screen.getByRole("alert");
  const alertButtons = () =>
    within(alert())
      .queryAllByRole("button")
      .map((b) => b.textContent);

  beforeEach(() => {
    live.prices = { ...PRICES, [priceKey(ethArb)]: 4781.18, [priceKey(usdt(0))]: 1 };
  });

  describe("the same payment had arrived already", () => {
    const paidBefore = [
      {
        id: "a",
        hash: `0x${"ab".repeat(32)}` as `0x${string}`,
        chainId: BASE,
        from: WALLET,
        at: Date.UTC(2026, 11, 17, 10),
        isLanded: true,
      },
    ];
    const arrived = { ...error(ERROR_CODES.EARLIER_SEND_LANDED), title: "This payment already arrived", paidBefore };
    const alert = () => screen.getByRole("alert");

    test("says what arrived, where, from whom and when, with a link; the main button ends it, the other pays again", async () => {
      show({ phase: "paused", state: unsure({ error: arrived }) });
      expect(heading()).toHaveTextContent("Payment paused");
      expect(alert()).toHaveTextContent("This payment already arrived");
      expect(alert()).toHaveTextContent(
        /2,000\.00 USDC arrived at 0x\w{4}\.\.\w{4} on Base from 0x1234\.\.7890, Dec 17/,
      );
      expect(alert()).toHaveTextContent("Nothing new was sent.");
      expect(alert()).not.toHaveTextContent("some of the same tokens");
      expect(within(alert()).getByRole("link", { name: "View transaction" })).toHaveAttribute(
        "href",
        `https://basescan.org/tx/${paidBefore[0].hash}`,
      );
      noButton("Retry");
      noButton("Skip and continue");
      await userEvent.click(button("Close, it's paid"));
      expect(run.actions.closeAsPaid).toHaveBeenCalledExactlyOnceWith("run-1");
      expect(run.actions.goOnAnyway).not.toHaveBeenCalled();
      await userEvent.click(button("Send a second payment"));
      expect(run.actions.goOnAnyway).toHaveBeenCalledExactlyOnceWith("run-1");
      expect(run.actions.retry).not.toHaveBeenCalled();
    });

    test("without the wallet it can still be closed", () => {
      show({ phase: "paused", state: unsure({ error: arrived }), missingSigners: [WALLET] });
      expect(button("Close, it's paid")).toBeEnabled();
      expect(button("Send a second payment")).toBeDisabled();
    });

    test("the closed run says it too, and not that it sent nothing: its swaps went through", () => {
      const state = withAlreadyPaid(
        unsure({ error: arrived, attempt: undefined, transactionHash: undefined }),
      ) as ConsolidationState;
      expect(state.plan.map(({ status }) => status)).toEqual(["success", "success", "success", "skipped"]);
      show({ phase: "done", state });
      expect(heading()).toHaveTextContent("This payment had already arrived");
      expect(alert()).toHaveTextContent(/2,000\.00 USDC arrived at .* This run didn't pay them\./);
      // They did receive it, from another one.
      expect(line("They received")).toBe("Nothing from this run");
      expect(document.body).not.toHaveTextContent(/sent nothing|nothing (more )?was sent/i);
    });

    test("the closed run, when a try of its own may still go through: it doesn't say that it didn't pay", () => {
      const tries = { at: 1, hashes: [`0x${"cd".repeat(32)}` as const], sameNonce: false };
      const before = unsure({ error: arrived });
      const payment = { ...(before.payment as NonNullable<ConsolidationState["payment"]>), earlierTries: [tries] };
      const state = withAlreadyPaid({ ...before, payment }) as ConsolidationState;
      show({ phase: "done", state });
      expect(alert()).toHaveTextContent("A try of this run may still go through too.");
      expect(document.body).not.toHaveTextContent(/didn't pay|sent nothing|nothing (more )?was sent/i);
    });
  });

  test("a payment that a node shows waiting: the text says so, and Check again looks without sending", async () => {
    const waiting = {
      ...error(ERROR_CODES.PAYMENT_UNCERTAIN),
      title: "This payment is still waiting",
      isWaiting: true as const,
    };
    show({ phase: "paused", state: unsure({ error: waiting }) });
    expect(screen.getByRole("alert")).toHaveTextContent("This payment is still waiting");
    await userEvent.click(button("Check again"));
    expect(run.actions.retry).toHaveBeenCalledWith("run-1");
    expect(run.actions.sendPaymentAgain).not.toHaveBeenCalled();
    expect(button("Send again")).toBeEnabled();
  });

  test("review: 'Review payment', 'They receive exactly', 'Stays in', button 'Send 2,000.00 USDC'", async () => {
    show(payDraft());
    expect(heading()).toHaveTextContent("Review payment");

    const receives = region("They receive exactly");
    expect(text(receives)).toContain("2,000.00 USDC");
    expect(within(receives).getByText("External")).toBeInTheDocument();
    expect(within(receives).getByText(EXTERNAL)).toBeInTheDocument();

    expect(line("You use")).toBe("$2,006.80");
    expect(line("Total cost")).toMatch(/^~\$0\.\d\d$/);
    expect(line("Stays in 0x1234..7890")).toBe("~6.75 USDC");
    expect(line("They receive exactly")).toBe("2,000.00 USDC");
    expect(text(steps().at(-1) ?? null)).toContain(`Send 2,000.00 USDC ($2,000.00) to ${TO} on Base`);
    expect(screen.getByText("Your wallet will ask you to confirm each transaction.")).toBeInTheDocument();

    expect(buttons()).toHaveLength(1);
    await userEvent.click(button("Send 2,000.00 USDC"));
    expect(run.actions.start).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["the address has", undefined],
    ["was typed", "alice.eth"],
  ])("review: the ENS name that %s, as a link to the explorer", (_, recipientName) => {
    if (!recipientName) ens.names[EXTERNAL] = "alice.eth";
    const view = payDraft();
    const payment = { recipient: EXTERNAL, amount: PAID, ...(recipientName ? { recipientName } : {}) };
    show({
      ...view,
      state: { ...(view.state as ConsolidationState), payment },
      request: { ...(view.request as RunRequest), payment },
    });
    const receives = region("They receive exactly");
    expect(within(receives).getByText("External")).toBeInTheDocument();
    expect(text(steps().at(-1) ?? null)).toContain("Send 2,000.00 USDC ($2,000.00) to alice.eth on Base");
    expect(within(receives).queryByText(EXTERNAL)).not.toBeInTheDocument();
    const link = { name: /^alice\.eth on the block explorer/ };
    for (const place of [receives, steps().at(-1) as HTMLElement])
      expect(within(place).getByRole("link", link)).toHaveAttribute("href", `https://basescan.org/address/${EXTERNAL}`);
    expect(within(receives).queryByRole("button")).not.toBeInTheDocument();
  });

  test("once it started: the short recipient, as a link to the explorer", () => {
    show({ phase: "paused", state: short(), canSkip: false });
    const receives = region("They receive exactly");
    expect(within(receives).getByText("External")).toBeInTheDocument();
    expect(within(receives).queryByText(EXTERNAL)).toBeNull();

    expect(within(receives).getByRole("link")).toHaveTextContent(TO);
    expect(within(receives).getByRole("link")).toHaveAttribute("href", `https://basescan.org/address/${EXTERNAL}`);
  });

  test("External follows the saved mark, whatever is connected now; without a mark, the wallets connected", () => {
    const marked = (recipientIsOwn?: boolean) =>
      short({
        payment: { recipient: EXTERNAL, amount: PAID, ...(recipientIsOwn === undefined ? {} : { recipientIsOwn }) },
      });
    const { update } = show({ phase: "paused", state: marked(true), canSkip: false });
    expect(within(region("They receive exactly")).queryByText("External")).toBeNull();

    wallet.connected = [WALLET, EXTERNAL];
    update({ phase: "paused", state: marked(false), canSkip: false });
    expect(within(region("They receive exactly")).getByText("External")).toBeInTheDocument();

    update({ phase: "paused", state: marked(), canSkip: false });
    expect(within(region("They receive exactly")).queryByText("External")).toBeNull();
    wallet.connected = [WALLET];
    update({ phase: "paused", state: marked(), canSkip: false });
    expect(within(region("They receive exactly")).getByText("External")).toBeInTheDocument();
  });

  describe("planned too little", () => {
    const tooLittle = () => {
      const { state: _state, ...view } = payDraft();
      return {
        ...view,
        request: view.request as RunRequest,
        phase: "plan-error" as const,
        planError: "PlanningError: You need 3.2 USDC more for this payment.",
        planMissing: 3_200_000n,
        attemptCount: 1,
      };
    };

    test("the missing amount, and the next token to add for it, which plans again with it", async () => {
      balances.tokens = [usdt(439.01)];
      const view = tooLittle();
      show(view);
      expect(heading()).toHaveTextContent("Review payment");
      expect(screen.getByText("You need 3.20 USDC more")).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("3.2 USDC more for");
      noButton("Try again");

      await userEvent.click(await screen.findByRole("button", { name: "Add 3.24 USDT from OP Mainnet" }));
      expect(run.actions.openDraft).toHaveBeenCalledTimes(1);
      const next = run.actions.openDraft.mock.calls[0][0] as RunRequest;
      expect(next).toMatchObject({ id: view.request.id, payment: view.request.payment });
      expect(next.sourceTokens.slice(0, -1)).toEqual(view.request.sourceTokens);
      expect(next.sourceTokens.at(-1)).toMatchObject({ token: USDT_OP, chainId: OP, amount: 3_232_000n });
      expect(next.form).toMatchObject({ mode: "payment", payment: { extra: "3200000" } });
    });

    test("more of a token that already pays is added to it", async () => {
      const view = tooLittle();
      const held = view.request.sourceTokens.find((t) => t.token === USDC_BASE) as TokenAmount;
      balances.tokens = [{ ...held, amount: held.amount + 10_000_000n }];
      show(view);
      await userEvent.click(await screen.findByRole("button", { name: "Add 3.20 USDC from Base" }));
      const next = run.actions.openDraft.mock.calls[0][0] as RunRequest;
      expect(next.sourceTokens).toHaveLength(view.request.sourceTokens.length);
      expect(next.sourceTokens.find((t) => t.token === USDC_BASE)?.amount).toBe(held.amount + 3_200_000n);
    });

    test("back to the dashboard for another, which raises the target; the only way when nothing covers it", async () => {
      balances.tokens = [usdt(2)];
      show(tooLittle());
      expect(await screen.findByText("Your other tokens don't cover it.")).toBeInTheDocument();
      noButton(/^Add/);
      const back = screen.getByRole("link", { name: "Choose tokens" });
      expect(back).toHaveAttribute("href", "/dashboard");
      await userEvent.click(back);
      expect(run.actions.updateForm).toHaveBeenCalledTimes(1);
      const [scope, raise] = run.actions.updateForm.mock.calls[0] as [
        RunScope,
        (form: typeof EMPTY_FORM) => typeof EMPTY_FORM,
      ];
      expect(scope).toEqual({ kind: "accounts" });
      expect(raise(EMPTY_FORM)).toMatchObject({ mode: "payment", payment: { extra: "3200000" } });
    });
  });

  test.each(["Cancel", "Approve and continue", "leave"])("additional gas review resolves on %s", async (choice) => {
    balances.tokens = [usdt(439.01)];
    run.view = { ...NOTHING, phase: "paused", state: short(), canSkip: false };
    const { unmount } = render(page());
    await userEvent.click(await screen.findByRole("button", { name: "Add 3.24 USDT from OP Mainnet" }));
    const review = run.actions.addTopUp.mock.calls.at(-1)?.[2];
    let answer: Promise<boolean> | undefined;
    act(() => {
      answer = review([makeStep({ id: "gas", type: "gas-topup", inputTokens: [eth], outputToken: eth })]);
    });
    expect(await screen.findByRole("dialog", { name: "Review additional gas" })).toBeInTheDocument();
    if (choice === "leave") unmount();
    else await userEvent.click(button(choice));
    await expect(answer).resolves.toBe(choice === "Approve and continue");
  });
  test("short: 'Nothing has been sent', 'Add 3.24 USDT from OP Mainnet' and 'Keep the money instead'", async () => {
    balances.tokens = [usdt(439.01)];
    show({ phase: "paused", state: short(), canSkip: false });
    expect(heading()).toHaveTextContent("Payment paused");
    expect(alert()).toHaveTextContent("You need 3.20 USDC more");
    expect(alert()).toHaveTextContent(
      `Prices moved while your tokens were on the way. Nothing has been sent to ${TO}, and your 1,996.80 USDC is in your wallet on Base.`,
    );
    expect(alert()).not.toHaveTextContent("Less arrived");

    await userEvent.click(await screen.findByRole("button", { name: "Add 3.24 USDT from OP Mainnet" }));
    expect(run.actions.addTopUp).toHaveBeenCalledWith(
      "run-1",
      { ...usdt(439.01), amount: 3_232_000n },
      expect.any(Function),
    );
    await userEvent.click(button("Keep the money instead"));
    expect(run.actions.keepMoney).toHaveBeenCalledWith("run-1");
    expect(alertButtons()).toEqual(["Add 3.24 USDT from OP Mainnet", "Keep the money instead"]);
    expect(screen.getByText("You can also finish this payment later from History.")).toBeInTheDocument();
    expect(line("They receive exactly")).toBe("2,000.00 USDC");
  });

  test("no single token is enough: only 'Keep the money instead'", async () => {
    balances.tokens = [usdt(2)];
    const { update } = show({ phase: "paused", state: short(), canSkip: false });
    expect(
      await screen.findByText(
        "None of your tokens is enough on its own. Add funds to one of your wallets, then open this page again.",
      ),
    ).toBeInTheDocument();
    expect(alertButtons()).toEqual(["Keep the money instead"]);

    // Until the balances of now are in, nothing is offered or called missing.
    balances.isTotalReady = false;
    balances.tokens = [usdt(439.01)];
    update({ phase: "paused", state: short(), canSkip: false });
    expect(screen.queryByText(/None of your tokens/)).not.toBeInTheDocument();
    noButton(/Add 3.24/);
  });

  test("uncertain: 'Send again' and 'It was sent'; no button sends on its own", async () => {
    run.actions.confirmPaid.mockResolvedValue(false);
    const { update } = show({ phase: "paused", state: unsure(), canSkip: false });
    expect(heading()).toHaveTextContent("Payment paused");
    expect(alert()).toHaveTextContent("We can't tell if this payment was sent");
    expect(alert()).toHaveTextContent("Check your wallet's activity before sending again.");
    expect(alertButtons()).toEqual(["Send again", "It was sent"]);
    for (const action of Object.values(run.actions)) expect(action).not.toHaveBeenCalled();

    // It asks a second time, and only that answer sends.
    await userEvent.click(button("Send again"));
    expect(
      await screen.findByText(
        "We can't stop the first payment. If it went through, or still does, both arrive and they are paid twice.",
      ),
    ).toBeInTheDocument();
    expect(run.actions.sendPaymentAgain).not.toHaveBeenCalled();
    await userEvent.click(button("Cancel"));
    expect(screen.queryByText(/paid twice/)).not.toBeInTheDocument();
    await userEvent.click(button("Send again"));
    await userEvent.click(await screen.findByRole("button", { name: "Send again anyway" }));
    expect(run.actions.sendPaymentAgain).toHaveBeenCalledExactlyOnceWith("run-1");

    // "It was sent" asks for the hash and has it checked.
    await userEvent.click(button("It was sent"));
    const field = screen.getByRole("textbox", { name: "Transaction hash" });
    await userEvent.click(button("Check"));
    expect(run.actions.confirmPaid).not.toHaveBeenCalled();
    expect(screen.getByText(/Enter the transaction hash/)).toBeInTheDocument();
    await userEvent.type(field, HASH);
    await userEvent.click(button("Check"));
    expect(run.actions.confirmPaid).toHaveBeenCalledWith("run-1", HASH);
    update({ phase: "paused", state: unsure(), canSkip: false, startError: "We couldn't check this transaction." });
    expect(screen.getByText("We couldn't check this transaction.")).toBeInTheDocument();
    expect(run.actions.retry).not.toHaveBeenCalled();
    noButton("Close this payment");
  });

  test("done: 'Sent 2,000.00 USDC' and Copy transaction link", async () => {
    const state = payRun({
      status: "completed",
      plan: payPlan(756.33, { status: "success" }, true),
      payment: { recipient: EXTERNAL, amount: PAID, outcome: "paid" },
    });
    state.results.pay = { ...state.results.pay, transactionHash: HASH };
    show({ phase: "done", state });
    expect(heading()).toHaveTextContent("Sent 2,000.00 USDC");
    expect(screen.getByText("Your payment arrived.")).toBeInTheDocument();
    expect(screen.getByText("Payment complete")).toBeInTheDocument();
    expect(line("You used")).toBe("$2,006.80");
    expect(line("Stayed in 0x1234..7890")).toBe("6.75 USDC");
    expect(line("They received")).toBe("2,000.00 USDC");
    expect(text(region("They received"))).toContain("2,000.00 USDC");
    expect(text(steps().at(-1) ?? null)).toContain(`Sent 2,000.00 USDC ($2,000.00) to ${TO}`);

    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(button("Copy transaction link"));
    expect(writeText).toHaveBeenCalledWith(`https://basescan.org/tx/${HASH}`);
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  test("done, and then undone by the network: it doesn't say that it was sent", () => {
    const state = payRun({
      status: "completed",
      plan: payPlan(756.33, { status: "success" }, true),
      payment: { recipient: EXTERNAL, amount: PAID, outcome: "paid" },
    });
    state.results.pay = { ...state.results.pay, transactionHash: HASH };
    const sent = {
      ...{ runId: state.id, stepIds: ["pay"], chainId: 8453, wallet: WALLET, holder: WALLET, tokens: [] },
      ...{ askedAt: 1, nonce: 5, isNonceSeen: true as const, hashes: [HASH as `0x${string}`] },
    };
    addSend({ ...sent, doneBy: { hash: HASH as `0x${string}`, isMissing: true }, isRunDone: true });
    const { update } = show({ phase: "done", state });
    expect(heading()).toHaveTextContent("The network undid this payment");
    expect(alert()).toHaveTextContent("It may still go through, so check your wallet's activity before you pay again.");
    expect(text(steps().at(-1) ?? null)).toContain("Undone by the network");
    expect(screen.queryByText("Payment complete")).not.toBeInTheDocument();
    noButton("Copy transaction link");

    retireSends(() => true);
    update({ phase: "done", state: { ...state } });
    expect(heading()).toHaveTextContent("The network undid this payment");
    expect(alert()).toHaveTextContent("another transaction took its place.");
    expect(alert()).not.toHaveTextContent("may still go through");
    localStorage.clear();
  });

  test("a payment that timed out may still go out: Retry only checks, and nothing says 'override'", async () => {
    const timedOut = unsure({ error: error(ERROR_CODES.TIMEOUT) });
    show({ phase: "paused", state: timedOut, canSkip: false });
    expect(alert()).not.toHaveTextContent(/override/i);
    expect(alert()).toHaveTextContent("We can't tell yet if this payment was sent");
    expect(alert()).toHaveTextContent("Check again looks for it first, and never sends it a second time by itself.");
    expect(alertButtons()).toEqual(["Check again"]);
    await userEvent.click(button("Check again"));
    expect(run.actions.retry).toHaveBeenCalledWith("run-1");
  });

  test("enough arrived but the wallet holds less: not 'Less arrived than the payment needs'", () => {
    const state = payRun({
      status: "paused",
      currentStepIndex: 3,
      plan: payPlan(756.33, { status: "failed", error: error(ERROR_CODES.PAYMENT_SHORTFALL, 500_000n) }, true),
    });
    show({ phase: "paused", state, canSkip: false });
    expect(alert()).toHaveTextContent("You need 0.50 USDC more");
    expect(alert()).toHaveTextContent(
      `Enough arrived for this payment, but 0x1234..7890 now holds less on Base, for example after paying network fees. Nothing has been sent to ${TO}.`,
    );
    expect(alert()).not.toHaveTextContent(/Less arrived|Prices moved/);
  });

  test("keep the money: 'Not sent', and where the money is", () => {
    const plan = payPlan(746.38, { status: "skipped" }, true);
    const kept = payRun({
      status: "partial",
      plan,
      payment: { recipient: EXTERNAL, amount: PAID, outcome: "not-sent" },
    });
    show({ phase: "done", state: kept });
    expect(heading()).toHaveTextContent("Not sent");
    expect(
      screen.getByText(
        `Nothing was sent to ${TO}. The money is in your wallet: 1,996.80 USDC on Base in 0x1234..7890.`,
      ),
    ).toBeInTheDocument();
    expect(line("They received")).toBe("Nothing");
    expect(screen.queryByText("Payment complete")).not.toBeInTheDocument();
    noButton("Copy transaction link");
  });

  test("a token added in place is listed once in 'You used', added up", () => {
    const topUp = usdcBase(3.2);
    const plan = payPlan(746.38, { status: "success", inputTokens: [held, claimed(746.38), topUp] }, true);
    const state = payRun({ status: "completed", plan, sourceTokens: [ethArb, held, topUp] });
    show({ phase: "done", state });
    const used = within(region("You used")).getAllByRole("listitem").map(text);
    expect(used).toHaveLength(2);
    expect(used[1]).toMatch(/1,253\.62 USDC/);
  });

  test("sent again, and then the money was gone: the run can be closed without saying it was paid or not", async () => {
    const deadEnd = unsure(
      { attempt: undefined },
      {
        payment: {
          recipient: EXTERNAL,
          amount: PAID,
          earlierTries: [{ at: 1, hashes: [HASH as `0x${string}`], sameNonce: false }],
        },
      },
    );
    const { update } = show({ phase: "paused", state: deadEnd, canSkip: false });
    expect(alert()).toHaveTextContent("If you can't find it, close this payment");
    await userEvent.click(button("Close this payment"));
    expect(run.actions.closeWithoutOutcome).toHaveBeenCalledWith("run-1");

    const pay = { ...deadEnd.plan[3], status: "skipped" as const };
    update({ phase: "done", state: { ...deadEnd, status: "partial", plan: [...deadEnd.plan.slice(0, 3), pay] } });
    expect(heading()).toHaveTextContent("Checking if this payment was sent");
    expect(line("They received")).toBe("Not confirmed");
    expect(document.body.textContent).not.toMatch(/Not sent|Payment complete/);
  });

  test("after a live shortfall nothing says what stays: not paused, not after keeping the money or adding a token", () => {
    const liveShort = { status: "failed" as const, error: error(ERROR_CODES.PAYMENT_SHORTFALL, 3_200_000n) };
    const paused = payRun({ status: "paused", currentStepIndex: 3, plan: payPlan(756.33, liveShort, true) });
    const { update } = show({ phase: "paused", state: paused, canSkip: false });
    expect(screen.queryByRole("region", { name: "You keep" })).not.toBeInTheDocument();
    expect(text(region("Summary"))).not.toMatch(/Stays in|6\.75/);

    // Kept: the pause's error stays on the step.
    const kept = payRun({
      status: "partial",
      plan: payPlan(756.33, { ...liveShort, status: "skipped" }, true),
      payment: { recipient: EXTERNAL, amount: PAID, outcome: "not-sent", heldLess: true },
    });
    update({ phase: "done", state: kept });
    expect(
      screen.getByText(`Nothing was sent to ${TO}. What is left of it is in your wallet on Base in 0x1234..7890.`),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/2,006\.75|Stayed with you/);

    // A token was added and it was paid: what stayed isn't known either.
    const paid = payRun({
      status: "completed",
      plan: payPlan(756.33, { status: "success" }, true),
      payment: { recipient: EXTERNAL, amount: PAID, outcome: "paid", heldLess: true },
    });
    update({ phase: "done", state: paid });
    expect(heading()).toHaveTextContent("Sent 2,000.00 USDC");
    expect(screen.queryByRole("region", { name: "You kept" })).not.toBeInTheDocument();
    expect(text(region("Summary"))).not.toMatch(/Stayed in|6\.75/);
  });

  test("a payment that stopped after it was sent again doesn't say where the money is", () => {
    const tries = [{ at: 1, hashes: [HASH as `0x${string}`], sameNonce: false }];
    const rejected = payRun({
      status: "paused",
      currentStepIndex: 3,
      plan: payPlan(756.33, { status: "failed", error: error(ERROR_CODES.USER_REJECTED) }, true),
      payment: { recipient: EXTERNAL, amount: PAID, earlierTries: tries },
    });
    show({ phase: "paused", state: rejected, canSkip: false });
    expect(alert()).not.toHaveTextContent("The money is in your wallet");
    expect(alert()).toHaveTextContent("An earlier try of this payment may have gone out");
    // It looks first, and what it finds has its own question.
    noButton("Send again anyway");
    expect(button("Check again")).toBeInTheDocument();
    noButton("Retry");
  });

  test("an error from before the hash was checked isn't shown as the hash's", async () => {
    const view = {
      phase: "paused" as const,
      state: unsure(),
      canSkip: false,
      startError: "Connect your wallet to continue.",
    };
    run.actions.confirmPaid.mockResolvedValue(false);
    const { update } = show(view);
    await userEvent.click(button("It was sent"));
    expect(screen.queryByText("Connect your wallet to continue.")).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole("textbox", { name: "Transaction hash" }), HASH);
    await userEvent.click(button("Check"));
    update({ ...view, startError: "We couldn't check this transaction." });
    expect(screen.getByRole("textbox", { name: "Transaction hash" })).toHaveAccessibleDescription(
      "We couldn't check this transaction.",
    );
  });

  test("while the payment token's price is looked up, it doesn't say there is none", async () => {
    balances.tokens = [usdt(439.01)];
    live.prices = { [priceKey(usdt(0))]: 1 };
    live.pending = true;
    const { update } = show({ phase: "paused", state: short(), canSkip: false });
    await act(async () => {});
    expect(screen.queryByText(/There's no price for/)).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Looking for a token to add…");

    live.pending = false;
    update({ phase: "paused", state: short(), canSkip: false });
    expect(await screen.findByText(/There's no price for USDC right now/)).toBeInTheDocument();
  });

  test("without a price for the payment's token it says so, not that no token is enough", async () => {
    balances.tokens = [usdt(439.01)];
    live.prices = { [priceKey(usdt(0))]: 1 };
    show({ phase: "paused", state: short(), canSkip: false });
    expect(
      await screen.findByText(
        "There's no price for USDC right now, so we can't tell which token would cover it. Open this page again later.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/None of your tokens/)).not.toBeInTheDocument();
  });

  test("a newer try or tab asks afresh: an old 'Send again anyway' can't answer it", async () => {
    const { update } = show({ phase: "paused", state: unsure(), canSkip: false });
    await userEvent.click(button("Send again"));
    expect(await screen.findByRole("button", { name: "Send again anyway" })).toBeInTheDocument();
    const tries = [{ at: 2, hashes: [HASH as `0x${string}`], sameNonce: true }];
    update({
      phase: "paused",
      state: unsure({}, { payment: { recipient: EXTERNAL, amount: PAID, earlierTries: tries } }),
      canSkip: false,
    });
    noButton("Send again anyway");
    expect(button("Send again")).toBeInTheDocument();
  });
});

describe("a run from a Safe", () => {
  const card = () => screen.getByRole("region", { name: "Signatures" });
  const bar = () => screen.getByRole("region", { name: "Safe" });
  const owners = () =>
    within(within(card()).getByRole("list", { name: "Owners" }))
      .getAllByRole("listitem")
      .map(text);
  const pausedView = (state: ConsolidationState, over: Partial<RunView> = {}) =>
    ({ phase: "paused", state, canSkip: true, ...over }) as const;
  const safeDraft = (state: ConsolidationState): Partial<RunView> => {
    const shown = { ...state };
    delete shown.prices;
    delete shown.destinationIsOwn;
    return {
      phase: "review",
      state: shown,
      request: {
        ...request(shown),
        kind: state.kind ?? "consolidation",
        scope: { kind: "safe", safe: SAFE },
        accounts: toAccountsMap(state.accounts),
      },
    };
  };
  /** Nothing here that could pay a second time, or that calls the money gone or left. */
  const expectNoOtherWays = () => {
    for (const name of [/^Send again/, "It was sent", /^Keep the money/, /^Skip/, /^Retry/, "Check again"])
      noButton(name);
    expect(document.body.textContent).not.toMatch(/your wallet's activity|The money is in|in your wallet/);
  };

  beforeEach(() => {
    wallet.connected = [YOU];
    vi.mocked(readSafeInfo).mockResolvedValue(onChain());
    vi.mocked(getSafeTx).mockResolvedValue(inService([YOU]));
    vi.mocked(getPendingSafeTxs).mockResolvedValue([]);
    vi.mocked(findSafeExecution).mockResolvedValue({ kind: "none" });
  });

  test("while it is still planned, the page is already the Safe's", () => {
    const { state: _state, ...planning } = safeDraft(safeRun());
    show({ ...planning, phase: "planning", planningPhase: "gas-data" });
    expect(bar()).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "This Safe" })).toHaveAttribute("href", `/safe?address=${SAFE}`);
  });

  describe("review", () => {
    test("review: '2 of 3 owners must sign, twice', fees paid by the account, the queue notice, 'Sign and ask the others'", async () => {
      vi.mocked(getPendingSafeTxs).mockImplementation(async (chainId) => (chainId === BASE ? [inService([ANA])] : []));
      show(safeDraft(safeRun()));
      expect(screen.getByRole("heading", { name: "2 of 3 owners must sign, twice" })).toBeInTheDocument();
      expect(
        screen.getByText(
          "You sign first. Each time, you get a link to send to the others, and the next step waits for them.",
        ),
      ).toBeInTheDocument();
      expect(screen.getByText("Network fees are paid by 0x7A3f..C8E2, not by the Safe.")).toBeInTheDocument();
      expect(
        await screen.findByText(
          /This Safe already has a transaction waiting\. It has to go first, so this one starts after it\./,
        ),
      ).toBeInTheDocument();
      expect(screen.getByRole("link", { name: /View it in Safe/ })).toHaveAttribute("href", QUEUE);
      expect(steps().map(text)).toEqual([
        // With what comes out of it.
        expect.stringMatching(/Swap 900\.00 USDT to 899\.00 USDC \(\$899\.00\) on Base.*2 owners sign/),
        expect.stringMatching(/Swap 300\.00 DAI.*Signed together with the swap above/),
        expect.stringMatching(/Bridge 400\.00 USDC.*2 owners sign/),
        expect.not.stringMatching(/sign/i),
      ]);
      expect(region("From this Safe")).toBeInTheDocument();
      expect(region("This Safe receives")).not.toHaveTextContent("External");
      await userEvent.click(button("Sign and ask the others"));
      expect(run.actions.start).toHaveBeenCalledTimes(1);
    });

    test("a payment: one signature round, and what stays", () => {
      show(safeDraft(safePayment(null, null)));
      expect(screen.getByRole("heading", { name: "2 of 3 owners must sign, once" })).toBeInTheDocument();
      expect(screen.getByText("You sign first, then you get a link to send to the others.")).toBeInTheDocument();
      expect(line("Stays in this Safe")).toBe("~8.00 USDC");
      expect(screen.getByText("Your wallet will ask you to confirm each transaction.")).toBeInTheDocument();
      expect(button("Sign and ask the others")).toBeEnabled();
    });

    test("the queue can't be read: no notice, and it can start", async () => {
      vi.mocked(getPendingSafeTxs).mockRejectedValue(new Error("down"));
      show(safeDraft(safeRun()));
      await waitFor(() => expect(getPendingSafeTxs).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(screen.queryByText(/already has/)).not.toBeInTheDocument();
      expect(button("Sign and ask the others")).toBeEnabled();
    });

    test("one signature needed: none of these texts", async () => {
      vi.mocked(getPendingSafeTxs).mockResolvedValue([inService([ANA])]);
      const { update } = show(safeDraft(safeRun({}, 1)));
      const nothing = /must sign|owners sign|Signed together|already has a transaction|not by the Safe|ask the others/;
      await act(async () => {});
      expect(document.body.textContent).not.toMatch(nothing);
      expect(button("Consolidate tokens")).toBeEnabled();
      expect(bar()).toHaveTextContent("Any of 3 owners can sign alone");
      expect(bar()).not.toHaveTextContent("Only you need to sign");
      expect(getPendingSafeTxs).not.toHaveBeenCalled();

      update(safeDraft(safePayment(null, null, 1)));
      expect(button("Send 4,000.00 USDC")).toBeEnabled();
      expect(document.body.textContent).not.toMatch(nothing);

      // Nobody else has this request, so there is nothing to wait for and it can be left out.
      const blocked = waitingRun(neverPosted(), ERROR_CODES.SAFE_QUEUE_BLOCKED, {
        accounts: safeRun({}, 1).accounts,
      });
      const plan = blocked.plan.map((step) =>
        step.execution ? { ...step, execution: bySafe(step.execution.batchId, 1) } : step,
      );
      update(pausedView({ ...blocked, plan }));
      expect(screen.queryByRole("region", { name: "Signatures" })).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent("Waiting for an earlier transaction");
      expect(screen.getByRole("link", { name: /View it in Safe/ })).toHaveAttribute("href", QUEUE);
      expect(button("Retry")).toBeEnabled();
      expect(button("Skip and continue")).toBeEnabled();
    });
  });

  describe("the bar", () => {
    test("with Safes off it only says which Safe it is, and everything leads to the dashboard and History", () => {
      flags.safes = false;
      show(pausedView(waitingRun()));
      expect(bar()).toHaveTextContent("Safe 0x4dE1..A91C");
      expect(within(bar()).queryByRole("link")).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
      const links = screen.getAllByRole("link").map((link) => link.getAttribute("href"));
      expect(links.filter((href) => href?.startsWith("/safe"))).toEqual([]);
    });

    test("on every phase of the page: All Safes, the address, who signs, Tokens and History", () => {
      const { update } = show(safeDraft(safeRun()));
      const check = () => {
        expect(bar()).toHaveTextContent("Safe 0x4dE1..A91C");
        expect(bar()).toHaveTextContent("2 of 3 owners sign");
        expect(within(bar()).getByRole("img", { name: "On OP Mainnet and Base" })).toBeInTheDocument();
        expect(within(bar()).getByRole("link", { name: "All Safes" })).toHaveAttribute("href", "/safes");
        expect(screen.getByRole("banner")).toHaveAttribute("data-in-safe", "true");
        const tabs = within(within(bar()).getByRole("navigation", { name: "In this Safe" }));
        expect(tabs.getByRole("link", { name: "Tokens" })).toHaveAttribute("href", `/safe?address=${SAFE}`);
        expect(tabs.getByRole("link", { name: "History" })).toHaveAttribute(
          "href",
          `/safe?address=${SAFE}&tab=history`,
        );
        expect(screen.getByRole("link", { name: "This Safe" })).toHaveAttribute("href", `/safe?address=${SAFE}`);
      };
      check();
      update({ phase: "running", state: safeRun({ status: "executing" }) });
      check();
      update(pausedView(waitingRun()));
      check();
      const { results: _, ...state } = safeRun();
      const plan = state.plan.map((step) => ({ ...step, status: "success" as const }));
      update({ phase: "done", state: makeState({ ...state, plan, status: "completed" }) });
      check();
    });

    test("not for a run from accounts, also when a Safe receives", () => {
      const { update } = show(draft());
      expect(screen.queryByRole("region", { name: "Safe" })).not.toBeInTheDocument();
      const { accounts } = safeRun();
      update({
        phase: "running",
        state: makeRun({ accounts, destinationToken: usdcBase(0, { walletAddress: SAFE }) }),
      });
      expect(screen.queryByRole("region", { name: "Safe" })).not.toBeInTheDocument();
      expect(region("You use")).toBeInTheDocument();
    });
  });

  describe("waiting", () => {
    test("'Waiting for 1 more signature' with (you), Signed and Not signed yet", async () => {
      show(pausedView(waitingRun()));
      expect(await screen.findByRole("heading", { name: "Waiting for 1 more signature" })).toBeInTheDocument();
      expect(heading()).toHaveTextContent("Consolidating $1,600.00");
      expect(line("From this Safe")).toBe("$1,600.00");
      expect(owners()).toEqual([
        "0x7A3f..C8E2 (you) Signed",
        "0x1d94..4Ba6 Not signed yet",
        "0x5C2e..9d13 Not signed yet",
      ]);
      expect(text(card())).toContain("Another owner has to sign for the swaps on Base.");
      expect(text(card())).toContain("You'll need signatures once more after this.");
      expect(within(card()).getByRole("link", { name: /Open in Safe/ })).toHaveAttribute("href", QUEUE);
      noButton("Continue");
      expectNoOtherWays();
      expect(text(steps()[0])).toMatch(/^Waiting for signatures: Swap /);
      expect(screen.getByText(/You can close this page\. Once they've signed/)).toBeInTheDocument();
    });

    test("Copy link to sign copies the link to the Safe's queue", async () => {
      const user = userEvent.setup();
      show(pausedView(waitingRun()));
      await user.click(await screen.findByRole("button", { name: "Copy link to sign" }));
      expect(await navigator.clipboard.readText()).toBe(QUEUE);
      expect(button("Link copied")).toBeInTheDocument();
    });

    test("another of your wallets can sign too", async () => {
      wallet.connected = [YOU, ANA];
      show(pausedView(waitingRun()));
      await screen.findByRole("heading", { name: "Waiting for 1 more signature" });
      expect(owners()[1]).toBe("0x1d94..4Ba6 (you) Not signed yet");
      expect(text(card())).toContain("You or another owner can sign in Safe, for the swaps on Base.");
    });

    test("a lower threshold or a new owner is picked up", async () => {
      vi.mocked(readSafeInfo).mockResolvedValue(onChain({ threshold: 3 }));
      show(pausedView(waitingRun()));
      expect(await screen.findByRole("heading", { name: "Waiting for 2 more signatures" })).toBeInTheDocument();
      expect(bar()).toHaveTextContent("3 of 3 owners sign");
      vi.mocked(readSafeInfo).mockResolvedValue(onChain({ threshold: 1 }));
      await act(() => client.invalidateQueries());
      expect(await screen.findByRole("heading", { name: "Enough owners have signed" })).toBeInTheDocument();
    });

    test("an owner who was removed sees that they can no longer sign", async () => {
      vi.mocked(readSafeInfo).mockResolvedValue(onChain({ owners: [ANA, BEN] }));
      show(pausedView(waitingRun()));
      expect(await screen.findByRole("heading", { name: "You can no longer sign for this Safe" })).toBeInTheDocument();
      expect(text(card())).toContain("0x7A3f..C8E2 is no longer an owner.");
      noButton("Continue");
      expectNoOtherWays();
    });

    test("a new request after the price changed: why they have to sign again, without being sure", async () => {
      show(pausedView(waitingRun({ refreshed: true })));
      await screen.findByRole("heading", { name: "Waiting for 1 more signature" });
      expect(text(card())).toContain(
        "The earlier request would have failed, probably because the price changed. This is a new one, so every owner has to sign again.",
      );
    });

    test("before the first answer and without one: no guess, and no way to pay twice", async () => {
      vi.mocked(getSafeTx).mockRejectedValue(new Error("down"));
      show(pausedView(waitingRun()));
      expect(screen.getByRole("heading", { name: "Checking who has signed" })).toBeInTheDocument();
      expectNoOtherWays();
      expect(
        await screen.findByRole("heading", { name: "We can't check the signatures right now" }),
      ).toBeInTheDocument();
      expect(text(card())).toContain("Had signed when we last looked: 0x7A3f..C8E2.");
      expect(text(card())).not.toContain("Not signed yet");
      expectNoOtherWays();
      await userEvent.click(button("Continue"));
      expect(run.actions.retry).toHaveBeenCalledWith("run-1");
    });

    test("not in the queue: the others can't see it, and Continue puts it there", async () => {
      vi.mocked(getSafeTx).mockResolvedValue(null);
      show(pausedView(waitingRun()));
      expect(
        await screen.findByRole("heading", { name: "This request isn't in the Safe's queue" }),
      ).toBeInTheDocument();
      expectNoOtherWays();
      expect(button("Continue")).toBeEnabled();
      // Nobody can sign it before Continue put it there.
      expect(document.body.textContent).not.toContain("Once they've signed");
      expect(screen.getByText("You can also finish this later from History.")).toBeInTheDocument();
    });

    test("not in the queue, and you are no longer an owner: it doesn't say that the others can sign it", async () => {
      vi.mocked(readSafeInfo).mockResolvedValue(onChain({ owners: [ANA, BEN] }));
      vi.mocked(getSafeTx).mockResolvedValue(null);
      show(pausedView(waitingRun()));
      await screen.findByRole("heading", { name: "This request isn't in the Safe's queue" });
      expect(text(card())).toContain(
        "The other owners can't see it there, and 0x7A3f..C8E2 is no longer an owner of this Safe.",
      );
      expect(document.body.textContent).not.toContain("can still sign");
    });
  });

  describe("enough signatures", () => {
    beforeEach(() => void vi.mocked(getSafeTx).mockResolvedValue(inService([YOU, ANA])));

    test("enough signatures: 'Enough owners have signed' and Continue, which needs a click", async () => {
      show(pausedView(waitingRun()));
      expect(await screen.findByRole("heading", { name: "Enough owners have signed" })).toBeInTheDocument();
      expect(text(card())).toContain("Your wallet will ask you to confirm.");
      expect(within(region("Summary")).getByText("Ready to continue")).toBeInTheDocument();
      expectNoOtherWays();
      expect(run.actions.retry).not.toHaveBeenCalled();
      await userEvent.click(button("Continue"));
      expect(run.actions.retry).toHaveBeenCalledExactlyOnceWith("run-1");
    });

    test("Continue waits for the wallet that has to send it, and for another run", async () => {
      const { update } = show(pausedView(waitingRun(), { missingSigners: [YOU] }));
      await screen.findByRole("heading", { name: "Enough owners have signed" });
      expect(screen.getByText("Connect 0x7A3f..C8E2 to continue.")).toBeInTheDocument();
      noButton("Continue");
      run.active = { id: "other", kind: "consolidation" };
      update(pausedView(waitingRun()));
      expect(button("Continue")).toBeDisabled();
      expect(screen.getByRole("link", { name: "View it" })).toHaveAttribute("href", "/run?id=other");
    });

    test("why the last try stopped is still there", async () => {
      show(pausedView(waitingRun({ status: "executing" }, ERROR_CODES.INSUFFICIENT_GAS)));
      await screen.findByRole("heading", { name: "Enough owners have signed" });
      expect(text(card())).toContain(getErrorMessage(ERROR_CODES.INSUFFICIENT_GAS)[0]);
      expectNoOtherWays();
    });

    test("executed elsewhere also offers Continue", async () => {
      vi.mocked(getSafeTx).mockResolvedValue(
        inService([YOU, ANA], { isExecuted: true, isSuccessful: true, transactionHash: hashOf(1) }),
      );
      show(pausedView(waitingRun()));
      expect(await screen.findByRole("heading", { name: "This request was executed in the Safe" })).toBeInTheDocument();
      expectNoOtherWays();
      expect(text(card())).not.toContain("Last try");
      await userEvent.click(button("Continue"));
      expect(run.actions.retry).toHaveBeenCalledWith("run-1");
    });

    test.each([ERROR_CODES.SEND_UNCERTAIN, ERROR_CODES.EXTERNAL_API_ERROR, ERROR_CODES.TIMEOUT])(
      "executed, but Continue couldn't confirm it (%s): the page says so",
      async (code) => {
        vi.mocked(getSafeTx).mockResolvedValue(inService([YOU, ANA], { isExecuted: true, transactionHash: hashOf(1) }));
        show(pausedView(waitingRun({}, code)));
        await screen.findByRole("heading", { name: "This request was executed in the Safe" });
        expect(text(card())).toContain(
          "Last try: We couldn't confirm it on the chain yet. Wait a moment, then continue again.",
        );
        expect(text(card())).not.toMatch(/override|retry/i);
        expectNoOtherWays();
      },
    );

    test("the button that had focus goes away while it waits: focus moves to the heading", async () => {
      show(pausedView(waitingRun()));
      await screen.findByRole("heading", { name: "Enough owners have signed" });
      act(() => button("Continue").focus());
      vi.mocked(readSafeInfo).mockResolvedValue(onChain({ threshold: 3 }));
      await act(() => client.invalidateQueries());
      await screen.findByRole("heading", { name: "Waiting for 1 more signature" });
      expect(heading()).toHaveFocus();
    });

    test("focus isn't taken when the person had left that button", async () => {
      show(pausedView(waitingRun()));
      await screen.findByRole("heading", { name: "Enough owners have signed" });
      act(() => button("Continue").focus());
      await act(async () => button("Continue").blur());
      vi.mocked(readSafeInfo).mockResolvedValue(onChain({ threshold: 3 }));
      await act(() => client.invalidateQueries());
      await screen.findByRole("heading", { name: "Waiting for 1 more signature" });
      expect(heading()).not.toHaveFocus();
    });

    test("an earlier one waiting: 'Waiting for an earlier transaction', View it in Safe, no Continue", async () => {
      vi.mocked(readSafeInfo).mockResolvedValue(onChain({ nonce: 6 }));
      vi.mocked(getPendingSafeTxs).mockResolvedValue([inService([ANA], { nonce: 6, safeTxHash: hashOf(60) })]);
      show(pausedView(waitingRun({}, ERROR_CODES.SAFE_QUEUE_BLOCKED)));
      expect(await screen.findByRole("heading", { name: "Waiting for an earlier transaction" })).toBeInTheDocument();
      expect(within(card()).getByRole("link", { name: /View it in Safe/ })).toHaveAttribute("href", QUEUE);
      noButton("Continue");
      expectNoOtherWays();
    });

    test("the earlier ones were deleted: the Safe first has to use their numbers", async () => {
      vi.mocked(readSafeInfo).mockResolvedValue(onChain({ nonce: 6 }));
      show(pausedView(waitingRun({}, ERROR_CODES.SAFE_QUEUE_BLOCKED)));
      await screen.findByRole("heading", { name: "Waiting for an earlier transaction" });
      expect(text(card())).toContain(
        "Nothing is waiting before this one any more, but the Safe first has to use the numbers before it.",
      );
    });

    test("the Safe refused a signature: what the owners can do, and Continue", async () => {
      show(pausedView(waitingRun({}, ERROR_CODES.SAFE_SIGNATURE_REFUSED)));
      expect(await screen.findByRole("heading", { name: "The Safe didn't accept a signature" })).toBeInTheDocument();
      expect(text(card())).toContain(
        "The owners can execute or reject this request in Safe. Continue here after that.",
      );
      expect(screen.queryByText("Enough owners have signed")).not.toBeInTheDocument();
      expect(document.body.textContent).not.toContain("Once they've signed");
      expect(screen.getByText(/Once the owners have executed or rejected it, /)).toBeInTheDocument();
      expectNoOtherWays();
      expect(button("Continue")).toBeEnabled();
    });
  });

  describe("its number was used", () => {
    beforeEach(() => void vi.mocked(readSafeInfo).mockResolvedValue(onChain({ nonce: 8 })));

    test("replaced: 'This request was replaced in the Safe' and Ask again", async () => {
      show(pausedView(waitingRun({ status: "superseded" }, ERROR_CODES.SAFE_TX_SUPERSEDED)));
      expect(await screen.findByRole("heading", { name: "This request was replaced in the Safe" })).toBeInTheDocument();
      noButton("Continue");
      // It can't be executed any more, so leaving it out is safe.
      expect(button("Skip and continue")).toBeEnabled();
      await userEvent.click(button("Ask again"));
      expect(run.actions.askAgain).toHaveBeenCalledExactlyOnceWith("run-1", hashOf(70));
      expect(run.actions.retry).not.toHaveBeenCalled();
    });

    test("still saved as waiting, and replaced since: Ask again is about the request on screen", async () => {
      show(pausedView(waitingRun()));
      await userEvent.click(await screen.findByRole("button", { name: "Ask again" }));
      expect(run.actions.askAgain).toHaveBeenCalledExactlyOnceWith("run-1", hashOf(70));
      expect(text(card())).not.toContain("Last try");
    });

    test("asking again stopped at the price: the page says so", async () => {
      show(pausedView(waitingRun({ status: "superseded", outcome: "replaced" }, ERROR_CODES.SLIPPAGE_EXCEEDED)));
      await screen.findByRole("heading", { name: "This request was replaced in the Safe" });
      expect(text(card())).toContain(
        "Last try: The price changed too much, so no new request was made. Check the new amounts, then ask again.",
      );
    });

    test("asking again found no proof: the page says so, and the choices for an uncertain payment show", async () => {
      show(pausedView(safePayment({}, ERROR_CODES.PAYMENT_UNCERTAIN), { canSkip: false }));
      await screen.findByRole("heading", { name: "This request was replaced in the Safe" });
      expect(text(card())).toContain("so no new request was made");
      expect(button("Ask again")).toBeEnabled();
      expect(button("It was sent")).toBeEnabled();
      expect(button("Close this payment")).toBeEnabled();
      noButton(/^Send again/);
    });

    test.each(["none", "failure"] as const)(
      "a payment that certainly didn't go out (%s) can be stopped",
      async (kind) => {
        vi.mocked(findSafeExecution).mockResolvedValue(kind === "none" ? { kind } : { kind, hash: hashOf(1) });
        show(pausedView(safePayment({}), { canSkip: false, startError: null }));
        await userEvent.click(await screen.findByRole("button", { name: "Keep the money instead" }));
        expect(run.actions.keepMoney).toHaveBeenCalledWith("run-1");
      },
    );

    test("no 'Keep the money instead' for a consolidation, or a payment that was sent again before", async () => {
      const { update } = show(pausedView(waitingRun()));
      await screen.findByRole("button", { name: "Ask again" });
      noButton(/^Keep the money/);
      const state = safePayment({});
      const earlierTries = [{ at: 1, hashes: [hashOf(9)], sameNonce: false }];
      update(pausedView({ ...state, payment: { ...state.payment, earlierTries } as typeof state.payment }));
      await screen.findByRole("button", { name: "Ask again" });
      noButton(/^Keep the money/);
    });

    test("a replaced payment can be asked again, but not skipped, also while the wallet connects", async () => {
      const state = safePayment({ status: "superseded" }, ERROR_CODES.SAFE_TX_SUPERSEDED);
      wallet.status = "reconnecting";
      const { update } = show(pausedView(state, { canSkip: false }));
      await screen.findByRole("heading", { name: "This request was replaced in the Safe" });
      noButton(/^Skip/);
      wallet.status = "connected";
      update(pausedView(state, { canSkip: false }));
      expect(button("Ask again")).toBeEnabled();
      noButton(/^Skip|^Send again/);
    });

    const ALREADY_PAID = /Check in Safe first that the owners didn't already pay in another way/;

    test("a replaced payment: the owners may have paid in another way, and nothing says where the money is", async () => {
      const state = safePayment({ status: "superseded", outcome: "replaced" }, ERROR_CODES.SAFE_TX_SUPERSEDED);
      show(pausedView(state, { canSkip: false }));
      await screen.findByRole("heading", { name: "This request was replaced in the Safe" });
      expect(text(card())).toMatch(ALREADY_PAID);
      expect(document.body.textContent).not.toContain("The money is in");
    });

    test("a replaced swap, or a payment that failed, has no word about paying in another way", async () => {
      const { update } = show(pausedView(waitingRun()));
      await screen.findByRole("heading", { name: "This request was replaced in the Safe" });
      expect(text(card())).not.toMatch(ALREADY_PAID);
      client.clear();
      vi.mocked(findSafeExecution).mockResolvedValue({ kind: "failure", hash: hashOf(1) });
      update(pausedView(safePayment({ safeTxHash: hashOf(71) }), { canSkip: false }));
      await screen.findByRole("heading", { name: "This request failed in the Safe" });
      expect(text(card())).not.toMatch(ALREADY_PAID);
    });

    test("with one signature needed, a replaced payment says the same", () => {
      const state = safePayment(
        { ...neverPosted(), status: "superseded", outcome: "replaced" },
        ERROR_CODES.SAFE_TX_SUPERSEDED,
        1,
      );
      show(pausedView(state, { canSkip: false }));
      expect(document.body.textContent).toMatch(ALREADY_PAID);
      expect(document.body.textContent).not.toContain("The money is in");
    });

    test("kept, but the Safe holds less: only that this request sent nothing", () => {
      const state = safePayment({ status: "superseded", outcome: "replaced" }, ERROR_CODES.SAFE_TX_SUPERSEDED);
      const kept = withKeptMoney(state, true);
      show({ phase: "done", state: kept });
      expect(screen.getAllByText("This request sent nothing").length).toBeGreaterThan(0);
      expect(document.body.textContent).toMatch(/We can't tell where the money is now/);
      // The owners may have paid them by hand.
      expect(line("They received")).toBe("Nothing from this request");
      expect(document.body.textContent).not.toContain("Nothing was sent");
      expect(document.body.textContent).not.toMatch(/money is in|left of it is in|stayed|Not moved|You kept/i);
    });

    test("what our wallet sent may still go through: Skip stays, and the page says so next to it", async () => {
      const MAY_GO_THROUGH = /What your wallet sent may still go through, also after you skip this step/;
      const state = waitingRun({ confirmations: neverPosted().confirmations }, ERROR_CODES.SEND_UNCERTAIN);
      const attempt = { nonce: 5, startedAt: 1, sent: [{ hash: hashOf(40), isFinalCall: true }] };
      const plan = state.plan.map((step) => (step.status === "failed" ? { ...step, attempt } : step));
      const { update } = show(pausedView({ ...state, plan }));
      await screen.findByRole("heading", { name: "We can't tell what happened to this request" });
      expect(button("Skip and continue")).toBeEnabled();
      expect(text(card())).toMatch(MAY_GO_THROUGH);
      update(pausedView(waitingRun()));
      await screen.findByRole("heading", { name: "This request was replaced in the Safe" });
      expect(text(card())).not.toMatch(MAY_GO_THROUGH);
    });

    test("a payment nobody can tell about: look again, say it was sent, or close it, but never send again", async () => {
      vi.mocked(findSafeExecution).mockRejectedValue(new Error("no state"));
      show(pausedView(safePayment({}, ERROR_CODES.PAYMENT_UNCERTAIN), { canSkip: false }));
      expect(
        await screen.findByRole("heading", { name: "We can't tell what happened to this request" }),
      ).toBeInTheDocument();
      noButton(/^Send again/);
      noButton(/^Ask again/);
      expect(button("Continue")).toBeEnabled();
      expect(button("It was sent")).toBeEnabled();
      await userEvent.click(button("Close this payment"));
      expect(run.actions.closeWithoutOutcome).toHaveBeenCalledWith("run-1");
    });
  });

  test.each([
    ERROR_CODES.SAFE_CONFIRMATION_TIMEOUT,
    ERROR_CODES.SAFE_QUEUE_BLOCKED,
    ERROR_CODES.SAFE_SIGNATURE_REFUSED,
    ERROR_CODES.PAYMENT_UNCERTAIN,
    ERROR_CODES.USER_REJECTED,
    ERROR_CODES.EXECUTION_ERROR,
  ])("a payment that waits in a Safe has no way to pay twice (%s)", async (code) => {
    for (const signed of [[YOU], [YOU, ANA]]) {
      client = new QueryClient();
      vi.mocked(getSafeTx).mockResolvedValue(inService(signed));
      const { container } = render(page());
      run.view = { ...NOTHING, ...pausedView(safePayment({}, code), { canSkip: false }) };
      const shown = render(page());
      container.remove();
      const title = signed.length === 1 ? "Waiting for 1 more signature" : /Enough owners|didn't accept/;
      await within(shown.container).findByRole("heading", { name: title });
      expect(heading()).toHaveTextContent("Sending 4,000.00 USDC");
      expectNoOtherWays();
      shown.unmount();
    }
  });

  test("an old run without a saved request: the Safe's queue first, then Check again", () => {
    const state = waitingRun({}, ERROR_CODES.SEND_UNCERTAIN, { metadata: {}, prices: undefined });
    show(pausedView(state));
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("We can't tell if this was sent");
    expect(alert).toHaveTextContent("Look in this Safe's queue first: the request may be waiting there.");
    expect(alert).not.toHaveTextContent("your wallet");
    const link = within(alert).getByRole("link", { name: /View it in Safe/ });
    expect(link).toHaveAttribute("href", QUEUE);
    expect(link.compareDocumentPosition(button("Check again"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(alert).toHaveTextContent("If you send it again, the owners can execute both.");
    noButton("Retry");
    expect(button("Send again anyway")).toBeEnabled();
  });

  test("an old payment without a saved request: where to look, and sending again asks first", async () => {
    const state = safePayment(null, ERROR_CODES.PAYMENT_UNCERTAIN);
    show(pausedView(state, { canSkip: false }));
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Check the queue and history of this Safe before sending again.");
    expect(within(alert).getByRole("link", { name: /View it in Safe/ })).toHaveAttribute("href", QUEUE);
    expect(button("Send again")).toBeEnabled();
  });

  test("one signature, and it isn't clear if it was sent: the owner's wallet sent it, so look there", () => {
    const state = waitingRun({}, ERROR_CODES.SEND_UNCERTAIN, { metadata: {} });
    const plan = state.plan.map((step) =>
      step.execution ? { ...step, execution: bySafe(step.execution.batchId, 1) } : step,
    );
    show(pausedView({ ...state, plan }));
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Check your wallet's activity.");
    expect(alert).not.toHaveTextContent(/queue|other owners|new request/);
  });

  test("a payment that the service refused and nobody has: a plain Retry", async () => {
    const state = safePayment({ status: "superseded" }, ERROR_CODES.SAFE_SERVICE_ERROR);
    show(pausedView(state, { canSkip: false }));
    expect(await screen.findByRole("button", { name: "Retry" })).toBeEnabled();
    noButton("Send again anyway");
    noButton("Check again");
    expect(document.body.textContent).not.toMatch(/your wallet's activity/);
  });

  test("money that didn't move is in this Safe, not in your wallet", () => {
    const state = safeRun({ status: "paused" });
    const plan = state.plan.map((step, index) =>
      index === 0 ? ({ ...step, ...failedWith(ERROR_CODES.SWAP_ROUTE_FAILED) } as TransactionStep) : step,
    );
    show(pausedView({ ...state, plan }));
    expect(about("this step")).toContain("The money is in your Safe: 900 USDT on Base");
    expect(document.body.textContent).not.toMatch(/your wallet/i);
  });

  test("a payment from a Safe that is short says where the money is, and where to add to", async () => {
    const state = safePayment(null, ERROR_CODES.PAYMENT_SHORTFALL);
    show(pausedView(state, { canSkip: false }));
    await act(async () => {});
    expect(document.body.textContent).not.toMatch(/your wallet/i);
    expect(button("Keep the money instead")).toBeEnabled();
  });
});
describe("review 5B: full storage in a Safe", () => {
  beforeEach(() => {
    wallet.connected = [YOU];
    vi.mocked(readSafeInfo).mockResolvedValue(onChain());
    vi.mocked(getSafeTx).mockResolvedValue(inService([YOU]));
    vi.mocked(getPendingSafeTxs).mockResolvedValue([]);
    vi.mocked(findSafeExecution).mockResolvedValue({ kind: "none" });
  });

  const SAFE_HISTORY = `/safe?address=${SAFE}&tab=history`;
  const historyLinkIn = (container: HTMLElement) => within(container).getByRole("link", { name: "History" });

  test("paused: the History link is the Safe's", () => {
    show({ phase: "paused", state: waitingRun(neverPosted(), ERROR_CODES.RUN_NOT_SAVED), canSkip: true });
    expect(screen.getByText(/Delete old runs in/)).toBeInTheDocument();
    expect(historyLinkIn(screen.getByText(/Delete old runs in/))).toHaveAttribute("href", SAFE_HISTORY);
  });

  test("on review too", () => {
    const state = safeRun();
    show({
      phase: "review",
      state,
      request: { ...request(state), scope: { kind: "safe", safe: SAFE }, accounts: toAccountsMap(state.accounts) },
      startError:
        "We couldn't save this run. Your browser's storage is full, so nothing was sent. Delete old runs in History, then try again.",
    });
    expect(historyLinkIn(screen.getByText(/Delete old runs in/))).toHaveAttribute("href", SAFE_HISTORY);
  });
});

describe("the bar and links of a Safe's run", () => {
  beforeEach(() => {
    wallet.connected = [YOU];
    vi.mocked(readSafeInfo).mockResolvedValue(onChain());
    vi.mocked(getSafeTx).mockResolvedValue(inService([YOU]));
    vi.mocked(getPendingSafeTxs).mockResolvedValue([]);
    vi.mocked(findSafeExecution).mockResolvedValue({ kind: "none" });
  });

  test("done: View in History opens the Safe's History", () => {
    const state = safeRun();
    const plan = state.plan.map((step) => ({ ...step, status: "success" as const }));
    show({ phase: "done", state: makeState({ ...state, plan, status: "completed" }) });
    expect(screen.getByRole("link", { name: "View in History" })).toHaveAttribute(
      "href",
      `/safe?address=${SAFE}&tab=history`,
    );
  });

  test("one owner that isn't a connected wallet: '1 owner signs', not 'Only you need to sign'", () => {
    const state = safeRun({}, 1);
    const safe = Object.values(state.accounts ?? {})[0];
    if (safe?.kind !== "safe") throw new Error("no Safe");
    const deployments = Object.fromEntries(
      Object.entries(safe.deployments).map(([chainId, on]) => [chainId, { ...on, owners: [ANA] }]),
    );
    const accounts = { [SAFE.toLowerCase()]: { ...safe, deployments } };
    show({ phase: "paused", state: { ...state, accounts }, canSkip: true });
    const bar = within(screen.getByRole("region", { name: "Safe" }));
    expect(bar.getByText("1 owner signs")).toBeInTheDocument();
    expect(bar.queryByText("Only you need to sign")).not.toBeInTheDocument();
  });

  test("no tab is the current page on a run", () => {
    show({ phase: "paused", state: safeRun(), canSkip: true });
    const bar = within(screen.getByRole("region", { name: "Safe" }));
    expect(bar.getByRole("link", { name: "Tokens" })).not.toHaveAttribute("aria-current");
    expect(bar.getByRole("link", { name: "History" })).not.toHaveAttribute("aria-current");
  });
});
