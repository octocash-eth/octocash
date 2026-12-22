import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { parse, stringify } from "superjson";
import { hash, safePayment, safeRun, waitingRun, YOU } from "test/safe-records";
import { DAI_ADDRESS, makeToken, USDC_ETHEREUM, WALLET } from "test/test-helpers";
import { type Address, type Hex, zeroAddress } from "viem";
import { estimateGas, getTransactionCount, waitForTransactionReceipt } from "viem/actions";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RunBar } from "~/components/run/run-bar";
import type { AccountsMap } from "~/lib/accounts";
import { forgetUnsavedConsolidations, getSnapshot } from "~/lib/consolidation-store";
import type { ExecuteOptions } from "~/lib/execution";
import { addSend, allSends, forgetUnsavedSends } from "~/lib/open-sends";
import { type DashboardForm, EMPTY_FORM, type RunRequest } from "~/lib/run-record";
import { ACCOUNTS, type RunScope } from "~/lib/run-scope";
import { savedDraft } from "~/lib/saved-draft";
import type { ConsolidationState, TransactionError, TransactionStep } from "~/lib/types";
import { ERROR_CODES } from "~/lib/types";
import { watchWalletRequest } from "~/lib/wallet-request";
import {
  RunProvider,
  type RunView,
  useActiveRun,
  useDashboardForm,
  useOnRunEnd,
  useRun,
  useRunActions,
} from "./run-provider";
import { forgetTabRuns } from "./tab-runs";

const OTHER = "0x7A3f00000000000000000000000000000000C8E2" as Address;
const SAFE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const RECORDS = "octocash:consolidations";
const ACTIVE = "octocash:active-run";
const LOCK = "octocash:run";
const HASH = `0x${"1".padStart(64, "0")}` as Hex;

// ---------------------------------------------------------------------------
// Mocks: the wallet, the chain, planning and (unless a test says otherwise) execution
// ---------------------------------------------------------------------------

const wallet = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  connected: [] as string[],
  client: undefined as unknown,
}));
const prices = vi.hoisted(() => new Map<string, number>());

vi.mock("~/hooks/use-connected-addresses", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    wallet.listeners.add(listener);
    return () => wallet.listeners.delete(listener);
  };
  return { useConnectedAddresses: () => useSyncExternalStore(subscribe, () => wallet.connected) };
});
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useWalletClient: () => ({ data: wallet.client }),
}));
vi.mock("~/context/token-price-provider", () => ({
  TokenPriceProvider: () => null, // for test-helpers
  usePriceMap: () => ({ priceFor: (t: { token: string }) => prices.get(t.token.toLowerCase()) }),
  useRegisterPrices: vi.fn(),
}));
const mockPlan = vi.hoisted(() => vi.fn());
vi.mock("~/lib/planning", () => ({ planConsolidation: mockPlan }));
const mockExecute = vi.hoisted(() => vi.fn());
const mockCheck = vi.hoisted(() => vi.fn());
const mockProve = vi.hoisted(() => vi.fn());
vi.mock("~/lib/execution", () => ({
  executeConsolidationPlan: mockExecute,
  checkPayment: mockCheck,
  provenUnpaid: mockProve,
}));
vi.mock("viem/actions", () => ({
  estimateGas: vi.fn(),
  getTransactionCount: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}));
