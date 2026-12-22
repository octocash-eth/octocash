import { render, screen } from "@testing-library/react";
import { createRef } from "react";
import { consolidation, paidWithSkip, payment, WALLET_A } from "test/history-records";
import { describe, expect, test } from "vitest";
import { hasAllArrived } from "./run-result";
import { type OctoScene, RunTitle } from "./run-title";

const CARRYING: OctoScene = { state: "carrying", text: "Octo is carrying your tokens across." };

test("the heading keeps the focus when the banner comes and goes", () => {
  const ref = createRef<HTMLHeadingElement>();
  const { rerender } = render(<RunTitle ref={ref} title="Review consolidation" />);
  ref.current?.focus();

  rerender(<RunTitle ref={ref} title="Consolidating $10.00" scene={CARRYING} />);
  expect(screen.getByRole("heading", { level: 1, name: "Consolidating $10.00" })).toHaveFocus();
  expect(screen.getByText(CARRYING.text)).toBeInTheDocument();

  rerender(<RunTitle ref={ref} title="Consolidation paused" />);
  expect(screen.getByRole("heading", { level: 1, name: "Consolidation paused" })).toHaveFocus();
  expect(screen.queryByText(CARRYING.text)).not.toBeInTheDocument();
});

test("the coin only turns while something is going on", () => {
  const ref = createRef<HTMLHeadingElement>();
  const { container, rerender } = render(<RunTitle ref={ref} title="Run" scene={CARRYING} />);
  const file = () => container.querySelector("img")?.getAttribute("src");
  expect(file()).toBe("/decorations/octo-portal.svg#turning");
  for (const state of ["ready", "stopped", "arrived"] as const) {
    rerender(<RunTitle ref={ref} title="Run" scene={{ state, text: "" }} />);
    expect(file()).toBe("/decorations/octo-portal.svg");
  }
});

describe("all arrived, which Octo celebrates", () => {
  test("a consolidation of which nothing is left behind", () => {
    expect(hasAllArrived(consolidation())).toBe(true);
  });

  test("not one that stopped halfway", () => {
    expect(hasAllArrived(consolidation({ status: "partial" }))).toBe(false);
  });

  test("a payment that was made, also when a step before it was skipped", () => {
    expect(hasAllArrived(payment())).toBe(true);
    expect(hasAllArrived(paidWithSkip())).toBe(true);
  });

  test("not a payment that was added to one from before", () => {
    const paid = payment();
    if (!paid.payment) throw new Error("It is a payment");
    expect(
      hasAllArrived({
        ...paid,
        payment: {
          ...paid.payment,
          paidBefore: [{ id: "1", hash: "0x01", chainId: 8453, from: WALLET_A, isLanded: true }],
        },
      }),
    ).toBe(false);
  });
});
