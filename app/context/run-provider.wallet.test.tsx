import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { connect, disconnect, getConnection, mock as mockConnector, switchChain } from "@wagmi/core";
import { stringify } from "superjson";
import { DAI_ADDRESS, makeState, makeStep, makeToken, USDC_ETHEREUM, WALLET } from "test/test-helpers";
import type { Address, WalletClient } from "viem";
import { http } from "viem";
import { mainnet, optimism } from "viem/chains";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Config, createConfig, WagmiProvider } from "wagmi";
import { forgetUnsavedConsolidations } from "~/lib/consolidation-store";
import type { ConsolidationState, TransactionStep } from "~/lib/types";
import { RunProvider, type RunView, useRun, useRunActions } from "./run-provider";
import { forgetTabRuns } from "./tab-runs";

// The other provider tests mock the wallet client as always there. Here it is the one of wagmi, which asks the
// connector first and so comes some time after the first render.

const OTHER = "0x7A3f00000000000000000000000000000000C8E2" as Address;
const UNREACHABLE =
  "Your wallet is connected, but we can't reach it. Unlock it or switch it to another network, then try again.";

const mockPlan = vi.hoisted(() => vi.fn());
vi.mock("~/lib/planning", () => ({ planConsolidation: mockPlan }));
const mockExecute = vi.hoisted(() => vi.fn());
vi.mock("~/lib/execution", () => ({ executeConsolidationPlan: mockExecute }));
const balances = vi.hoisted(() => ({ read: async () => {} }));
vi.mock("~/lib/run-balances", () => ({ balanceShortfall: () => balances.read().then(() => null) }));
vi.mock("~/context/token-price-provider", () => ({
  TokenPriceProvider: () => null, // for test-helpers
  usePriceMap: () => ({ priceFor: () => undefined }),
  useRegisterPrices: vi.fn(),
}));

/** What the connector does when wagmi asks for its chain. */
let answer: () => Promise<void>;
const after = (ms: number) => () => new Promise<void>((resolve) => setTimeout(resolve, ms));

let config: Config;
let view: RunView;
let actions: ReturnType<typeof useRunActions>;

function Page() {
  view = useRun("run-1");
  actions = useRunActions();
  return null;
}

async function renderApp() {
  render(
    <WagmiProvider config={config} reconnectOnMount={false}>
      <QueryClientProvider client={new QueryClient()}>
        <RunProvider>
          <Page />
        </RunProvider>
      </QueryClientProvider>
    </WagmiProvider>,
  );
  await act(async () => {});
}

const transfer = (overrides: Partial<TransactionStep> = {}) =>
  makeStep({
    id: "step-1",
    type: "transfer",
    status: "pending",
    chainId: 1,
    inputTokens: [makeToken(DAI_ADDRESS, 1000n, 1)],
    outputToken: makeToken(DAI_ADDRESS, 1000n, 1),
    ...overrides,
  });
const error = { code: "USER_REJECTED" as const, title: "", message: "", recoverable: true, timestamp: 1 };
const store = (...plan: TransactionStep[]) =>
  localStorage.setItem(
    "octocash:consolidations",
    stringify({
      "run-1": makeState({
        id: "run-1",
        status: "paused",
        plan,
        sourceTokens: [makeToken(DAI_ADDRESS, 1000n, 1)],
        destinationToken: makeToken(USDC_ETHEREUM, 0n, 1),
        updatedAt: 1,
      }),
    }),
  );
const usedClient = () => mockExecute.mock.calls[0][1] as WalletClient;

beforeEach(async () => {
  mockPlan.mockReset().mockResolvedValue([transfer()]);
  mockExecute.mockReset().mockImplementation(async function* (state: ConsolidationState) {
    yield { ...state, status: "completed", updatedAt: Date.now() };
  });
  localStorage.clear();
  forgetUnsavedConsolidations();
  answer = async () => {};
  balances.read = async () => {};
  const base = mockConnector({ accounts: [WALLET, OTHER] });
  config = createConfig({
    chains: [mainnet, optimism],
    transports: { [mainnet.id]: http(), [optimism.id]: http() },
    connectors: [
      (parameters) => {
        const connector = base(parameters);
        const getChainId = connector.getChainId.bind(connector);
        connector.getChainId = async () => {
          await answer();
          return getChainId();
        };
        return connector;
      },
    ],
    storage: null,
  });
  await connect(config, { connector: config.connectors[0] });
});
afterEach(() => {
  cleanup();
  forgetTabRuns();
  vi.useRealTimers();
});