const path = vi.hoisted(() => ({ current: "/dashboard", search: "" }));
vi.mock("react-router", () => ({
  useLocation: () => ({ pathname: path.current, search: path.search }),
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));
const chain = vi.hoisted(() => ({
  balances: new Map<string, bigint | Error>(),
  /** When a balance is answered. */
  answer: async () => {},
  nonce: 5,
  isDown: false,
  /** Contract wallets, by lowercase address. */
  contracts: new Set<string>(),
}));
vi.mock("~/lib/public-client", () => ({
  retryOnRateLimit: <T,>(fn: () => Promise<T>) => fn(),
  getPublicClient: () => ({
    readContract: async ({ address }: { address: string }) => {
      await chain.answer();
      const balance = chain.balances.get(address.toLowerCase()) ?? 2n ** 128n;
      if (balance instanceof Error) throw balance;
      return balance;
    },
    getBalance: async () => 2n ** 128n,
    getCode: async ({ address }: { address: string }) =>
      chain.contracts.has(address.toLowerCase()) ? "0x6080" : undefined,
    getTransactionCount: async () => {
      if (chain.isDown) throw new Error("the node is down");
      return chain.nonce;
    },
    getTransactionReceipt: async () => {
      throw Object.assign(new Error("not found"), { name: "TransactionReceiptNotFoundError" });
    },
  }),
}));

/** navigator.locks with exclusive locks and ifAvailable. `held` can hold a lock of "another tab". */
function installLocks() {
  const held = new Set<string>();
  const requests: string[] = [];
  const locks = {
    request: async (name: string, _options: unknown, callback: (lock: unknown) => Promise<void>) => {
      requests.push(name);
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
    query: async () => ({ held: [...held].map((name) => ({ name })), pending: [] }),
  };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  return { held, requests };
}

/** Storage that refuses to write records while `full` says so. */
const storage = { full: (_value: string) => false };
const setItem = Storage.prototype.setItem;

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

const transfer = (overrides: Partial<TransactionStep> = {}): TransactionStep => ({
  id: "step-1",
  type: "transfer",
  status: "pending",
  chainId: 1,
  inputTokens: [makeToken(DAI_ADDRESS, 1000n, 1, { symbol: "DAI" })],
  outputToken: makeToken(DAI_ADDRESS, 1000n, 1, { symbol: "DAI" }),
  ...overrides,
});
const failed = (overrides: Partial<TransactionStep> = {}) =>
  transfer({
    status: "failed",
    error: { code: "USER_REJECTED", title: "", message: "", recoverable: true, timestamp: 1 },
    ...overrides,
  });

const makeRequest = (overrides: Partial<RunRequest> = {}): RunRequest => ({
  id: "run-1",
  kind: "consolidation",
  scope: { kind: "accounts" },
  sourceTokens: [makeToken(DAI_ADDRESS, 1000n, 1, { symbol: "DAI" })],
  destinationToken: makeToken(USDC_ETHEREUM, 0n, 1),
  ...overrides,
});

/** A record as an earlier version wrote it: none of the new fields. */
const makeRecord = (overrides: Partial<ConsolidationState> = {}): ConsolidationState => {
  const plan = overrides.plan ?? [transfer({ status: "executing" })];
  return {
    id: "run-1",
    plan,
    currentStepIndex: 0,
    status: "executing",
    results: Object.fromEntries(
      plan
        .filter((step) => step.status === "failed")
        .map((step) => [step.id, { stepId: step.id, chainId: 1, status: "failed" as const }]),
    ),
    sourceTokens: [makeToken(DAI_ADDRESS, 1000n, 1)],
    destinationToken: makeToken(USDC_ETHEREUM, 0n, 1),
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
};
const readRecords = () => parse<Record<string, ConsolidationState>>(localStorage.getItem(RECORDS) ?? stringify({}));
const writeRecord = (record: ConsolidationState) =>
  setItem.call(localStorage, RECORDS, stringify({ ...readRecords(), [record.id]: record }));
/** What a browser does here when another tab writes. */
const storageEvent = (key: string) => act(async () => void window.dispatchEvent(new StorageEvent("storage", { key })));

/** Makes the mocked executor go on until the test says how it ends. */
function holdExecution() {
  type Next = ConsolidationState["status"] | Error | Partial<ConsolidationState>;
  const runs: { state: ConsolidationState; wallet: unknown; options: ExecuteOptions }[] = [];
  let send: (next: Next) => void = () => {};
  mockExecute.mockImplementation(async function* (
    initial: ConsolidationState,
    walletClient: unknown,
    options: ExecuteOptions,
  ) {
    let state = initial;
    const receive = () => new Promise<Next>((resolve) => (send = resolve));
    runs.push({ state, wallet: walletClient, options });
    let next = receive();
    state = { ...state, status: "executing", updatedAt: Date.now() };
    yield state;
    while (true) {
      const received = await next;
      if (received instanceof Error) throw received;
      if (typeof received === "string") {
        yield { ...state, status: received, updatedAt: Date.now() };
        return;
      }
      next = receive();
      state = { ...state, ...received, updatedAt: Date.now() };
      yield state;
    }
  });
  return {
    runs,
    /** The next state between two steps. */
    advance: (change: Partial<ConsolidationState>) => act(async () => send(change)),
    end: (outcome: ConsolidationState["status"] | Error) => act(async () => send(outcome)),
  };
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

let view: RunView;
let actions: ReturnType<typeof useRunActions>;
let active: ReturnType<typeof useActiveRun>;
let draftForm: DashboardForm;
let safeForm: DashboardForm;
const IN_SAFE: RunScope = { kind: "safe", safe: OTHER };
const ended = vi.fn();
const renders = { bystander: 0 };

function Page({ id }: { id: string | null }) {
  view = useRun(id);
  return <p data-testid="phase">{view.phase}</p>;
}
function Always() {
  actions = useRunActions();
  active = useActiveRun();
  [draftForm] = useDashboardForm(ACCOUNTS);
  [safeForm] = useDashboardForm(IN_SAFE);
  useOnRunEnd(ended);
  return null;
}
function Bystander() {
  useRunActions();
  renders.bystander++;
  return null;
}

function App({ id }: { id: string | null | undefined }) {
  return (
    <RunProvider>
      <Always />
      <Bystander />
      {id !== undefined && <Page id={id} />}
    </RunProvider>
  );
}

async function renderApp(id: string | null | undefined = "run-1") {
  const client = new QueryClient();
  const wrap = (shown: string | null | undefined) => (
    <QueryClientProvider client={client}>
      <App id={shown} />
    </QueryClientProvider>
  );
  const { rerender, unmount } = render(wrap(id));
  await act(async () => {});
  return { show: (next: string | null | undefined) => rerender(wrap(next)), unmount };
}

const phase = (expected: RunView["phase"]) => waitFor(() => expect(view.phase).toBe(expected));
/** Calls an action without waiting for the run to end. */
const call = (action: () => Promise<void>) =>
  act(async () => {
    void action();
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
async function review(request = makeRequest()) {
  act(() => actions.openDraft(request));
  await phase("review");
}
const connect = (...addresses: string[]) =>
  act(() => {
    wallet.connected = addresses;
    for (const listener of wallet.listeners) listener();
  });
const leave = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

let locks: ReturnType<typeof installLocks>;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  forgetUnsavedConsolidations();
  forgetUnsavedSends();
  locks = installLocks();
  storage.full = () => false;
  Storage.prototype.setItem = function (key: string, value: string) {
    if (key === RECORDS && storage.full(value)) throw new Error("QuotaExceededError");
    return setItem.call(this, key, value);
  };
  wallet.connected = [WALLET];
  wallet.client = { account: { address: WALLET }, chain: { id: 1 } };
  prices.clear();
  chain.balances.clear();
  chain.answer = async () => {};
  chain.nonce = 5;
  chain.isDown = false;
  chain.contracts.clear();
  renders.bystander = 0;
  path.current = "/dashboard";
  path.search = "";
  mockPlan.mockReset().mockResolvedValue([transfer()]);
  mockExecute.mockReset();
});
afterEach(() => {
  cleanup();
  forgetTabRuns();
  Storage.prototype.setItem = setItem;
  Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
});

describe("a request in a Safe", () => {
  beforeEach(() => {
    wallet.connected = [YOU];
    wallet.client = { account: { address: YOU }, chain: { id: 8453 } };
  });

  test("askAgain passes on which request it is about; resume and retry never do", async () => {
    const run = holdExecution();
    writeRecord(waitingRun());
    await renderApp();
    await call(() => actions.askAgain("run-1", hash(70)));
    expect(run.runs[0].options.askAgain).toBe(hash(70));
    expect(run.runs[0].state.plan[0]).toMatchObject({ status: "pending", error: undefined });
    await run.end("paused");
    writeRecord(waitingRun({}, undefined, { updatedAt: Date.now() + 1 }));
    await call(() => actions.retry("run-1"));
    expect(run.runs).toHaveLength(2);
    expect(run.runs[1].options.askAgain).toBeUndefined();
    await run.end("paused");
  });

  test("askAgain also goes on with a run that was interrupted at its request", async () => {
    const run = holdExecution();
    const state = waitingRun();
    const plan = state.plan.map((step) =>
      step.status === "failed" ? { ...step, status: "executing" as const, error: undefined } : step,
    );
    writeRecord({ ...state, plan });
    await renderApp();
    await call(() => actions.askAgain("run-1", hash(70)));
    expect(run.runs[0].options.askAgain).toBe(hash(70));
    await run.end("paused");
  });

  test("goOnAnyway is passed on once; retry never does", async () => {
    const run = holdExecution();
    writeRecord(waitingRun({}, ERROR_CODES.EARLIER_SEND_OPEN));
    await renderApp();
    await call(() => actions.goOnAnyway("run-1"));
    expect(run.runs[0].options.goOnAnyway).toEqual({ sends: [] });
    await run.end("paused");
    writeRecord(waitingRun({}, ERROR_CODES.EARLIER_SEND_OPEN, { updatedAt: Date.now() + 1 }));
    await call(() => actions.retry("run-1"));
    expect(run.runs[1].options.goOnAnyway).toBeUndefined();
    await run.end("paused");
  });

  test("'It isn't in my wallet' is passed on with what it was asked about", async () => {
    const run = holdExecution();
    const state = waitingRun({}, ERROR_CODES.EARLIER_SEND_OPEN);
    const plan = state.plan.map((step) =>
      step.error ? { ...step, error: { ...step.error, sends: ["a"], areUntraceable: true as const } } : step,
    );
    writeRecord({ ...state, plan });
    await renderApp();
    await call(() => actions.goOnAnyway("run-1", { forget: true }));
    expect(run.runs[0].options.goOnAnyway).toEqual({ sends: ["a"], forget: true });
    await run.end("paused");
  });

  test("keepMoney: only with the executor's proof, whatever the page shows", async () => {
    const state = safePayment({});
    writeRecord(state);
    await renderApp();
    mockProve.mockResolvedValue(null);
    await act(() => actions.keepMoney("run-1"));
    expect(readRecords()["run-1"]).toEqual(state);
    expect(view.startError).toBe(
      "We couldn't prove on the chain that nothing was sent, so this payment stays open. Try again in a moment.",
    );

    mockProve.mockResolvedValue(safePayment({ status: "superseded", outcome: "replaced" }));
    await act(() => actions.keepMoney("run-1"));
    expect(readRecords()["run-1"]).toMatchObject({ status: "partial", payment: { outcome: "not-sent" } });
    expect(mockExecute).not.toHaveBeenCalled();
    expect(view.phase).toBe("done");
  });

  test.each([
    ["is all there", 4_008_000_000n, undefined],
    ["is less, so the owners may have spent it", 8_000_000n, true],
    ["can't be read", new Error("down"), true],
  ])("keepMoney: the money %s", async (_, balance, placeUnknown) => {
    const state = safePayment({ status: "superseded", outcome: "replaced" });
    writeRecord(state);
    await renderApp();
    mockProve.mockResolvedValue(state);
    chain.balances.set(state.destinationToken.token.toLowerCase(), balance);
    await act(() => actions.keepMoney("run-1"));
    const kept = readRecords()["run-1"];
    expect(kept.payment?.outcome).toBe("not-sent");
    expect(kept.payment?.placeUnknown).toBe(placeUnknown);
    expect(/stays in your Safe/.test(kept.results.pay.skipReason ?? "")).toBe(!placeUnknown);
  });

  test("another run can start while one waits, also from the same Safe", async () => {
    const run = holdExecution();
    const waiting = waitingRun();
    writeRecord(waiting);
    const { show } = await renderApp();
    expect(view.phase).toBe("paused");
    expect(active).toBeNull();

    const { accounts, sourceTokens, destinationToken, plan } = safeRun();
    mockPlan.mockResolvedValue(plan);
    const scope = { kind: "safe", safe: sourceTokens[0].walletAddress } as const;
    act(() =>
      actions.openDraft(
        makeRequest({
          id: "run-2",
          scope,
          sourceTokens,
          destinationToken,
          accounts: new Map(Object.entries(accounts ?? {})),
        }),
      ),
    );
    show("run-2");
    await phase("review");
    await call(actions.start);
    expect(view).toMatchObject({ phase: "running", startError: null });
    expect(run.runs.map(({ state }) => state.id)).toEqual(["run-2"]);
    await run.end("paused");

    expect(readRecords()["run-1"]).toEqual(waiting);
    show("run-1");
    await call(() => actions.resume("run-1"));
    expect(run.runs.map(({ state }) => state.id)).toEqual(["run-2", "run-1"]);
    await run.end("paused");
  });
});

describe("a draft", () => {
  test("a draft is planned but not saved before start", async () => {
    await renderApp();
    act(() => actions.openDraft(makeRequest()));
    expect(view.phase).toBe("planning");
    await phase("review");

    expect(view.state?.plan).toHaveLength(1);
    expect(view.request?.id).toBe("run-1");
    expect(localStorage.getItem(RECORDS)).toBeNull();
    expect(locks.requests).toEqual([]);
  });

  test("a token with 0 is left out of the plan and of what is saved", async () => {
    const run = holdExecution();
    await renderApp();
    const used = makeToken(DAI_ADDRESS, 7n, 1);
    const unused = makeToken(OTHER, 0n, 1);
    await review(makeRequest({ sourceTokens: [unused, used] }));
    expect(mockPlan.mock.calls[0][0]).toEqual([used]);
    expect(view.state?.sourceTokens).toEqual([used]);
    expect(view.request?.sourceTokens).toEqual([unused, used]);
    await call(actions.start);
    expect(readRecords()["run-1"].sourceTokens).toEqual([used]);
    await run.end("completed");
  });

  test("a new draft replaces one that wasn't started, also with the same id", async () => {
    await renderApp();
    await review();
    act(() => actions.openDraft(makeRequest({ sourceTokens: [makeToken(DAI_ADDRESS, 7n, 1)] })));
    expect(view.phase).toBe("planning"); // not the plan for the old amounts
    await phase("review");
    expect(mockPlan).toHaveBeenCalledTimes(2);
    expect(mockPlan.mock.calls[1][0][0].amount).toBe(7n);

    act(() => actions.openDraft(makeRequest({ id: "run-2" })));
    expect(view.phase).toBe("missing");
  });

  test("a draft is planned again when the wallets change, and on replan", async () => {
    await renderApp();
    await review();
    connect(WALLET, OTHER);
    expect(view.phase).toBe("planning");
    await phase("review");
    expect(mockPlan).toHaveBeenCalledTimes(2);

    let finish: (steps: TransactionStep[]) => void = () => {};
    mockPlan.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await act(async () => actions.replan());
    expect(view.phase).toBe("planning");
    await call(actions.start); // the old plan isn't on screen anymore
    expect(mockExecute).not.toHaveBeenCalled();
    await act(async () => finish([transfer()]));
    await phase("review");
    holdExecution();
    await call(actions.start);
    expect(view.phase).toBe("running");
  });

  test("a planning error is shown, and replan tries again", async () => {
    await renderApp();
    mockPlan.mockRejectedValueOnce(new Error("no route"));
    act(() => actions.openDraft(makeRequest()));
    await phase("plan-error");
    expect(view).toMatchObject({ planError: "no route", attemptCount: 1, state: null });

    await act(async () => actions.replan());
    await phase("review");
  });

  test("the plan changing while it starts stops the start", async () => {
    await renderApp();
    await review();
    const answers: (() => void)[] = [];
    chain.answer = () => new Promise<void>((resolve) => answers.push(resolve));
    await call(actions.start);
    expect(answers).toHaveLength(1);
    connect(WALLET, OTHER);
    await act(async () => answers[0]());
    await waitFor(() => expect(view.startError).toBe("The plan has changed. Check it, then start again."));
    expect(mockExecute).not.toHaveBeenCalled();
    expect(localStorage.getItem(RECORDS)).toBeNull();
  });
});

describe("start", () => {
  test("start saves kind, prices and destinationIsOwn", async () => {
    prices.set(DAI_ADDRESS.toLowerCase(), 1.01);
    holdExecution();
    await renderApp();
    await review(makeRequest({ kind: "payment" }));
    await call(actions.start);

    expect(view.phase).toBe("running");
    expect(readRecords()["run-1"]).toMatchObject({
      status: "executing",
      kind: "payment",
      prices: { [`1:${DAI_ADDRESS.toLowerCase()}`]: 1.01 },
      destinationIsOwn: true,
    });
    expect(active).toEqual({ id: "run-1", kind: "payment" });
  });

  const safes: AccountsMap = new Map([
    [SAFE, { kind: "safe" as const, address: SAFE, ownerAddress: WALLET, deployments: {}, fetchedAt: 0 }],
  ]);
  test.each([
    ["an enabled Safe", { walletAddress: SAFE }, true],
    ["another address", { walletAddress: OTHER }, false],
    ["a 0zk address", { railgunAddress: "0zk1" }, undefined],
  ])("destinationIsOwn for %s", async (_name, destination, expected) => {
    holdExecution();
    await renderApp();
    const destinationToken = { ...makeToken(USDC_ETHEREUM, 0n, 1), ...destination };
    await review(makeRequest({ destinationToken, accounts: safes }));
    await call(actions.start);
    expect(readRecords()["run-1"].destinationIsOwn).toBe(expected);
  });

  test.each([
    ["a connected wallet", WALLET, undefined, true],
    ["an enabled Safe", SAFE, safes, true],
    ["another address", OTHER, undefined, false],
  ])("a payment saves whether its recipient is own: %s", async (_name, recipient, accounts, expected) => {
    holdExecution();
    await renderApp();
    await review(makeRequest({ kind: "payment", payment: { recipient, amount: 5n }, accounts }));
    await call(actions.start);
    expect(readRecords()["run-1"].payment).toMatchObject({ recipient, amount: 5n, recipientIsOwn: expected });
  });

  test("start fails with a message when the record can't be saved, and nothing is sent", async () => {
    await renderApp();
    await review();
    storage.full = () => true;
    await call(actions.start);

    expect(view.phase).toBe("review");
    expect(view.startError).toBe(
      "We couldn't save this run. Your browser's storage is full, so nothing was sent. " +
        "Delete old runs in History, then try again.",
    );
    expect(mockExecute).not.toHaveBeenCalled();
    expect(locks.held.size).toBe(0);

    storage.full = () => false;
    holdExecution();
    await call(actions.start);
    expect(view).toMatchObject({ phase: "running", startError: null });
  });

  test("start with another run active doesn't send", async () => {
    await renderApp();
    await review();
    locks.held.add(LOCK);
    localStorage.setItem(ACTIVE, "other-run");
    await call(actions.start);

    expect(view).toMatchObject({ phase: "review", startError: "Another consolidation is running" });
    expect(active).toEqual({ id: "other-run", kind: "consolidation" });
    expect(mockExecute).not.toHaveBeenCalled();
    expect(localStorage.getItem(RECORDS)).toBeNull();

    act(() => actions.openDraft(makeRequest({ id: "run-1", kind: "consolidation" })));
    expect(view.startError).toBeNull();
  });

  test("a draft opened during a run of this tab leaves the run alone and can't start", async () => {
    const run = holdExecution();
    const { show } = await renderApp();
    await review();
    await call(actions.start);
    act(() => actions.openDraft(makeRequest({ id: "run-2" })));
    show("run-2");
    await phase("review");
    await call(actions.start);
    expect(view.startError).toBe("Another consolidation is running");
    expect(mockExecute).toHaveBeenCalledTimes(1);

    show("run-1");
    expect(view.phase).toBe("running");
    await run.end("completed");
    expect(view.phase).toBe("done");
    show("run-2");
    expect(view.phase).toBe("review");
  });

  test("without a wallet client start says so, and a missing signer is listed", async () => {
    wallet.client = undefined;
    await renderApp();
    await review();
    await call(actions.start);
    expect(view.startError).toBe("Connect your wallet to continue.");

    wallet.client = { account: { address: WALLET }, chain: { id: 1 } };
    const other = makeToken(DAI_ADDRESS, 1000n, 1, { walletAddress: OTHER });
    mockPlan.mockResolvedValue([transfer({ inputTokens: [other] })]);
    await review(makeRequest({ id: "run-1" }));
    await waitFor(() => expect(view.missingSigners.map((a) => a.toLowerCase())).toEqual([OTHER.toLowerCase()]));
    await call(actions.start);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(localStorage.getItem(RECORDS)).toBeNull();
  });

  test("start says so when the saved runs can't be read, instead of calling storage full", async () => {
    await renderApp();
    await review();
    setItem.call(localStorage, RECORDS, "{not json");
    await call(actions.start);

    expect(view.startError).toBe(
      "We couldn't save this run. Your saved runs couldn't be read, so nothing was sent. " +
        "Check that your browser lets this site store data, then try again.",
    );
    expect(mockExecute).not.toHaveBeenCalled();
    expect(localStorage.getItem(RECORDS)).toBe("{not json");
  });

  test("a plan whose id already has a record can't start over it", async () => {
    await renderApp();
    await review();
    writeRecord(makeRecord({ status: "paused" }));
    await call(actions.start);
    expect(view.startError).toBe("This plan was already started.");
    expect(readRecords()["run-1"].status).toBe("paused");
    expect(mockExecute).not.toHaveBeenCalled();
  });

  test("a stored run isn't hidden by a draft with its id", async () => {
    writeRecord(makeRecord({ status: "completed" }));
    await renderApp();
    act(() => actions.openDraft(makeRequest()));
    expect(view.phase).toBe("done");
    await act(async () => {});
    expect(view).toMatchObject({ phase: "done", state: { status: "completed" } });
  });

  test("isStarting is true from the click until it runs or didn't start", async () => {
    const run = holdExecution();
    const { show } = await renderApp();
    await review();
    expect(view.isStarting).toBe(false);
    const answers: (() => void)[] = [];
    chain.answer = () => new Promise<void>((resolve) => answers.push(resolve));
    chain.balances.set(DAI_ADDRESS.toLowerCase(), 1n);
    await call(actions.start);
    expect(view).toMatchObject({ phase: "review", isStarting: true });
    show("run-2");
    expect(view.isStarting).toBe(false);
    show("run-1");
    await act(async () => answers[0]());
    await waitFor(() => expect(view.isStarting).toBe(false));
    expect(view.startError).toContain("Not enough DAI");

    chain.balances.clear();
    chain.answer = async () => {};
    await call(actions.start);
    expect(view).toMatchObject({ phase: "running", isStarting: false });
    await run.end("paused");
    await call(() => actions.resume("run-1"));
    expect(view).toMatchObject({ phase: "running", isStarting: false });
  });

  test("more than the current balance: plan-error names the token, and start checks again", async () => {
    const half = makeToken(DAI_ADDRESS, 3_000_000n, 1, { symbol: "DAI" });
    const request = makeRequest({ sourceTokens: [half, half] }); // 6 together
    chain.balances.set(DAI_ADDRESS.toLowerCase(), 5_000_000n);
    const message = "Not enough DAI on Ethereum: the wallet has 5, and 6 was asked for.";
    await renderApp();
    act(() => actions.openDraft(request));
    await phase("plan-error");
    expect(view.planError).toBe(message);
    expect(mockPlan).not.toHaveBeenCalled();

    chain.balances.set(DAI_ADDRESS.toLowerCase(), 6_000_000n);
    await act(async () => actions.replan());
    await phase("review");

    chain.balances.set(DAI_ADDRESS.toLowerCase(), 5_000_000n);
    await call(actions.start);
    expect(view).toMatchObject({ phase: "review", startError: message });
    expect(mockExecute).not.toHaveBeenCalled();
    expect(localStorage.getItem(RECORDS)).toBeNull();
  });

  test("a balance that can't be read blocks neither planning nor start", async () => {
    chain.balances.set(DAI_ADDRESS.toLowerCase(), new Error("rpc down"));
    holdExecution();
    await renderApp();
    await review();
    await call(actions.start);
    expect(view.phase).toBe("running");
  });

  test("two quick clicks on start, or on resume, run it once", async () => {
    const run = holdExecution();
    await renderApp();
    await review();
    await call(async () => void Promise.all([actions.start(), actions.start()]));
    await call(actions.start);
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(locks.requests).toHaveLength(1);
    expect(view.startError).toBeNull();
    await run.end(new Error("boom"));

    await call(async () => void Promise.all([actions.resume("run-1"), actions.resume("run-1")]));
    expect(mockExecute).toHaveBeenCalledTimes(2);
    expect(locks.requests).toHaveLength(2);
    expect(view.startError).toBeNull();
    await run.end("completed");
  });
});

describe("while it runs", () => {
  test("the run goes on when the page component unmounts", async () => {
    const run = holdExecution();
    const { show } = await renderApp();
    await review();
    await call(actions.start);
    show(undefined);
    expect(active?.id).toBe("run-1");
    const before = renders.bystander;
    await act(async () =>
      run.runs[0].options.onStepProgress?.({ kind: "attestation", stepId: "step-1", received: 0, total: 1 }),
    );
    expect(renders.bystander).toBe(before); // progress doesn't render the rest of the app

    show("run-1");
    expect(view.phase).toBe("running");
    expect(view.liveProgress["step-1"]).toBeDefined();
    show(undefined);
    await run.end("completed");
    expect(readRecords()["run-1"].status).toBe("completed");
    expect(active).toBeNull();
    show("run-1");
    expect(view.phase).toBe("done");
  });

  test("a wallet change during a run neither replans nor drops it", async () => {
    const run = holdExecution();
    await renderApp();
    await review();
    await call(actions.start);
    connect(OTHER);
    connect();
    await act(async () => {});
    expect(mockPlan).toHaveBeenCalledTimes(1);
    expect(view.phase).toBe("running");
    expect(view.state?.plan).toHaveLength(1);
    await run.end("completed");
    expect(view.phase).toBe("done");
  });

  test("leaving the tab during a run asks; otherwise not", async () => {
    const run = holdExecution();
    await renderApp();
    await review();
    expect(leave()).toBe(false);
    await call(actions.start);
    expect(leave()).toBe(true);
    await run.end("completed");
    expect(leave()).toBe(false);
  });

  test("the lock is released after done, paused and a thrown error", async () => {
    const run = holdExecution();
    const { show } = await renderApp();
    const outcomes = [
      ["completed", "done"],
      ["partial", "done"],
      ["paused", "paused"],
      [new Error("boom"), "paused"],
    ] as const;
    for (const [index, [outcome, expected]] of outcomes.entries()) {
      const id = `run-${index}`;
      show(id);
      await review(makeRequest({ id }));
      await call(actions.start);
      expect(locks.held.has(LOCK)).toBe(true);
      expect(localStorage.getItem(ACTIVE)).toBe(id);
      expect(ended).toHaveBeenCalledTimes(index);

      await run.end(outcome);
      expect(view.phase).toBe(expected);
      expect(locks.held.size).toBe(0);
      expect(localStorage.getItem(ACTIVE)).toBeNull();
      expect(active).toBeNull();
      expect(ended).toHaveBeenCalledTimes(index + 1);
      expect(ended.mock.lastCall?.[0].id).toBe(id);
    }
  });

  test("an unexpected error of the execution is explained, without saying that nothing was sent", async () => {
    const run = holdExecution();
    await renderApp();
    await review();
    await call(actions.start);
    await run.end(new Error("boom"));
    expect(view).toMatchObject({
      phase: "paused",
      startError: "Something unexpected stopped this run. Check your wallet's activity, then resume it.",
    });
    await call(() => actions.resume("run-1"));
    expect(view).toMatchObject({ phase: "running", startError: null });
  });

  test("pausing also calls useOnRunEnd, so balances refresh and old amounts are dropped", async () => {
    const run = holdExecution();
    await renderApp();
    await review();
    await call(actions.start);
    await run.end("paused");
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1", status: "paused" }));
  });
});

describe("leaving the app pages in the same tab", () => {
  const signatures = (stepId: string, confirmed: number) => ({
    kind: "safe" as const,
    phase: "proposed" as const,
    chainId: 1,
    stepId,
    stepIds: [stepId],
    confirmed,
    threshold: 3,
  });

  test("the run goes on without the provider, and is followed again after coming back", async () => {
    mockPlan.mockResolvedValue([transfer(), transfer({ id: "step-2", type: "attestation" })]);
    const run = holdExecution();
    const { unmount } = await renderApp();
    await review();
    await call(actions.start);
    unmount();
    expect(locks.held.has(LOCK)).toBe(true);

    await run.advance({
      currentStepIndex: 1,
      plan: [transfer({ status: "success" }), transfer({ id: "step-2", type: "attestation", status: "executing" })],
    });
    await act(async () => run.runs[0].options.onStepProgress?.(signatures("step-2", 2)));

    await renderApp();
    expect(view.phase).toBe("running");
    expect(view.request?.id).toBe("run-1");
    expect(view.state?.plan.map((step) => step.status)).toEqual(["success", "executing"]);
    expect(view.liveProgress["step-2"].stage).toContain("2 of 3");
    expect(active).toEqual({ id: "run-1", kind: "consolidation" });

    // Nothing that can be clicked now runs it twice, and what is mounted for a new draft leaves it alone.
    await call(() => actions.resume("run-1"));
    act(() => actions.openDraft(makeRequest({ id: "run-2" })));
    await act(async () => {});
    expect(view.phase).toBe("running");
    expect(view.state?.plan[0].status).toBe("success");
    expect(mockExecute).toHaveBeenCalledTimes(1);

    await act(async () => run.runs[0].options.onStepProgress?.(signatures("step-2", 3)));
    expect(view.liveProgress["step-2"].stage).toContain("3 of 3");
    await run.end("completed");
    expect(view.phase).toBe("done");
    expect(active).toBeNull();
    expect(locks.held.size).toBe(0);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1", status: "completed" }));
  });

  test("a run that ended meanwhile is done, and a new one can start", async () => {
    const run = holdExecution();
    const { unmount } = await renderApp();
    await review();
    await call(actions.start);
    unmount();
    await run.end("completed");
    expect(locks.held.size).toBe(0);
    expect(leave()).toBe(false);

    const { show } = await renderApp();
    expect(view.phase).toBe("done");
    expect(active).toBeNull();
    expect(ended).not.toHaveBeenCalled();

    show("run-2");
    await review(makeRequest({ id: "run-2" }));
    await call(actions.start);
    expect(view.phase).toBe("running");
    expect(mockExecute).toHaveBeenCalledTimes(2);
  });

  test("a run that paused meanwhile is paused, and Retry uses the new wallet client", async () => {
    const run = holdExecution();
    const { unmount } = await renderApp();
    await review();
    await call(actions.start);
    unmount();
    await run.advance({ plan: [failed()] });
    await run.end("paused");

    wallet.client = { account: { address: WALLET }, chain: { id: 10 } };
    await renderApp();
    expect(view.phase).toBe("paused");
    expect(view.state?.plan[0].status).toBe("failed");
    await call(() => actions.retry("run-1"));
    expect(view.phase).toBe("running");
    expect(run.runs).toHaveLength(2);
    expect(run.runs[1].wallet).toBe(wallet.client);
    expect(run.runs[1].state.plan[0].status).toBe("pending");
  });

  test("closing the tab still asks while the provider is gone", async () => {
    const run = holdExecution();
    const { unmount } = await renderApp();
    await review();
    await call(actions.start);
    unmount();
    expect(leave()).toBe(true);
    await run.end("paused");
    expect(leave()).toBe(false);
  });

  test("the choices on the dashboard stay, also with a draft, until the wallets change or it starts", async () => {
    const form: DashboardForm = {
      selection: ["row"],
      amounts: { row: "1" },
      destination: {},
      railgunBetaAccepted: false,
      isToSafe: false,
    };
    const withForm = (id: string) => makeRequest({ id, form });
    await renderApp();
    expect(draftForm).toBe(EMPTY_FORM);
    await review(withForm("run-1"));
    expect(draftForm).toMatchObject(form);
    connect(WALLET.toUpperCase().replace("0X", "0x")); // the same one
    expect(draftForm).toMatchObject(form);
    connect(WALLET, OTHER);
    expect(draftForm).toBe(EMPTY_FORM);
    connect(WALLET);
    expect(draftForm).toBe(EMPTY_FORM);

    act(() => actions.openDraft(withForm("run-2")));
    expect(draftForm).toMatchObject(form);
    act(() => actions.forgetForms());
    expect(draftForm).toBe(EMPTY_FORM);

    holdExecution();
    act(() => actions.openDraft(withForm("run-1")));
    await phase("review");
    await call(actions.start);
    expect(view.phase).toBe("running");
    expect(draftForm).toBe(EMPTY_FORM);
  });

  test("what is chosen in a Safe never shows in the accounts or in another Safe", async () => {
    const another: RunScope = { kind: "safe", safe: WALLET as Address };
    await renderApp();
    act(() => actions.updateForm(IN_SAFE, (form) => ({ ...form, selection: ["in the Safe"] })));
    expect(safeForm.selection).toEqual(["in the Safe"]);
    expect(draftForm).toBe(EMPTY_FORM);

    // Its draft starting, or one of the accounts being opened, leaves the form of the other.
    act(() => actions.openDraft(makeRequest({ id: "run-1", form: { ...EMPTY_FORM, selection: ["mine"] } })));
    expect(draftForm.selection).toEqual(["mine"]);
    expect(safeForm.selection).toEqual(["in the Safe"]);
    holdExecution();
    await phase("review");
    await call(actions.start);
    expect(view.phase).toBe("running");
    expect(draftForm).toBe(EMPTY_FORM);
    expect(safeForm.selection).toEqual(["in the Safe"]);

    act(() =>
      actions.openDraft(makeRequest({ id: "run-2", scope: another, form: { ...EMPTY_FORM, amounts: { a: "1" } } })),
    );
    expect(safeForm.amounts).toEqual({});
    expect(draftForm).toBe(EMPTY_FORM);
  });

  test("a draft can be asked for again after a reload, until it starts", async () => {
    holdExecution();
    await renderApp();
    await review();
    expect(savedDraft("run-1")).toEqual(makeRequest());
    const next = makeRequest({ sourceTokens: [makeToken(DAI_ADDRESS, 7n, 1)] });
    await review(next);
    expect(savedDraft("run-1")).toEqual(next);
    await call(actions.start);
    expect(view.phase).toBe("running");
    expect(savedDraft("run-1")).toBeNull();
  });

  test("a wallet change forgets what is chosen everywhere", async () => {
    await renderApp();
    act(() => actions.updateForm(IN_SAFE, (form) => ({ ...form, selection: ["in the Safe"] })));
    act(() => actions.updateForm(ACCOUNTS, (form) => ({ ...form, selection: ["mine"] })));
    connect(WALLET, OTHER);
    expect(safeForm).toBe(EMPTY_FORM);
    expect(draftForm).toBe(EMPTY_FORM);
  });

  test("a draft is dropped, also one that is just starting", async () => {
    holdExecution();
    const first = await renderApp();
    await review();
    const answers: (() => void)[] = [];
    chain.answer = () => new Promise<void>((resolve) => answers.push(resolve));
    await call(actions.start);
    expect(answers).toHaveLength(1);
    first.unmount();
    await act(async () => answers[0]());
    expect(locks.held.size).toBe(0);

    await renderApp();
    expect(view.phase).toBe("missing");
    await call(actions.start);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(localStorage.getItem(RECORDS)).toBeNull();
  });

  test("an action that comes after leaving does nothing, also not after coming back", async () => {
    holdExecution();
    writeRecord(makeRecord());
    const { unmount } = await renderApp();
    unmount();
    await call(() => actions.resume("run-1"));
    await renderApp();
    expect(view.phase).toBe("paused");
    expect(mockExecute).not.toHaveBeenCalled();
    await call(() => actions.resume("run-1"));
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });
});

describe("stored runs", () => {
  test("an unknown id is 'missing'", async () => {
    const { show } = await renderApp("nope");
    expect(view).toMatchObject({ phase: "missing", state: null });
    show(null);
    expect(view.phase).toBe("missing");
    await call(() => actions.resume("nope"));
    expect(mockExecute).not.toHaveBeenCalled();
    expect(locks.held.size).toBe(0);
  });

  test("an id that every object has is no run", async () => {
    writeRecord(makeRecord());
    for (const id of ["constructor", "toString", "__proto__"]) {
      const { unmount } = await renderApp(id);
      expect(view).toMatchObject({ phase: "missing", state: null });
      unmount();
    }
  });

  test("canSkip: when the rest doesn't need the wallet that is missing, which is also when skip does something", async () => {
    const other = { ...makeToken(DAI_ADDRESS, 1000n, 1), walletAddress: OTHER };
    const rest = transfer({ id: "step-2" });
    writeRecord(makeRecord({ status: "paused", plan: [failed({ inputTokens: [other] }), rest] }));
    const { unmount } = await renderApp();
    expect(view).toMatchObject({ phase: "paused", canSkip: true });
    expect(view.missingSigners.map((address) => address.toLowerCase())).toEqual([OTHER.toLowerCase()]);
    mockExecute.mockClear();
    const { end } = holdExecution();
    await call(() => actions.skip("run-1"));
    expect(mockExecute).toHaveBeenCalledTimes(1);
    await end("partial");
    unmount();

    const both = { ...rest, inputTokens: [other] } as TransactionStep;
    writeRecord(
      makeRecord({ status: "paused", updatedAt: Date.now() + 1, plan: [failed({ inputTokens: [other] }), both] }),
    );
    await renderApp();
    expect(view).toMatchObject({ phase: "paused", canSkip: false });
    mockExecute.mockClear();
    await call(() => actions.skip("run-1"));
    expect(mockExecute).not.toHaveBeenCalled();
  });

  test("until the lock has been looked up, an unfinished record may be running in another tab", async () => {
    writeRecord(makeRecord());
    locks.held.add(LOCK);
    setItem.call(localStorage, ACTIVE, "run-1");
    let answer = () => {};
    const { query } = navigator.locks;
    navigator.locks.query = () => new Promise((resolve) => (answer = () => resolve(query())));
    await renderApp();
    expect(view.isChecking).toBe(true);
    await act(async () => answer());
    expect(view).toMatchObject({ phase: "running-elsewhere", isChecking: false });
  });

  test("a stored executing record without a lock is 'paused'; with a lock held elsewhere 'running-elsewhere'", async () => {
    writeRecord(makeRecord());
    const { show } = await renderApp();
    expect(view).toMatchObject({ phase: "paused", request: null });
    expect(active).toBeNull();

    locks.held.add(LOCK);
    localStorage.setItem(ACTIVE, "run-1");
    await storageEvent(ACTIVE);
    expect(view.phase).toBe("running-elsewhere");
    expect(active).toEqual({ id: "run-1", kind: "consolidation" });

    writeRecord(makeRecord({ id: "run-2", status: "ready" }));
    await storageEvent(RECORDS);
    show("run-2");
    expect(view.phase).toBe("paused"); // the other one is running

    show("run-1");
    writeRecord(makeRecord({ status: "completed" }));
    await storageEvent(RECORDS);
    expect(view.phase).toBe("done");
  });

  test("a record of the version before, executing and saved in the last 30 minutes, may be running in a tab of that version", async () => {
    const minutes = (n: number) => Date.now() - n * 60_000;
    const cases: [Partial<ConsolidationState>, boolean][] = [
      [{ updatedAt: minutes(5) }, true],
      [{ updatedAt: minutes(31) }, false],
      [{ updatedAt: minutes(5), kind: "consolidation" }, false], // this version takes the lock
      [{ updatedAt: minutes(5), status: "paused" }, false],
    ];
    const { show } = await renderApp();
    for (const [index, [over, expected]] of cases.entries()) {
      const id = `old-${index}`;
      writeRecord(makeRecord({ id, ...over }));
      await storageEvent(RECORDS);
      show(id);
      expect(view).toMatchObject({ phase: "paused", mayRunInOlderTab: expected });
    }
  });

  test("another tab that closes during its run is noticed without an event", async () => {
    vi.useFakeTimers();
    try {
      writeRecord(makeRecord());
      locks.held.add(LOCK);
      localStorage.setItem(ACTIVE, "run-1");
      await renderApp();
      expect(view.phase).toBe("running-elsewhere");
      locks.held.clear();
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(view.phase).toBe("paused");
      expect(active).toBeNull();
      expect(vi.getTimerCount()).toBe(0); // and the poll stops
    } finally {
      vi.useRealTimers();
    }
  });

  test("resume re-reads the record from storage", async () => {
    holdExecution();
    writeRecord(makeRecord());
    await renderApp();
    const attempt = { nonce: 9, startedAt: 1, sent: [{ hash: HASH, isFinalCall: true }] };
    writeRecord(makeRecord({ plan: [transfer({ status: "executing", attempt })], updatedAt: 5 })); // no event yet

    await call(() => actions.resume("run-1"));

    expect(mockExecute.mock.calls[0][0].plan[0].attempt).toEqual(attempt);
    expect(view.phase).toBe("running");
  });

  test("resume of a run that another tab finished meanwhile sends nothing", async () => {
    writeRecord(makeRecord());
    await renderApp();
    writeRecord(makeRecord({ status: "completed", updatedAt: 5 }));
    await call(() => actions.resume("run-1"));
    expect(mockExecute).not.toHaveBeenCalled();
    expect(view.phase).toBe("done");
    expect(locks.held.size).toBe(0);
  });

  test("resume with a missing wallet doesn't send and lists it", async () => {
    holdExecution();
    writeRecord(makeRecord());
    wallet.connected = [OTHER];
    await renderApp();
    await call(() => actions.resume("run-1"));
    expect(view).toMatchObject({ phase: "paused", missingSigners: [WALLET] });
    expect(mockExecute).not.toHaveBeenCalled();
    expect(locks.held.size).toBe(0);

    connect(WALLET.toLowerCase());
    expect(view.missingSigners).toEqual([]);
    await call(() => actions.resume("run-1"));
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });

  test("resume can be awaited before anything else was opened", async () => {
    mockExecute.mockImplementation(async function* (state: ConsolidationState) {
      yield { ...state, status: "completed", updatedAt: Date.now() };
    });
    writeRecord(makeRecord());
    await renderApp();
    await act(() => actions.resume("run-1"));
    expect(view.phase).toBe("done");
  });

  test("'another is running' goes when that run ends, in this tab or another", async () => {
    const run = holdExecution();
    writeRecord(makeRecord({ id: "run-2", status: "paused" }));
    const { show } = await renderApp();
    await review();
    await call(actions.start);
    await call(() => actions.resume("run-2"));
    show("run-2");
    expect(view.startError).toBe("Another consolidation is running");
    await run.end("completed");
    expect(view.startError).toBeNull();

    locks.held.add(LOCK);
    localStorage.setItem(ACTIVE, "run-3");
    await call(() => actions.resume("run-2"));
    expect(view.startError).toBe("Another consolidation is running");
    locks.held.clear();
    localStorage.removeItem(ACTIVE);
    await storageEvent(ACTIVE);
    expect(view.startError).toBeNull();
  });

  test("'another is running' also goes when that tab closes and its id was never stored", async () => {
    vi.useFakeTimers();
    try {
      writeRecord(makeRecord());
      locks.held.add(LOCK);
      await renderApp();
      await act(async () => void actions.resume("run-1"));
      expect(view.startError).toBe("Another consolidation is running");
      locks.held.clear();
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(view.startError).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("'connect your wallet' goes once the wallet is there", async () => {
    writeRecord(makeRecord());
    wallet.client = undefined;
    await renderApp();
    await call(() => actions.resume("run-1"));
    expect(view.startError).toBe("Connect your wallet to continue.");
    wallet.client = { account: { address: WALLET }, chain: { id: 1 } };
    connect(WALLET, OTHER);
    expect(view.startError).toBeNull();
  });

  test("resume without a wallet client says so", async () => {
    writeRecord(makeRecord());
    wallet.client = undefined;
    await renderApp();
    await call(() => actions.resume("run-1"));
    expect(view).toMatchObject({ phase: "paused", startError: "Connect your wallet to continue." });
  });

  test("retry and skip take the lock and re-read the record too", async () => {
    const run = holdExecution();
    writeRecord(makeRecord({ status: "paused", plan: [failed()] }));
    await renderApp();

    // Another tab has it: nothing happens here.
    locks.held.add(LOCK);
    await call(() => actions.retry("run-1"));
    await call(() => actions.skip("run-1"));
    expect(mockExecute).not.toHaveBeenCalled();
    expect(view.startError).toBe("Another consolidation is running");
    expect(readRecords()["run-1"].status).toBe("paused");
    locks.held.clear();

    const reported = { nonce: 9, startedAt: 1, sent: [], reported: true };
    writeRecord(
      makeRecord({ status: "paused", plan: [failed({ attempt: reported }), transfer({ id: "step-2" })], updatedAt: 5 }),
    );
    await call(() => actions.retry("run-1"));
    expect(mockExecute.mock.calls[0][0]).toMatchObject({
      status: "ready",
      currentStepIndex: 0,
      results: {},
      plan: [{ id: "step-1", status: "pending", attempt: reported }, { id: "step-2" }],
    });
    expect(locks.held.has(LOCK)).toBe(true);
    await run.end("paused");

    const second = [transfer({ status: "success" }), failed({ id: "step-2" }), transfer({ id: "step-3" })];
    writeRecord(makeRecord({ status: "paused", plan: second, updatedAt: Date.now() + 1000 }));
    await call(() => actions.skip("run-1"));
    expect(mockExecute.mock.calls[1][0]).toMatchObject({
      status: "ready",
      currentStepIndex: 2,
      plan: [{ status: "success" }, { status: "skipped" }, { status: "pending" }],
      results: { "step-2": { status: "skipped" } },
    });
  });

  test("retry and skip act on the whole batch", async () => {
    const execution = { via: "smart" as const, smartAddress: WALLET, atomic: true, batchId: "b1" };
    holdExecution();
    writeRecord(makeRecord({ status: "paused", plan: [failed({ execution }), failed({ id: "step-2", execution })] }));
    await renderApp();
    await call(() => actions.retry("run-1"));
    expect(mockExecute.mock.calls[0][0]).toMatchObject({
      currentStepIndex: 0,
      plan: [{ status: "pending" }, { status: "pending" }],
    });
  });

  test("resume of a run with a failed step tries that step again, and never leaves it out", async () => {
    holdExecution();
    writeRecord(makeRecord({ status: "paused", plan: [failed(), transfer({ id: "step-2" })] }));
    await renderApp();
    await call(() => actions.resume("run-1"));
    expect(mockExecute.mock.calls[0][0]).toMatchObject({ results: {}, plan: [{ status: "pending" }, {}] });
  });

  test("skip doesn't need the wallet of the step it leaves out", async () => {
    holdExecution();
    const gone = failed({ inputTokens: [makeToken(DAI_ADDRESS, 1n, 1, { walletAddress: OTHER })] });
    writeRecord(makeRecord({ status: "paused", plan: [gone, transfer({ id: "step-2" })] }));
    await renderApp();
    await call(() => actions.retry("run-1"));
    expect(mockExecute).not.toHaveBeenCalled();
    await call(() => actions.skip("run-1"));
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });
});

describe("a payment that paused", () => {
  const RECIPIENT = "0x9e21aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab7d4" as Address;
  const usdc = (amount: bigint, walletAddress: Address = WALLET) =>
    makeToken(USDC_ETHEREUM, amount, 1, { walletAddress });
  const pausedError = (code: string, missing?: bigint): TransactionError => ({
    code,
    title: "",
    message: "",
    recoverable: true,
    timestamp: 1,
    ...(missing === undefined ? {} : { missing }),
  });
  /** Pays 2,000 USDC from WALLET after a swap brought 1,990 of them. */
  const pausedPayment = (error: TransactionError, payOverrides: Partial<TransactionStep> = {}, more = {}) => {
    const swap = transfer({ id: "swap", status: "success", outputToken: { ...usdc(1990n), provenance: "swap" } });
    const pay = transfer({
      id: "pay",
      status: "failed",
      inputTokens: [{ ...usdc(1990n), provenance: "swap" }],
      outputToken: { ...usdc(2000n, RECIPIENT), provenance: "pay" },
      exactAmount: 2000n,
      error,
      ...payOverrides,
    });
    return makeRecord({
      kind: "payment",
      status: "paused",
      currentStepIndex: 1,
      plan: [swap, pay],
      results: {
        swap: { stepId: "swap", chainId: 1, status: "success", actualOutput: swap.outputToken },
        pay: { stepId: "pay", chainId: 1, status: "failed", error },
      },
      destinationToken: usdc(0n),
      payment: { recipient: RECIPIENT, amount: 2000n },
      ...more,
    });
  };
  const short = (more = {}) => pausedPayment(pausedError("PAYMENT_SHORTFALL", 10n), {}, more);
  const sent = (nonce: number) => ({
    nonce,
    startedAt: 1,
    sent: [{ hash: HASH, isFinalCall: true, maxFeePerGas: 7n, maxPriorityFeePerGas: 1n }],
    reported: true,
  });
  const unsure = (attempt: TransactionStep["attempt"], more = {}) =>
    pausedPayment(pausedError("PAYMENT_UNCERTAIN"), { attempt }, more);
  const payStep = (state: ConsolidationState) => state.plan.find((step) => step.id === "pay");

  test("a later save keeps the mark of whose the recipient is", async () => {
    writeRecord(short({ payment: { recipient: RECIPIENT, amount: 2000n, recipientIsOwn: false } }));
    await renderApp();
    await act(() => actions.keepMoney("run-1"));
    expect(readRecords()["run-1"].payment).toMatchObject({ outcome: "not-sent", recipientIsOwn: false });
  });

  test("keepMoney: partial, outcome 'not-sent', can't be resumed", async () => {
    writeRecord(short());
    await renderApp();

    await act(() => actions.keepMoney("run-1"));

    const kept = readRecords()["run-1"];
    expect(kept).toMatchObject({
      status: "partial",
      payment: { recipient: RECIPIENT, amount: 2000n, outcome: "not-sent" },
    });
    expect(payStep(kept)?.status).toBe("skipped");
    expect(kept.results.pay.status).toBe("skipped");
    expect(mockExecute).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ status: "partial" }));
    expect(view.phase).toBe("done");

    for (const action of [actions.resume, actions.retry, actions.skip, actions.keepMoney]) {
      await act(() => action("run-1"));
    }
    expect(mockExecute).not.toHaveBeenCalled();
    expect(readRecords()["run-1"]).toEqual(kept);

    // Paused before the payment: money may still be on its way (a bridge without its claim). Not ended here.
    const earlier = pausedPayment(
      pausedError("PAYMENT_SHORTFALL", 10n),
      { status: "pending", error: undefined },
      {
        id: "run-3",
        currentStepIndex: 0,
        plan: [failed({ id: "swap" }), { ...short().plan[1], status: "pending", error: undefined }],
        results: { swap: { stepId: "swap", chainId: 1, status: "failed", error: pausedError("USER_REJECTED") } },
      },
    );
    writeRecord(earlier);
    await act(() => actions.keepMoney("run-3"));
    expect(readRecords()["run-3"]).toEqual(earlier);

    // A payment that may be out is never called "not sent".
    writeRecord(unsure(sent(5), { id: "run-2" }));
    await act(() => actions.keepMoney("run-2"));
    expect(readRecords()["run-2"]).toEqual(unsure(sent(5), { id: "run-2" }));
    expect(view.startError).toBeNull(); // shown on that run's page, not this one
  });

  test("skip never leaves out the payment", async () => {
    holdExecution();
    writeRecord(short());
    await renderApp();
    expect(view.canSkip).toBe(false);

    await act(() => actions.skip("run-1"));

    expect(mockExecute).not.toHaveBeenCalled();
    expect(readRecords()["run-1"]).toEqual(short());
  });

  test.each([false, true])("review of additional deposits controls saving and starting (%s)", async (approve) => {
    const run = holdExecution();
    const source = makeToken(DAI_ADDRESS, 20n, 1, { symbol: "DAI" });
    const swap = transfer({
      id: "s",
      type: "swap",
      inputTokens: [source],
      outputToken: { ...usdc(19n), provenance: "s" },
    });
    const deposit = transfer({ id: "gas", type: "gas-topup", inputTokens: [makeToken(zeroAddress, 100n, 1)] });
    mockPlan.mockResolvedValue([deposit, swap]);
    writeRecord(short());
    await renderApp();
    const review = vi.fn(async () => approve);
    if (approve) await call(() => actions.addTopUp("run-1", source, review));
    else await act(() => actions.addTopUp("run-1", source, review));
    expect(review).toHaveBeenCalledWith([deposit]);
    expect(mockExecute).toHaveBeenCalledTimes(approve ? 1 : 0);
    if (approve) {
      expect(readRecords()["run-1"].plan.map((s) => s.id)).toContain("topup-1-gas");
      await run.end("completed");
    } else expect(readRecords()["run-1"]).toEqual(short());
  });
  test("addTopUp plans that token alone into the holding wallet, puts it before the payment, saves, then runs", async () => {
    const run = holdExecution();
    const source = makeToken(DAI_ADDRESS, 20n, 1, { symbol: "DAI" });
    const swap = transfer({
      id: "step-1",
      type: "swap",
      inputTokens: [source],
      outputToken: { ...usdc(19n), provenance: "step-1" },
    });
    mockPlan.mockResolvedValue([swap]);
    writeRecord(short());
    await renderApp();

    await call(() => actions.addTopUp("run-1", source));

    // What the run holds in the holding wallet is out of the plan's reach: here the payment's gas (none planned).
    expect(mockPlan).toHaveBeenCalledWith(
      [source],
      short().destinationToken,
      [WALLET],
      undefined,
      expect.any(Map),
      undefined,
      undefined,
      undefined,
      [{ chainId: 1, walletAddress: WALLET, wei: 0n }],
    );
    const started = mockExecute.mock.calls[0][0] as ConsolidationState;
    expect(started.plan.map((step) => step.id)).toEqual(["swap", "topup-1-step-1", "pay"]);
    expect(readRecords()["run-1"].plan.map((step) => step.id)).toEqual(["swap", "topup-1-step-1", "pay"]);
    await run.end("completed");

    // Only for a payment that is short, and never from a wallet that isn't connected.
    mockPlan.mockClear();
    writeRecord(unsure(sent(5), { id: "run-2" }));
    await act(() => actions.addTopUp("run-2", source));
    writeRecord(short());
    await act(() => actions.addTopUp("run-1", { ...source, walletAddress: OTHER }));
    expect(mockPlan).not.toHaveBeenCalled();
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });

  test("addTopUp on a Safe's payment takes a token of that Safe and of nothing else", async () => {
    const run = holdExecution();
    const OTHER_SAFE = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
    const safeOf = (address: Address) => ({
      kind: "safe" as const,
      address,
      ownerAddress: WALLET,
      deployments: {
        1: { chainId: 1, owners: [WALLET], threshold: 1, nonce: 0, version: "1.4.1", controlled: true },
      },
      fetchedAt: 0,
    });
    const accounts = { [SAFE]: safeOf(SAFE), [OTHER_SAFE]: safeOf(OTHER_SAFE) };
    const base = short();
    const inSafe = (provenance?: string) => ({ ...usdc(1990n, SAFE), ...(provenance ? { provenance } : {}) });
    const record: ConsolidationState = {
      ...base,
      accounts,
      sourceTokens: [makeToken(DAI_ADDRESS, 1000n, 1, { walletAddress: SAFE })],
      destinationToken: usdc(0n, SAFE),
      plan: [
        { ...base.plan[0], outputToken: inSafe("swap") },
        { ...base.plan[1], inputTokens: [inSafe("swap")] },
      ],
      results: { ...base.results, swap: { ...base.results.swap, actualOutput: inSafe("swap") } },
    };
    const dai = (walletAddress: Address) => makeToken(DAI_ADDRESS, 20n, 1, { symbol: "DAI", walletAddress });
    writeRecord(record);
    await renderApp();

    for (const wallet of [WALLET, OTHER_SAFE]) {
      await act(() => actions.addTopUp("run-1", dai(wallet)));
      expect(view.startError).toBe("Money can only be added from the Safe that pays.");
    }
    expect(mockPlan).not.toHaveBeenCalled();
    expect(readRecords()["run-1"]).toEqual(record);

    mockPlan.mockResolvedValue([
      transfer({
        id: "step-1",
        type: "swap",
        inputTokens: [dai(SAFE)],
        outputToken: { ...usdc(19n, SAFE), provenance: "step-1" },
      }),
    ]);
    await call(() => actions.addTopUp("run-1", dai(SAFE)));
    // The Safe is among the wallets, or planning refuses its token.
    expect(mockPlan.mock.calls[0].slice(0, 3)).toEqual([[dai(SAFE)], usdc(0n, SAFE), [WALLET, SAFE]]);
    const started = mockExecute.mock.calls[0][0] as ConsolidationState;
    expect(started.plan.map((step) => step.id)).toEqual(["swap", "topup-1-step-1", "pay"]);
    await run.end("completed");

    // And an account's payment never takes a Safe's.
    mockPlan.mockClear();
    writeRecord(short({ id: "run-2", accounts }));
    await act(() => actions.addTopUp("run-2", dai(SAFE)));
    expect(mockPlan).not.toHaveBeenCalled();
    expect(readRecords()["run-2"]).toEqual(short({ id: "run-2", accounts }));
  });

  test("addTopUp knows a smart wallet that was connected after the run was planned", async () => {
    holdExecution();
    chain.contracts.add(OTHER.toLowerCase());
    wallet.connected = [WALLET, OTHER];
    wallet.client = {
      account: { address: WALLET },
      chain: { id: 1 },
      getCapabilities: async () => ({ 1: { atomic: { status: "supported" } } }),
    };
    // Kept as it was saved, also when the chain says otherwise now.
    chain.contracts.add(SAFE);
    const saved = { kind: "safe" as const, address: SAFE, ownerAddress: WALLET, deployments: {}, fetchedAt: 0 };
    const source = makeToken(DAI_ADDRESS, 20n, 1, { symbol: "DAI" });
    mockPlan.mockResolvedValue([
      transfer({ type: "swap", inputTokens: [source], outputToken: { ...usdc(19n), provenance: "step-1" } }),
    ]);
    writeRecord(short({ accounts: { [SAFE]: saved } }));
    await renderApp();

    await call(() => actions.addTopUp("run-1", source));
    await waitFor(() => expect(mockExecute).toHaveBeenCalled());

    const accounts = mockPlan.mock.calls[0][4] as AccountsMap;
    expect(accounts.get(OTHER.toLowerCase())).toMatchObject({
      kind: "smart",
      address: OTHER,
      deployments: { 1: { chainId: 1, atomic: "supported" } },
    });
    expect(accounts.get(SAFE)).toEqual(saved);
    expect(accounts.has(WALLET.toLowerCase())).toBe(false);
    // The new steps need it too, also after a reload.
    const { accounts: stored } = readRecords()["run-1"];
    expect(stored?.[OTHER.toLowerCase()]).toMatchObject({ kind: "smart" });
    expect(stored?.[SAFE]).toEqual(saved);
  });

  test("addTopUp refuses a token that brings too little, before anything is saved or run", async () => {
    const source = makeToken(DAI_ADDRESS, 6n, 1, { symbol: "DAI" });
    const swap = transfer({
      id: "step-1",
      type: "swap",
      inputTokens: [source],
      outputToken: { ...usdc(5n), provenance: "step-1" },
    });
    mockPlan.mockResolvedValue([swap]);
    writeRecord(short());
    await renderApp();

    await act(() => actions.addTopUp("run-1", source));

    // 1,990 arrived and 5 more would come: 2,000 needs 10 more, and nothing was added.
    expect(view.startError).toBe("This isn't enough. You need 0.01 USDC more.");
    expect(readRecords()["run-1"]).toEqual(short());
    expect(mockExecute).not.toHaveBeenCalled();
  });

  test("Send again sends it once more, and says only beside which ones", async () => {
    const run = holdExecution();
    const asked = unsure(sent(5));
    for (const step of asked.plan) if (step.error) step.error = { ...step.error, sends: ["first"] };
    writeRecord(asked);
    await renderApp();

    await call(() => actions.sendPaymentAgain("run-1"));
    const [started, , options] = mockExecute.mock.calls[0] as unknown as [ConsolidationState, unknown, object];
    expect(payStep(started)).toMatchObject({ status: "pending", attempt: undefined, retryHints: undefined });
    expect(options).toMatchObject({ goOnAnyway: { sends: [], sendAgain: ["first"] } });
    expect(started.payment?.earlierTries).toEqual([{ at: expect.any(Number), hashes: [HASH], sameNonce: false }]);
    // Saved before it is sent.
    expect(payStep(readRecords()["run-1"])?.attempt).toBeUndefined();
    await run.end("completed");
  });

  test("Check again on an unsure payment is no yes to a second one", async () => {
    const run = holdExecution();
    writeRecord(unsure(sent(5)));
    await renderApp();
    await call(() => actions.retry("run-1"));
    expect(mockExecute.mock.calls[0]).toHaveLength(3);
    expect((mockExecute.mock.calls[0] as unknown as [unknown, unknown, object])[2]).not.toHaveProperty(
      "goOnAnyway",
      expect.anything(),
    );
    await run.end("completed");
  });

  test("confirmPaid with a wrong hash changes nothing; with the right one completes the run", async () => {
    writeRecord(unsure(sent(5)));
    await renderApp();

    mockCheck.mockResolvedValue({ ok: false, reason: "This transaction didn't send this payment." });
    expect(await act(() => actions.confirmPaid("run-1", HASH))).toBe(false);
    expect(readRecords()["run-1"]).toEqual(unsure(sent(5)));
    expect(view.startError).toBe("This transaction didn't send this payment.");

    mockCheck.mockResolvedValue({ ok: true });
    const right = `0x${"2".padStart(64, "0")}` as Hex;
    expect(await act(() => actions.confirmPaid("run-1", right))).toBe(true);

    expect(mockCheck).toHaveBeenLastCalledWith(expect.objectContaining({ id: "run-1", status: "paused" }), right);
    const paid = readRecords()["run-1"];
    expect(paid).toMatchObject({ status: "completed", payment: { outcome: "paid" } });
    expect(paid.results.pay).toMatchObject({ status: "success", transactionHash: right });
    expect(payStep(paid)).toMatchObject({ status: "success", transactionHash: right });
    expect(mockExecute).not.toHaveBeenCalled();
    expect(view.phase).toBe("done");
  });

  test("closeAsPaid ends a payment that had arrived already: it sends nothing and can't go on", async () => {
    const asked = { chainId: 1, wallet: RECIPIENT, holder: RECIPIENT, tokens: [], askedAt: 1 };
    const id = addSend({ ...asked, runId: "earlier", stepIds: ["pay"], nonce: 5, hashes: [HASH] }) as string;
    const paidBefore = [{ id, hash: HASH, chainId: 1, from: RECIPIENT, isLanded: true }];
    const state = pausedPayment({ ...pausedError("EARLIER_SEND_LANDED"), paidBefore }, {});
    writeRecord(state);
    await renderApp();
    await act(() => actions.closeAsPaid("run-1"));
    const closed = readRecords()["run-1"];
    expect(closed).toMatchObject({ status: "partial", payment: { outcome: "not-sent", paidBefore } });
    expect(payStep(closed)?.status).toBe("skipped");
    expect(allSends().find((send) => send.id === id)).toMatchObject({
      toldHash: HASH,
      acceptedBy: ["run-1:closed:paid"],
    });
    expect(view.phase).toBe("done");
    for (const action of [actions.resume, actions.retry, actions.goOnAnyway]) await act(() => action("run-1"));
    expect(mockExecute).not.toHaveBeenCalled();
    expect(readRecords()["run-1"]).toEqual(closed);

    writeRecord(short({ id: "run-2" }));
    await act(() => actions.closeAsPaid("run-2"));
    expect(readRecords()["run-2"]).toEqual(short({ id: "run-2" }));
  });

  test("closeWithoutOutcome ends a payment nobody can tell was sent: neither paid nor not sent, and it sends nothing", async () => {
    // Sent again at a fresh nonce, and then the money was gone: Send again and adding money can't help.
    const deadEnd = unsure(undefined, {
      payment: { recipient: RECIPIENT, amount: 2000n, earlierTries: [{ at: 1, hashes: [HASH], sameNonce: false }] },
    });
    writeRecord(deadEnd);
    await renderApp();

    await act(() => actions.closeWithoutOutcome("run-1"));

    const closed = readRecords()["run-1"];
    expect(closed.status).toBe("partial");
    expect(closed.payment?.outcome).toBeUndefined();
    expect(closed.payment?.earlierTries).toEqual(deadEnd.payment?.earlierTries);
    expect(payStep(closed)?.status).toBe("skipped");
    expect(closed.results.pay.status).toBe("skipped");
    expect(mockExecute).not.toHaveBeenCalled();
    expect(view.phase).toBe("done");

    for (const action of [actions.resume, actions.retry, actions.keepMoney, actions.closeWithoutOutcome]) {
      await act(() => action("run-1"));
    }
    expect(mockExecute).not.toHaveBeenCalled();
    expect(readRecords()["run-1"]).toEqual(closed);

    // Short, not unsure: that one has "Keep the money instead".
    writeRecord(short({ id: "run-2" }));
    await act(() => actions.closeWithoutOutcome("run-2"));
    expect(readRecords()["run-2"]).toEqual(short({ id: "run-2" }));
  });
});

describe("full storage, with the real executor and a mocked wallet", () => {
  const sendTransaction = vi.fn();
  const attemptIn = (value: string) =>
    parse<Record<string, ConsolidationState>>(value)["run-1"]?.plan[0].attempt as TransactionStep["attempt"];

  beforeEach(async () => {
    const { executeConsolidationPlan } = await vi.importActual<typeof import("~/lib/execution")>("~/lib/execution");
    mockExecute.mockImplementation(executeConsolidationPlan);
    sendTransaction.mockReset().mockResolvedValue(HASH);
    wallet.client = { account: { address: WALLET }, chain: { id: 1 }, switchChain: vi.fn(), sendTransaction };
    vi.mocked(estimateGas).mockResolvedValue(100_000n);
    vi.mocked(getTransactionCount).mockImplementation(async () => chain.nonce);
    vi.mocked(waitForTransactionReceipt).mockResolvedValue({
      status: "success",
      transactionHash: HASH,
      logs: [],
    } as never);
  });

  test("storage fills up during a run: the wallet isn't asked, the run pauses, and Retry works once there is room", async () => {
    await renderApp();
    await review();
    let wasFull = false;
    storage.full = (value) => {
      wasFull ||= attemptIn(value) !== undefined; // from the first attempt on, nothing fits
      return wasFull;
    };
    await call(actions.start);
    await phase("paused");

    expect(sendTransaction).not.toHaveBeenCalled();
    expect(view.state?.results["step-1"].error?.code).toBe("RUN_NOT_SAVED");
    expect(view.state?.plan[0].attempt).toBeUndefined();
    expect(readRecords()["run-1"].status).toBe("executing"); // the stored one is behind
    expect(locks.held.size).toBe(0);

    await call(() => actions.retry("run-1")); // still full
    await phase("paused");
    expect(view.state?.results["step-1"].error?.code).toBe("RUN_NOT_SAVED");
    expect(sendTransaction).not.toHaveBeenCalled();

    storage.full = () => false;
    await call(() => actions.retry("run-1"));
    await phase("done");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(readRecords()["run-1"]).toMatchObject({ status: "completed", kind: "consolidation" });
  });

  test("storage fills up after a hash came back: the hash stays in memory and is written later", async () => {
    let confirm: () => void = () => {};
    vi.mocked(waitForTransactionReceipt).mockReturnValue(
      new Promise((resolve) => {
        confirm = () => resolve({ status: "success", transactionHash: HASH, logs: [] } as never);
      }),
    );
    await renderApp();
    await review();
    storage.full = (value) => (attemptIn(value)?.sent.length ?? 0) > 0;
    await call(actions.start);
    await waitFor(() => expect(sendTransaction).toHaveBeenCalledTimes(1));
    await act(async () => {});

    expect(readRecords()["run-1"].plan[0].attempt).toMatchObject({ nonce: 5, sent: [] });
    expect(getSnapshot()["run-1"].plan[0].attempt?.sent).toMatchObject([{ hash: HASH }]);
    expect(view.phase).toBe("running");

    storage.full = () => false;
    await act(async () => confirm());
    await phase("done");
    expect(readRecords()["run-1"].plan[0].transactionHash).toBe(HASH);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("RunBar", () => {
  const bar = (
    <QueryClientProvider client={new QueryClient()}>
      <RunProvider>
        <RunBar />
      </RunProvider>
    </QueryClientProvider>
  );

  test.each([
    ["consolidation", "Consolidating"],
    ["payment", "Sending"],
  ] as const)("a %s running elsewhere is linked on other pages, not on /run", async (kind, text) => {
    writeRecord(makeRecord({ kind }));
    locks.held.add(LOCK);
    localStorage.setItem(ACTIVE, "run-1");
    path.current = "/dashboard";
    const { container, unmount } = render(bar);
    await waitFor(() => expect(container).toHaveTextContent(text));
    expect(screen.getByRole("link", { name: /Open$/ })).toHaveAttribute("href", "/run?id=run-1");
    unmount();

    // Its own page shows it already.
    path.current = "/run/";
    path.search = "?id=run-1";
    const again = render(bar);
    await act(async () => {});
    expect(again.container).toBeEmptyDOMElement();
  });

  test("on the page of another run it is shown", async () => {
    writeRecord(makeRecord());
    locks.held.add(LOCK);
    localStorage.setItem(ACTIVE, "run-1");
    path.current = "/run";
    path.search = "?id=run-2";
    const { container } = render(bar);
    await waitFor(() => expect(container).toHaveTextContent("Consolidating"));
    expect(screen.getByRole("link", { name: /Open$/ })).toHaveAttribute("href", "/run?id=run-1");
  });

  test.each([
    ["consolidation", "Consolidation paused"],
    ["payment", "Payment paused"],
  ] as const)(
    "a %s that paused out of sight is shown until its page is opened, and another can start",
    async (kind, text) => {
      const run = holdExecution();
      const client = new QueryClient();
      const app = () => (
        <QueryClientProvider client={client}>
          <RunProvider>
            <Always />
            <Page id="run-1" />
            <RunBar />
          </RunProvider>
        </QueryClientProvider>
      );
      const { rerender } = render(app());
      await act(async () => {});
      await review(makeRequest({ kind }));
      await call(actions.start);
      await run.end("paused");

      expect(view.phase).toBe("paused");
      expect(active).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent(text);
      expect(screen.getByRole("link", { name: /Open$/ })).toHaveAttribute("href", "/run?id=run-1");

      // Not on its own page.
      path.current = "/run";
      path.search = "?id=run-1";
      rerender(app());
      expect(screen.queryByRole("status")).not.toBeInTheDocument();

      // It was seen, so it isn't shown again.
      path.search = "?id=run-2";
      rerender(app());
      expect(screen.queryByRole("status")).not.toBeInTheDocument();

      // Going on, it is shown again, and so is how it ends.
      await call(() => actions.resume("run-1"));
      expect(screen.getByRole("status")).toHaveTextContent(kind === "payment" ? "Sending" : "Consolidating");
      await run.end("completed");
      expect(screen.getByRole("link", { name: /View$/ })).toHaveAttribute("href", "/run?id=run-1");

      // Until its result is opened.
      path.search = "?id=run-1";
      rerender(app());
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      path.search = "?id=run-2";
      rerender(app());
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    },
  );

  test("it says when the wallet asks something", async () => {
    const run = holdExecution();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RunProvider>
          <Always />
          <Page id="run-1" />
          <RunBar />
        </RunProvider>
      </QueryClientProvider>,
    );
    await act(async () => {});
    await review(makeRequest({}));
    await call(actions.start);
    expect(screen.getByRole("status")).toHaveTextContent("Consolidating");

    let answer = () => {};
    await act(async () => void watchWalletRequest(new Promise<void>((resolve) => (answer = resolve))));
    expect(screen.getByRole("status")).toHaveTextContent("Confirm in your wallet");
    await act(async () => answer());
    expect(screen.getByRole("status")).toHaveTextContent("Consolidating");
    await run.end("completed");
  });

  test.each(["completed", "partial", "paused"] as const)(
    "a run that ends %s on its own page isn't shown afterwards",
    async (status) => {
      const run = holdExecution();
      path.current = "/run";
      path.search = "?id=run-1";
      const client = new QueryClient();
      const app = () => (
        <QueryClientProvider client={client}>
          <RunProvider>
            <Always />
            <Page id="run-1" />
            <RunBar />
          </RunProvider>
        </QueryClientProvider>
      );
      const { rerender } = render(app());
      await act(async () => {});
      await review(makeRequest({}));
      await call(actions.start);
      await run.end(status);
      path.current = "/dashboard";
      path.search = "";
      rerender(app());
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    },
  );

  test("a run that was seen paused, went on and paused again out of sight is shown", async () => {
    const run = holdExecution();
    path.current = "/run";
    path.search = "?id=run-1";
    const client = new QueryClient();
    const app = () => (
      <QueryClientProvider client={client}>
        <RunProvider>
          <Always />
          <Page id="run-1" />
          <RunBar />
        </RunProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(app());
    await act(async () => {});
    await review(makeRequest({}));
    await call(actions.start);
    await run.end("paused");
    await call(() => actions.resume("run-1"));
    path.current = "/dashboard";
    path.search = "";
    rerender(app());
    expect(screen.getByRole("status")).toHaveTextContent("Consolidating");
    await run.end("paused");
    expect(screen.getByRole("status")).toHaveTextContent("Consolidation paused");
  });

  test("a paused record of another tab or an earlier visit isn't shown", async () => {
    writeRecord(makeRecord({ status: "paused" }));
    const { container } = render(bar);
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  test("nothing is shown without a run", async () => {
    path.current = "/dashboard";
    const { container } = render(bar);
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });
});
