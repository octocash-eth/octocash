import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, useEffect } from "react";
import type { Address } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { executeConsolidationPlan } from "~/lib/execution";
import { getTokenId } from "~/lib/tokens";
import type { ConsolidationState, TokenAmount } from "~/lib/types";
import { ConsolidateTokensModal } from "./consolidate-tokens-modal";
import type { SelectAmountStage } from "./consolidation-stages/select-amount-stage";
import type { DestinationSelection } from "./consolidation-stages/select-destination-stage";

// Planning, execution state, retry and skip are the real components and hooks. Only the plan's content, the chain work
// and the two form stages are replaced.
const WALLET = "0x1111111111111111111111111111111111111111" as Address;

vi.mock("~/hooks/use-connected-addresses", () => {
  const connected = ["0x1111111111111111111111111111111111111111"];
  return { useConnectedAddresses: () => connected };
});
vi.mock("~/context/token-price-provider", () => ({
  useRegisterPrices: () => {},
  usePriceMap: () => ({ priceFor: () => 1, isPending: () => false }),
}));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useWalletClient: () => ({ data: {} }),
}));
vi.mock("~/lib/planning", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/planning")>()),
  planConsolidation: vi.fn(async (inputTokens: TokenAmount[]) => [
    { id: "step-1", type: "swap", status: "pending", chainId: 1, inputTokens, outputToken: inputTokens[0] },
  ]),
}));
vi.mock("~/lib/execution", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/execution")>()),
  executeConsolidationPlan: vi.fn(),
}));
vi.mock("./transaction-plan/plan-list", () => ({
  PlanList: ({ state }: { state: ConsolidationState }) => <div data-testid="plan">{state.status}</div>,
}));
vi.mock("./consolidation-stages/completion-stage", () => ({
  CompletionStage: () => <div data-testid="completion-stage" />,
}));
vi.mock("./consolidation-stages/select-amount-stage", () => ({
  SelectAmountStage: ({ tokens, onAmountsChange }: ComponentProps<typeof SelectAmountStage>) => {
    // Like the real stage: every amount counts as entered as soon as the stage is shown.
    useEffect(() => {
      onAmountsChange(Object.fromEntries(tokens.map((t) => [getTokenId(t), t.amountToConsolidate])));
    }, []);
    return (
      <>
        <p data-testid="amounts">{tokens.map((t) => `${t.symbol} ${t.amount}`).join(", ")}</p>
        <p data-testid="entered">{tokens.map((t) => `${t.symbol} ${t.amountToConsolidate}`).join(", ")}</p>
      </>
    );
  },
}));
vi.mock("./consolidation-stages/select-destination-stage", () => ({
  SelectDestinationStage: ({ onChange }: { onChange: (next: DestinationSelection) => void }) => (
    <button
      type="button"
      onClick={() =>
        onChange({
          walletAddress: "0x1111111111111111111111111111111111111111",
          chainId: 1,
          tokenInfo: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, symbol: "USDC" },
        })
      }
    >
      Set destination
    </button>
  ),
}));

const token = (symbol: string, n: number, amount = 5_000_000n): TokenAmount => ({
  token: `0x${String(n).padStart(40, "a")}` as Address,
  chainId: 1,
  walletAddress: WALLET,
  amount,
  decimals: 6,
  symbol,
});
const DAI = token("DAI", 1);
const LINK = token("LINK", 2);

type Outcome = "paused" | "completed";
let finish: (outcome: Outcome) => Promise<void>;
let runs: ConsolidationState[] = [];

async function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onComplete = vi.fn();
  const ui = (tokens: TokenAmount[]) => (
    <QueryClientProvider client={client}>
      <ConsolidateTokensModal
        tokens={tokens}
        // Like the dashboard: a new object on every render, with only tokens that exist.
        rowSelection={Object.fromEntries(tokens.map((t) => [getTokenId(t), true]))}
        selectedRows={tokens.length}
        onComplete={onComplete}
      />
    </QueryClientProvider>
  );
  const view = render(ui([DAI, LINK]));
  return {
    user: userEvent.setup(),
    onComplete,
    setTokens: (t: TokenAmount[]) => act(async () => view.rerender(ui(t))),
  };
}

type User = ReturnType<typeof userEvent.setup>;
const button = (name: string | RegExp) => screen.getByRole("button", { name });

const tab = (name: string) => screen.getByRole("tab", { name: new RegExp(name) });

async function startRun(user: User) {
  await user.click(button("Consolidate tokens"));
  await user.click(button("Next"));
  await user.click(button("Set destination"));
  await user.click(button("Next"));
  await user.click(await screen.findByRole("button", { name: "Confirm & Execute" }));
  expect(screen.getByTestId("plan")).toHaveTextContent("executing");
}

