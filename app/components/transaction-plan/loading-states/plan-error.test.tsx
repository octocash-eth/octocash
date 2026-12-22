import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { PlanError } from "./plan-error";

test("what went wrong is the title, and what to do about it the text", () => {
  render(<PlanError error="PlanningError: Not enough gas on Polygon. Add about 0.0037 POL to 0xf632..05cF there." />);
  expect(screen.getByText("Not enough gas on Polygon")).toBeInTheDocument();
  expect(screen.getByText("Add about 0.0037 POL to 0xf632..05cF there.")).toBeInTheDocument();
});

test("our own message that names a network isn't a service that failed", () => {
  render(<PlanError error="PlanningError: You can't use this Safe there. Choose another network." />);
  expect(screen.getByText("You can't use this Safe there")).toBeInTheDocument();
});

test.each(["ExternalAPIError: HTTP 503 from Delora", "HTTP request timed out.\n\nURL: https://rpc.example"])(
  "%j is only a service that didn't answer",
  (error) => {
    render(<PlanError error={error} />);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "We couldn't make a planA service didn't answer. Try again in a moment.",
    );
  },
);

test("a long sentence isn't a title", () => {
  const long = `PlanningError: ${"word ".repeat(30)}end`;
  render(<PlanError error={long} />);
  expect(screen.getByText("We couldn't make a plan")).toBeInTheDocument();
  expect(screen.getByText(/word end$/)).toBeInTheDocument();
});
