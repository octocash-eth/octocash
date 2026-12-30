import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import type { TransactionStep } from "~/lib/types";
import { RunCost, SwapCostInfo } from "./run-cost";

vi.mock("~/context/currency-provider", () => ({
  useFormatFiat: () => (usd: number) => `${usd < 0 ? "-" : ""}$${Math.abs(usd).toFixed(2)}`,
}));

describe("RunCost", () => {
  test("only gas: the total is the gas, not nothing", async () => {
    render(<RunCost estimate={{ feesUsd: 0, gasUsd: 0.9 }} about="this step" />);
    await userEvent.click(screen.getByRole("button", { name: /^Cost: ?\$0\.90$/ }));
    const parts = screen.getByRole("dialog", { name: "About this step" });
    expect(parts).toHaveTextContent(/Fees and price changes\$0\.00.*Network fees ?\$0\.90/);
    expect(parts).not.toHaveTextContent("slippage");
  });

  test("possible slippage isn't in the total; less than a cent isn't free; a gain has a plus", () => {
    const { rerender } = render(<RunCost estimate={{ feesUsd: 1, gasUsd: 0.5, slippageUsd: 5 }} about="it" />);
    expect(screen.getByRole("button")).toHaveTextContent("Cost: $1.50");
    rerender(<RunCost estimate={{ feesUsd: 0.0003, gasUsd: 0 }} about="it" />);
    expect(screen.getByRole("button")).toHaveTextContent("Cost: <$0.01");
    rerender(<RunCost estimate={{ feesUsd: -2, gasUsd: 0.5 }} about="it" />);
    expect(screen.getByRole("button")).toHaveTextContent("Cost: +$1.50");
  });

  test("nothing for a step that only waits", () => {
    const { container } = render(<RunCost estimate={{ gasUsd: 0 }} about="it" />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("SwapCostInfo", () => {
  const gno = {
    type: "swap",
    chainId: 100,
    inputTokens: [{ symbol: "GNO" }],
  } as unknown as TransactionStep;

  test("a waived bridge leaves the fee for the swap, while a paid bridge exempts it", () => {
    const input = { ...gno.inputTokens[0], provenance: "claim", amount: 100_000_000n };
    const swap: TransactionStep = {
      ...gno,
      firstMoveFees: true,
      inputTokens: [{ ...input, feeEligible: input.amount }],
    };
    const { container, rerender } = render(<SwapCostInfo cost={{ step: swap, usd: 1, share: 0.01 }} />);
    expect(container).toHaveTextContent("Octocash fee 0.2%$0.20");
    rerender(
      <SwapCostInfo cost={{ step: { ...swap, inputTokens: [{ ...input, feeEligible: 0n }] }, usd: 1, share: 0.01 }} />,
    );
    expect(container).not.toHaveTextContent("Octocash fee");
    expect(container).toHaveTextContent("Delora fee");
  });

  test("a bad price: the fees, what is left, and a warning", () => {
    const { container } = render(<SwapCostInfo cost={{ step: gno, usd: 1.8, share: 0.018 }} />);
    expect(container).toHaveTextContent("Octocash fee 0.1%$0.10");
    expect(container).toHaveTextContent("Delora fee 0.15%$0.15");
    expect(container).toHaveTextContent("Exchanges and price 1.55%$1.55");
    expect(container).toHaveTextContent(/Low liquidity$/);
  });

  test("a normal price has no warning, and a better one has a plus", () => {
    const { container, rerender } = render(<SwapCostInfo cost={{ step: gno, usd: 4, share: 0.004 }} />);
    expect(container).not.toHaveTextContent("Low liquidity");
    rerender(<SwapCostInfo cost={{ step: gno, usd: 1, share: 0.001 }} />);
    expect(container).toHaveTextContent("Exchanges and price 0.15%+$1.50");
  });
});
