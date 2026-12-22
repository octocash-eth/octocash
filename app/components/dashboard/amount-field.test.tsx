import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import type { Address } from "viem";
import { expect, test, vi } from "vitest";
import { checkAmount } from "~/hooks/use-consolidation-form";
import type { TokenAmount } from "~/lib/types";
import { AmountField } from "./amount-field";

const USDC: TokenAmount = {
  symbol: "USDC",
  name: "USD Coin",
  chainId: 8453,
  walletAddress: "0x1111111111111111111111111111111111111111" as Address,
  token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address,
  amount: 1_500_000n,
  decimals: 6,
};

test.each([
  ["1.5", false],
  ["1.500000", false],
  ["1.4999995", true], // too many decimals, not the balance
  ["1.2", true],
  ["", true],
])("%s: Max is there: %s", (value, hasMax) => {
  render(<AmountField token={USDC} value={value} error={null} onChange={() => {}} />);
  expect(screen.queryByRole("button", { name: /^Max/ }) !== null).toBe(hasMax);
});

test("Max puts in the exact balance of 18 decimals, not a rounded one", async () => {
  const onChange = vi.fn();
  const dai: TokenAmount = { ...USDC, symbol: "DAI", decimals: 18, amount: 974_325_570_775_807_518n };
  render(<AmountField token={dai} value="0.5" error={null} onChange={onChange} />);
  await userEvent.setup().click(screen.getByRole("button", { name: /^Max/ }));
  expect(onChange).toHaveBeenLastCalledWith("0.974325570775807518");
});

/** Keeps the value, as the form does. */
function Field({ token, start, onChange }: { token: TokenAmount; start: string; onChange: (value: string) => void }) {
  const [value, setValue] = React.useState(start);
  return (
    <AmountField
      token={token}
      value={value}
      error={checkAmount(value, token)}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
      usdPrice={3412}
    />
  );
}

const ETH: TokenAmount = { ...USDC, symbol: "ETH", decimals: 18, amount: 614_234_567_890_123_456n };

async function toUsd(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /^Amount in ETH/ }));
  await user.click(screen.getByRole("menuitemradio", { name: "USD" }));
}

test("switching to dollars shows what it is worth and doesn't change what is planned", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  render(<Field token={ETH} start="0.614234567890123456" onChange={onChange} />);
  await toUsd(user);
  expect(screen.getByRole("textbox", { name: /in USD$/ })).toHaveValue("2095.77");
  await user.click(screen.getByRole("button", { name: /^Amount in USD/ }));
  await user.click(screen.getByRole("menuitemradio", { name: "ETH" }));
  expect(screen.getByRole("textbox")).toHaveValue("0.614234567890123456");
  expect(onChange).not.toHaveBeenCalled();
});

test("dollars are planned in the token, and what is typed stays as it is while typing", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  render(<Field token={ETH} start="0.5" onChange={onChange} />);
  await toUsd(user);
  const input = screen.getByRole("textbox");
  await user.clear(input);
  expect(onChange).toHaveBeenLastCalledWith("");
  await user.type(input, "341.2");
  expect(input).toHaveValue("341.2");
  expect(onChange).toHaveBeenLastCalledWith("0.1");
  await user.tab();
  expect(input).toHaveValue("341.20");
});

test("in dollars, the balance of the error is in dollars too, and Max is still exact", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  render(<Field token={ETH} start="0.5" onChange={onChange} />);
  await toUsd(user);
  const input = screen.getByRole("textbox");
  await user.clear(input);
  await user.type(input, "5000");
  expect(screen.getByText("More than your balance of $2,095.77")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /^Max/ }));
  expect(onChange).toHaveBeenLastCalledWith("0.614234567890123456");
  expect(input).toHaveValue("2095.77");
});

test("without a price there is nothing to switch to", () => {
  render(<AmountField token={USDC} value="1" error={null} onChange={() => {}} />);
  expect(screen.queryByRole("button", { name: /^Amount in/ })).not.toBeInTheDocument();
});