describe("ConsolidateTokensModal during a run", () => {
  beforeEach(() => {
    localStorage.clear();
    runs = [];
    vi.mocked(executeConsolidationPlan).mockImplementation(async function* (state) {
      runs.push(state);
      const outcome = new Promise<Outcome>((resolve) => {
        finish = (result) => act(async () => resolve(result));
      });
      yield { ...state, status: "executing" };
      const status = await outcome;
      const failed = { ...state.plan[0], status: "failed" as const };
      const done = { ...state.plan[0], status: "success" as const };
      yield { ...state, status, plan: [status === "paused" ? failed : done] };
    });
  });

  test("the plan stays when every selected token disappears, and can still pause and retry", async () => {
    const { user, setTokens } = await setup();
    await startRun(user);

    await setTokens([]);
    expect(screen.getByTestId("plan")).toHaveTextContent("executing");
    expect(screen.getByText("$10.00")).toBeInTheDocument();

    await finish("paused");
    expect(button("Skip & Continue")).toBeEnabled();
    await user.click(button("Retry"));
    expect(runs).toHaveLength(2);
    expect(runs[1].sourceTokens.map((t) => t.symbol)).toEqual(["DAI", "LINK"]);
  });

  test("a paused run keeps Retry and Skip when every selected token disappears", async () => {
    const { user, setTokens } = await setup();
    await startRun(user);
    await finish("paused");

    await setTokens([]);
    expect(screen.getByTestId("plan")).toHaveTextContent("paused");
    expect(button("Retry")).toBeEnabled();
    await user.click(button("Skip & Continue"));
    expect(runs[1].plan[0].status).toBe("skipped");
  });

  test("closing a paused run and opening the modal again starts from live balances", async () => {
    const { user, setTokens } = await setup();
    await startRun(user);
    await finish("paused");
    await setTokens([]);
    await user.click(button("Close"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await setTokens([token("LINK", 2, 3_000_000n)]);
    await user.click(button("Consolidate tokens"));
    expect(screen.getByTestId("amounts")).toHaveTextContent(/^LINK 3000000$/);
  });

  test("a completed run whose tokens are gone reports completion once on close", async () => {
    const { user, setTokens, onComplete } = await setup();
    await startRun(user);
    await setTokens([]);
    await finish("completed");
    expect(screen.getByTestId("completion-stage")).toBeInTheDocument();
    expect(onComplete).not.toHaveBeenCalled();

    await user.click(button("Close"));
    expect(onComplete).toHaveBeenCalledTimes(1);
    await setTokens([LINK]);
    await user.click(button("Consolidate tokens"));
    expect(screen.getByTestId("amounts")).toHaveTextContent(/^LINK 5000000$/);
  });

  test("before a run the amounts are live", async () => {
    const { user, setTokens } = await setup();
    await user.click(button("Consolidate tokens"));
    await setTokens([LINK]);
    expect(screen.getByTestId("amounts")).toHaveTextContent(/^LINK 5000000$/);
  });

  test("leaving a paused run shows the live balances, and a new plan leaves out a token that is gone", async () => {
    const { user, setTokens } = await setup();
    await startRun(user);
    await finish("paused");
    await setTokens([LINK]);
    await user.click(tab("Select Amount"));
    expect(screen.getByTestId("amounts")).toHaveTextContent(/^LINK 5000000$/);
    expect(screen.getByText("Adjust amounts for 1 selected token.")).toBeInTheDocument();

    await user.click(button("Next"));
    await user.click(button("Next"));
    await user.click(await screen.findByRole("button", { name: "Confirm & Execute" }));
    expect(runs[1].id).not.toBe(runs[0].id);
    expect(runs[1].sourceTokens.map((t) => t.symbol)).toEqual(["LINK"]);

    // The new run keeps its own tokens.
    await setTokens([]);
    expect(screen.getByTestId("plan")).toHaveTextContent("executing");
    await finish("paused");
    expect(button("Retry")).toBeEnabled();
  });

  test("a new plan after a paused run never takes more than what is left of a token", async () => {
    const { user, setTokens } = await setup();
    await startRun(user);
    await finish("paused");
    await setTokens([DAI, token("LINK", 2, 3_000_001n)]);
    await user.click(tab("Select Destination"));
    await user.click(tab("Select Amount"));
    expect(screen.getByTestId("entered")).toHaveTextContent(/^DAI 5, LINK 3.000001$/);

    await user.click(button("Next"));
    await user.click(button("Next"));
    await user.click(await screen.findByRole("button", { name: "Confirm & Execute" }));
    expect(runs[1].sourceTokens.map((t) => t.amount)).toEqual([5_000_000n, 3_000_001n]);
  });

  test.each([{ stage: "Select Amount" }, { stage: "Select Destination" }])(
    "with every token spent, $stage can't go on but can be closed",
    async ({ stage }) => {
      const { user, setTokens } = await setup();
      await startRun(user);
      await finish("paused");
      await setTokens([]);
      await user.click(tab(stage));
      expect(button("Next")).toBeDisabled();
      await user.click(button("Close"));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    },
  );
});
