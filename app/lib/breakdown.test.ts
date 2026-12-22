// @vitest-environment node
import { expect, test } from "vitest";
import { buildBreakdown, formatShare } from "./breakdown";
import type { TokenAmount } from "./types";

const wallet = (n: number) => `0x${String(n).repeat(40)}` as TokenAmount["walletAddress"];
const tok = (o: Partial<TokenAmount> & { usd?: number }): TokenAmount & { usd: number } => ({
  token: "0x0000000000000000000000000000000000000001",
  amount: 1n,
  chainId: 1,
  walletAddress: wallet(1),
  symbol: "GNO",
  decimals: 18,
  usd: 10,
  ...o,
});
const usdOf = (t: TokenAmount) => (t as TokenAmount & { usd?: number }).usd;
const CHAIN_IDS = [1, 10, 42161, 8453, 137, 130, 59144];

test("sorts by value and shares add up to 1", () => {
  const slices = buildBreakdown(
    [tok({ chainId: 1, usd: 5 }), tok({ chainId: 10, usd: 50 }), tok({ chainId: 8453, usd: 20 })],
    usdOf,
    "chain",
  );
  expect(slices[0].usd).toBe(50);
  expect(slices.map((s) => s.usd)).toEqual([50, 20, 5]);
  expect(slices.reduce((a, s) => a + s.share, 0)).toBeCloseTo(1);
});

test("tokens of other types go last, whatever they are worth", () => {
  const slices = buildBreakdown(
    [tok({ symbol: "GNO", usd: 90 }), tok({ symbol: "USDC", usd: 5 }), tok({ symbol: "ETH", usd: 20 })],
    usdOf,
    "type",
  );
  expect(slices.map((s) => s.key)).toEqual(["ETH-like", "USD-like", "Other"]);
});

test("chain slices are keyed by chain id", () => {
  const slices = buildBreakdown([tok({ chainId: 10, usd: 5 }), tok({ chainId: 999999, usd: 1 })], usdOf, "chain");
  expect(slices.map((s) => s.key)).toEqual(["10", "999999"]);
});

test("seven chains become five plus '2 others'", () => {
  const tokens = CHAIN_IDS.map((chainId, i) => tok({ chainId, usd: 100 - i * 10 }));
  const slices = buildBreakdown(tokens, usdOf, "chain");
  expect(slices).toHaveLength(6);
  expect(slices[5]).toMatchObject({ key: "others", othersCount: 2, color: "#9c8ca6", usd: 90 });
});

test("six chains are all shown", () => {
  const slices = buildBreakdown(
    CHAIN_IDS.slice(0, 6).map((chainId) => tok({ chainId })),
    usdOf,
    "chain",
  );
  expect(slices).toHaveLength(6);
  expect(slices.some((s) => s.key === "others")).toBe(false);
});

test("type colors are fixed", () => {
  const usdFirst = buildBreakdown([tok({ symbol: "USDC", usd: 90 }), tok({ symbol: "WETH", usd: 10 })], usdOf, "type");
  const usdLast = buildBreakdown([tok({ symbol: "USDC", usd: 10 }), tok({ symbol: "WETH", usd: 90 })], usdOf, "type");
  expect(usdFirst.find((s) => s.key === "USD-like")?.color).toBe("#80d2f7");
  expect(usdLast.find((s) => s.key === "USD-like")?.color).toBe("#80d2f7");
  expect(usdLast.find((s) => s.key === "ETH-like")?.color).toBe("#b940b9");
});

test("a wallet keeps its color when values change", () => {
  const a = buildBreakdown(
    [tok({ walletAddress: wallet(1), usd: 90 }), tok({ walletAddress: wallet(2), usd: 10 })],
    usdOf,
    "wallet",
  );
  const b = buildBreakdown(
    [tok({ walletAddress: wallet(1), usd: 10 }), tok({ walletAddress: wallet(2), usd: 90 })],
    usdOf,
    "wallet",
  );
  const colors = (s: typeof a) => Object.fromEntries(s.map((x) => [x.key, x.color]));
  expect(colors(a)).toEqual(colors(b));
  expect(colors(a)[wallet(1)]).toBe("#ff70ac");
  expect(colors(a)[wallet(2)]).toBe("var(--slice-plum)");
});

test("a sixth wallet falls back to the other color", () => {
  const tokens = [1, 2, 3, 4, 5, 6].map((n) => tok({ walletAddress: wallet(n), usd: 10 }));
  const slices = buildBreakdown(tokens, usdOf, "wallet");
  expect(slices.find((s) => s.key === wallet(6))?.color).toBe("#9c8ca6");
});

test("tokens without a price are left out", () => {
  const slices = buildBreakdown([tok({ usd: 10 }), tok({ chainId: 10, usd: undefined })], usdOf, "chain");
  expect(slices).toHaveLength(1);
  expect(slices[0].share).toBe(1);
});

test("nothing priced gives no slices", () => expect(buildBreakdown([tok({})], () => undefined, "chain")).toEqual([]));

test("formatShare", () => {
  expect(formatShare(0.004)).toBe("<1%");
  expect(formatShare(0.426)).toBe("43%");
});
