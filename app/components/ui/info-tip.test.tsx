import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { InfoTip } from "./info-tip";

const shown = () => screen.queryByText("Why it is so") !== null;

test("explains on hover, on a tap and with the keyboard, and not before", async () => {
  render(<InfoTip about="fees">Why it is so</InfoTip>);
  const icon = screen.getByRole("button", { name: "About fees" });
  expect(shown()).toBe(false);

  fireEvent.pointerEnter(icon, { pointerType: "mouse" });
  expect(shown()).toBe(true);
  fireEvent.click(icon);
  expect(shown()).toBe(true);
  fireEvent.pointerLeave(icon, { pointerType: "mouse" });
  expect(shown()).toBe(false);

  fireEvent.pointerEnter(icon, { pointerType: "touch" });
  expect(shown()).toBe(false);
  fireEvent.click(icon);
  expect(shown()).toBe(true);
  await userEvent.keyboard("{Escape}");
  expect(shown()).toBe(false);

  icon.focus();
  await userEvent.keyboard("{Enter}");
  expect(shown()).toBe(true);
});
