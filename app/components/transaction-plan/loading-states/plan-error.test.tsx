import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { PlanError } from "./plan-error";

test("shows the message without the name of the error", () => {
  render(<PlanError error="PlanningError: Gas.zip can't deliver POL to Polygon right now." />);
  expect(screen.getByText("Gas.zip can't deliver POL to Polygon right now.")).toBeTruthy();
});
