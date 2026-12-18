import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Address } from "viem";
import { expect, test, vi } from "vitest";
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
