import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { makeState, makeStep, makeToken, WALLET } from "test/test-helpers";
import { type Address, zeroAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { RunView } from "~/context/run-provider";
import { getErrorMessage } from "~/lib/errors";
import type { RunRequest } from "~/lib/run-record";
import { priceKey } from "~/lib/run-record";
import { type ConsolidationState, ERROR_CODES, type ErrorCode, type TransactionStep } from "~/lib/types";
import RunPage from "./route";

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
    forgetForm: vi.fn(),
  },
}));
vi.mock("~/context/run-provider", () => ({
  useRun: (id: string | null) => {
    run.askedFor.push(id);
    return run.view;
  },
  useRunActions: () => run.actions,
  useActiveRun: () => run.active,
}));
const live = vi.hoisted(() => ({ prices: {} as Record<string, number> }));
vi.mock("~/context/token-price-provider", () => ({
  TokenPriceProvider: () => null, // for test-helpers
  usePriceMap: () => ({
    priceFor: (t: { chainId: number; token: string }) => live.prices[`${t.chainId}:${t.token.toLowerCase()}`],
  }),
  useRegisterPrices: () => {},
}));
const wallet = vi.hoisted(() => ({ connected: [] as string[], status: "connected" }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useAccount: () => ({
    addresses: wallet.connected,
    isConnected: wallet.connected.length > 0,
    status: wallet.status,
  }),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("~/components/site", () => ({ SiteHeader: () => <header /> }));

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

const page = (id: string | null = "run-1") => (
  <MemoryRouter initialEntries={[id === null ? "/run" : `/run?id=${id}`]}>
    <RunPage />
  </MemoryRouter>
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
const region = (name: string | RegExp) => screen.getByRole("region", { name });
/** The value next to a label in the summary. */
const line = (label: string) => text(within(region("Summary")).getByText(label).nextElementSibling);
const steps = () => within(screen.getByRole("list", { name: "Steps" })).getAllByRole("listitem");

beforeEach(() => {
  vi.clearAllMocks();
  run.view = NOTHING;
  run.active = null;
  run.askedFor = [];
  live.prices = PRICES;
  wallet.connected = [WALLET];
  wallet.status = "connected";
});

describe("review", () => {
  test("review: what you use, what you receive, fees, steps and one button 'Consolidate tokens'", async () => {
    show(draft());
    expect(heading()).toHaveTextContent("Review consolidation");

    const used = region("You use");
    expect(text(used)).toContain("$5,276.42");
    expect(within(used).getAllByRole("listitem").map(text)).toEqual([
      expect.stringMatching(/0\.8421 ETH.*Arbitrum One.*0x1234\.\.7890.*\$4,026\.23/),
      expect.stringMatching(/1,250\.19 USDC.*Base.*0x1234\.\.7890.*\$1,250\.19/),
    ]);
    expect(text(region("You receive"))).toMatch(/~5,269\.75 USDC.*Base.*0x1234\.\.7890.*~\$5,269\.75/);
    expect(screen.queryByText("External")).not.toBeInTheDocument();

    expect(line("You use")).toBe("$5,276.42");
    expect(line("Fees and price changes")).toBe("-$6.67");
    expect(line("Network fees")).toBe("~$0.04");
    expect(line("You receive")).toBe("~5,269.75 USDC");

    expect(steps().map(text)).toEqual([
      expect.stringContaining("Swap 0.8421 ETH and bridge 4,019.56 USDC from Arbitrum One to Base"),
      expect.stringContaining("Wait for attestation on Base"),
      expect.stringContaining("Claim 4,019.56 USDC on Base"),
    ]);
    expect(screen.getByText("Your wallet will ask you to confirm each transaction.")).toBeInTheDocument();

    expect(screen.getAllByRole("button")).toHaveLength(1);
    await userEvent.click(button("Consolidate tokens"));
    expect(run.actions.start).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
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
    expect(line("The external wallet receives")).toBe("~1,250.19 USDC");
    expect(screen.queryByText("You receive")).not.toBeInTheDocument();

    // After the start it is what was saved, whatever is connected now.
    wallet.connected = [EXTERNAL];
    const state = makeRun({ sourceTokens: [usdcBase(1250.19)], destinationToken, plan, destinationIsOwn: false });
    update({ phase: "running", state });
    expect(within(region("The external wallet receives")).getByText(EXTERNAL)).toBeInTheDocument();
  });

  test("a price that isn't known leaves out the lines that need it", () => {
    live.prices = { [priceKey(eth)]: 4781.18 };
    show(draft());
    const summary = within(region("Summary"));
    for (const label of ["You use", "Fees and price changes", "Network fees"])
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
      expect(screen.getByText("Not enough ETH in this wallet.")).toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/attempt \d/);
      act(() => void vi.advanceTimersByTime(20_000));
      expect(run.actions.replan).not.toHaveBeenCalled();
      act(() => button("Retry now").click());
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
    expect(card()).toContain("0.0421 ETH kept for network fees");
    expect(card()).toContain("$3,824.94");
    expect(line("You use")).toBe("$5,075.13");
    update({ phase: "done", state: makeRun({ status: "completed", plan: plan.map(succeeded) }) });
    expect(card()).toContain("0.0421 ETH kept for network fees");
    expect(screen.queryByText(/stayed in this wallet/)).not.toBeInTheDocument();
    expect(screen.queryByText("Not moved")).not.toBeInTheDocument();
    expect(screen.getByText("Everything arrived")).toBeInTheDocument();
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
    const card = text(within(region(/^You use/)).getAllByRole("listitem")[1]);
    expect(card).toContain("5 USDC used for network fees on Arbitrum One");
    expect(card).not.toContain("kept for network fees");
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
    liveProgress: { wait: { startedAt: Date.now(), stage: "Waiting for Circle attestation…" } },
    ...over,
  });

  test("running: 'Consolidating $5,276.42' and 'You can leave this page. Keep Octocash open until it's done.'", () => {
    show(running());
    expect(heading()).toHaveTextContent("Consolidating $5,276.42");
    expect(screen.getByText("You can leave this page. Keep Octocash open until it's done.")).toBeInTheDocument();
    expect(within(region("Summary")).getByRole("heading")).toHaveTextContent("Waiting for attestation");
    // Where the summary is far down, it is on top as well. Read aloud it is only once more, in the announcement.
    const onTop = screen.getByTestId("run-phase");
    expect(onTop).toHaveTextContent("Waiting for attestation");
    expect(onTop).toHaveAttribute("aria-hidden", "true");
    expect(onTop.compareDocumentPosition(region("You use"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    const [burn, wait, claim] = steps();
    expect(text(burn)).toContain("Done");
    expect(text(burn)).toContain("Swapped 0.8421 ETH and bridged 4,018.50 USDC from Arbitrum One to Base");
    expect(within(burn).getByRole("link", { name: /View tx/ })).toHaveAttribute(
      "href",
      `https://arbiscan.io/tx/${HASH}`,
    );
    expect(text(wait)).toContain("Waiting for Circle attestation…");
    expect(wait).toHaveAttribute("aria-current", "step");
    expect(text(claim)).toContain("Claim 4,019.56 USDC on Base");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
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
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByText(/You can leave this page/)).not.toBeInTheDocument();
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

  test("paused: Retry and Skip and continue; SEND_UNCERTAIN shows its text, that Retry sends this step again, and that Skip is the way out if it keeps pausing", async () => {
    const { update } = show({ phase: "paused", state: paused(ERROR_CODES.USER_REJECTED) });
    expect(heading()).toHaveTextContent("Consolidation paused");
    const alert = () => screen.getByRole("alert");
    expect(alert()).toHaveTextContent("Transaction cancelled");
    expect(alert()).toHaveTextContent("The money is in your wallet: 0.8421 ETH on Arbitrum One in 0x1234..7890.");
    await userEvent.click(button("Retry"));
    expect(run.actions.retry).toHaveBeenCalledWith("run-1");
    await userEvent.click(button("Skip and continue"));
    expect(run.actions.skip).toHaveBeenCalledWith("run-1");

    update({ phase: "paused", state: paused(ERROR_CODES.SEND_UNCERTAIN) });
    expect(alert()).toHaveTextContent("We can't tell if this was sent");
    expect(alert()).toHaveTextContent(
      "Check your wallet's activity. If the request is still open in your wallet, reject it first.",
    );
    expect(alert()).toHaveTextContent("Retry sends this step again.");
    expect(alert()).toHaveTextContent("If it keeps pausing here, choose Skip and continue");
    expect(alert().textContent?.match(/activity/g)).toHaveLength(1);
    expect(within(alert()).getAllByText(/./, { selector: "p" })).toHaveLength(2);
    expect(text(steps()[0])).toMatch(/^Not sure if it was sent: Swap /);
    expect(alert()).not.toHaveTextContent("The money is");
    expect(button("Retry")).toBeEnabled();
    expect(button("Skip and continue")).toBeEnabled();
  });

  test("money in a bridge is on its way", () => {
    const plan = withSteps({ status: "success" }, failure(ERROR_CODES.ATTESTATION_TIMEOUT));
    show({ phase: "paused", state: makeRun({ status: "paused", currentStepIndex: 1, plan }) });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("4,019.56 USDC is on its way from Arbitrum One to Base.");
    // Its usual text sends people to History to resume, which is what this page does.
    expect(alert).not.toHaveTextContent(/history page/i);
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
    expect(line("You used")).toBe("$5,276.42");
    expect(line("Fees and price changes")).toBe("-$6.67");
    expect(line("Network fees")).toBe("~$0.04"); // the gas that was really paid isn't saved
    expect(line("You received")).toBe("5,269.75 USDC");
    expect(screen.getByRole("link", { name: "Back to dashboard" })).toHaveAttribute("href", "/dashboard");
    expect(screen.getByRole("link", { name: "View in History" })).toHaveAttribute("href", "/history");
    expect(screen.queryByText("Privacy screening in progress")).not.toBeInTheDocument();

    const skipped = PLAN.map((step): TransactionStep => ({ ...step, status: "skipped" }));
    update({ phase: "done", state: makeRun({ status: "partial", plan: skipped }) });
    expect(heading()).toHaveTextContent("Partly complete");
    expect(line("Not moved")).toBe("$4,026.23");
    expect(line("You received")).toBe("1,250.19 USDC");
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
  const summary = () => text(region("Summary"));

  test("a token that planning left out: not 'Everything arrived'", () => {
    const left = makeToken(USDC_ARB, 5_000_000n, ARB);
    const state = makeRun({
      status: "completed",
      plan: PLAN.map(succeeded),
      sourceTokens: [eth, usdcBase(1250.19), left],
    });
    show({ phase: "done", state });
    expect(summary()).not.toContain("Everything arrived");
    expect(summary()).toContain("Some tokens were left out");
    expect(line("Not moved")).toBe("$5.00");
  });

  test("a skipped step that may have been sent", () => {
    const plan = withSteps(
      { ...failure(ERROR_CODES.TIMEOUT), status: "skipped", transactionHash: HASH },
      { status: "skipped" },
      { status: "skipped" },
    );
    show({ phase: "done", state: makeRun({ status: "partial", plan }) });
    expect(summary()).toContain("We can't tell if everything arrived");
    expect(line("You received")).toBe("At least 1,250.19 USDC");
    for (const label of ["Not moved", "Fees and price changes", "Network fees"])
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    expect(text(region("You received"))).toContain("At least 1,250.19 USDC");
    expect(text(within(region("You used")).getAllByRole("listitem")[0])).toContain("Not sure if sent");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("0.8421 ETH on Arbitrum One in 0x1234..7890 may have been sent.");
    expect(alert).not.toHaveTextContent("didn't arrive");
    expect(text(steps()[0])).toContain("We can't tell if this was sent");
    expect(within(steps()[0]).getByRole("link", { name: /View tx/ })).toBeInTheDocument();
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
