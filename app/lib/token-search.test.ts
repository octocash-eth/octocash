// @vitest-environment node
import { expect, test } from "vitest";
import { matchesTokenQuery } from "./token-search";
import type { TokenAmount } from "./types";

const WALLET = "0x1234567890abcdef1234567890abcdef12347890";
const token: TokenAmount = {
  token: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  amount: 1n,
  chainId: 42161,
  walletAddress: WALLET,
  symbol: "USDC",
  decimals: 6,
  name: "USD Coin",
};

test("every word must match, in any order", () => {
  expect(matchesTokenQuery(token, "arbitrum usdc")).toBe(true);
  expect(matchesTokenQuery(token, "usdc base")).toBe(false);
});
test("finds full and shortened wallet addresses and the token address", () => {
  expect(matchesTokenQuery(token, WALLET)).toBe(true);
  expect(matchesTokenQuery(token, "0x1234..7890")).toBe(true);
  expect(matchesTokenQuery(token, token.token.toUpperCase())).toBe(true);
});
test("blank matches everything", () => expect(matchesTokenQuery(token, "   ")).toBe(true));
