import type { Address } from "viem";
import { expect, test } from "vitest";
import { isOverBalance, toFiatText, toTokenText } from "./fiat-amount";
import type { TokenAmount } from "./types";

const eth: TokenAmount = {
  symbol: "ETH",
  name: "Ether",
  chainId: 1,
  walletAddress: "0x1111111111111111111111111111111111111111" as Address,
  token: "0x0000000000000000000000000000000000000000" as Address,
  amount: 614_234_567_890_123_456n,
  decimals: 18,
};
const rate = { perToken: 3412, decimals: 2 };

test.each([
  ["0.6142", "2095.65"],
  ["0", "0.00"],
  ["", ""],
  ["1,5", "1,5"],
])("%s ETH is worth %s", (value, fiat) => expect(toFiatText(value, rate)).toBe(fiat));

test.each([
  ["341.2", "0.1"],
  ["3412", "1"],
  ["100", "0.0293083235639"],
  ["0", "0"],
  ["", ""],
  ["1,5", "1,5"],
  [".", "."],
  ["1e3", "1e3"],
])("%s dollars are %s ETH", (fiat, value) => expect(toTokenText(fiat, eth, rate)).toBe(value));

test("what the whole balance shows is the exact balance, also when it was rounded up", () => {
  expect(toFiatText("0.614234567890123456", rate)).toBe("2095.77");
  expect(toTokenText("2095.77", eth, rate)).toBe("0.614234567890123456");
  expect(isOverBalance(toTokenText("2095.77", eth, rate), eth)).toBe(false);
  expect(isOverBalance(toTokenText("2095.78", eth, rate), eth)).toBe(true);
});

test("a token without decimals gets a whole number", () => {
  const points = { ...eth, decimals: 0, amount: 1000n };
  expect(toTokenText("100", points, { perToken: 1, decimals: 2 })).toBe("100");
});

test("never more decimals than the token has", () => {
  const usdc = { ...eth, decimals: 6, amount: 10_000_000n };
  expect(toTokenText("1", usdc, { perToken: 0.9997, decimals: 2 })).toBe("1.0003");
  expect(toTokenText("1", usdc, { perToken: 3, decimals: 2 })).toBe("0.333333");
});