describe("the first click after a reload, before the wallet client is there", () => {
  test.each([0, 5, 30])("resume runs when the wallet answers after %i ms", async (ms) => {
    answer = after(ms);
    store(transfer({ status: "executing" }));
    await renderApp();
    await act(() => actions.resume("run-1"));
    expect(view).toMatchObject({ phase: "done", startError: null });
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(usedClient().account?.address.toLowerCase()).toBe(WALLET.toLowerCase());
  });

  test("retry", async () => {
    answer = after(5);
    store(transfer({ status: "failed", error }));
    await renderApp();
    await act(() => actions.retry("run-1"));
    expect(view).toMatchObject({ phase: "done", startError: null });
    expect(mockExecute.mock.calls[0][0].plan[0].status).toBe("pending");
  });

  test("skip", async () => {
    answer = after(5);
    store(transfer({ status: "failed", error }), transfer({ id: "step-2" }));
    await renderApp();
    await act(() => actions.skip("run-1"));
    expect(view).toMatchObject({ phase: "done", startError: null });
    expect(mockExecute.mock.calls[0][0].plan[0].status).toBe("skipped");
  });

  test("start, when the plan is there before the wallet client", async () => {
    answer = after(100);
    await renderApp();
    const sourceTokens = [makeToken(DAI_ADDRESS, 1000n, 1)];
    const destinationToken = makeToken(USDC_ETHEREUM, 0n, 1);
    act(() =>
      actions.openDraft({
        id: "run-1",
        kind: "consolidation",
        scope: { kind: "accounts" },
        sourceTokens,
        destinationToken,
      }),
    );
    await waitFor(() => expect(view.phase).toBe("review"));
    await act(() => actions.start());
    expect(view).toMatchObject({ phase: "done", startError: null });
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });

  test("while wagmi is still reconnecting", async () => {
    const { connections, current } = config.state;
    const connection = connections.get(current as string);
    if (!connection) throw new Error("not connected");
    // What wagmi restores from storage: the connector has a name, but can't do anything yet.
    const { id, name, type, uid } = connection.connector;
    const stub = { ...connection, connector: { id, name, type, uid } as typeof connection.connector };
    config.setState((state) => ({ ...state, status: "reconnecting", connections: new Map([[uid, stub]]) }));
    store(transfer({ status: "executing" }));
    await renderApp();
    let resumed = Promise.resolve();
    await act(async () => {
      resumed = actions.resume("run-1");
      await after(20)();
    });
    expect(view).toMatchObject({ phase: "paused", isStarting: true, startError: null });
    act(() => config.setState((state) => ({ ...state, status: "connected", connections })));
    await act(() => resumed);
    expect(view.phase).toBe("done");
  });
});

/** Mounts what runs things, by resuming a run that isn't there. */
const warmUp = async () => {
  await act(() => actions.resume("nothing"));
  await act(() => after(20)());
};

test("a click right after a chain switch uses the client for the new chain", async () => {
  store(transfer({ status: "executing" }));
  await renderApp();
  await warmUp();
  await act(async () => {
    await switchChain(config, { chainId: optimism.id });
    answer = after(20);
  });
  await act(() => actions.resume("run-1"));
  expect(view).toMatchObject({ phase: "done", startError: null });
  expect(usedClient().chain?.id).toBe(optimism.id);
});

test("a chain switch while start reads the balances doesn't stop it", async () => {
  await renderApp();
  const sourceTokens = [makeToken(DAI_ADDRESS, 1000n, 1)];
  const destinationToken = makeToken(USDC_ETHEREUM, 0n, 1);
  act(() =>
    actions.openDraft({
      id: "run-1",
      kind: "consolidation",
      scope: { kind: "accounts" },
      sourceTokens,
      destinationToken,
    }),
  );
  await waitFor(() => expect(view.phase).toBe("review"));
  balances.read = async () => {
    await switchChain(config, { chainId: optimism.id });
    answer = after(20);
    await after(5)();
  };
  await act(() => actions.start());
  expect(view).toMatchObject({ phase: "done", startError: null });
  expect(usedClient().chain?.id).toBe(optimism.id);
});

test("a click right after an account switch doesn't use the client of the old account", async () => {
  store(transfer({ status: "executing" }));
  await renderApp();
  await warmUp();
  answer = after(20);
  const { connector } = getConnection(config);
  if (!connector) throw new Error("not connected");
  connector.getAccounts = async () => [OTHER, WALLET];
  act(() => connector.onAccountsChanged([OTHER, WALLET]));
  await act(() => actions.resume("run-1"));
  expect(view.phase).toBe("done");
  expect(usedClient().account?.address.toLowerCase()).toBe(OTHER.toLowerCase());
});

describe("a connected wallet that doesn't answer", () => {
  test("is named as such after a while, and the message goes once it answers", async () => {
    vi.useFakeTimers();
    let wakeUp: () => void = () => {};
    answer = () => new Promise((resolve) => (wakeUp = resolve));
    store(transfer({ status: "executing" }));
    await renderApp();
    await act(async () => void actions.resume("run-1"));
    expect(view).toMatchObject({ isStarting: true, startError: null });
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(view).toMatchObject({ phase: "paused", isStarting: false, startError: UNREACHABLE });
    expect(mockExecute).not.toHaveBeenCalled();

    answer = async () => {};
    wakeUp();
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(view.startError).toBeNull();
    expect(mockExecute).not.toHaveBeenCalled(); // nobody clicked again
  });

  test("the next click asks it again after an error", async () => {
    vi.useFakeTimers();
    answer = () => Promise.reject(new Error("locked"));
    store(transfer({ status: "executing" }));
    await renderApp();
    await act(async () => void actions.resume("run-1"));
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(view.startError).toBe(UNREACHABLE);

    answer = async () => {};
    await act(async () => void actions.resume("run-1"));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(view).toMatchObject({ phase: "done", startError: null });
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });

  test("disconnecting ends the wait", async () => {
    vi.useFakeTimers();
    answer = () => new Promise(() => {});
    store(transfer({ status: "executing" }));
    await renderApp();
    await act(async () => void actions.resume("run-1"));
    await act(async () => void (await disconnect(config)));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(view).toMatchObject({ phase: "paused", isStarting: false, startError: null, missingSigners: [WALLET] });
  });
});
