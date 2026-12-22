// @vitest-environment node
import { expect, test } from "vitest";
import { tokenKind } from "./token-kind";

test.each([
  ["ETH", "eth"],
  ["WETH", "eth"],
  ["wstETH", "eth"],
  ["weETH", "eth"],
  ["aArbWETH", "eth"],
  ["WBTC", "btc"],
  ["cbBTC", "btc"],
  ["tBTC", "btc"],
  ["USDC", "usd"],
  ["USDC.e", "usd"],
  ["USD₮0", "usd"],
  ["USDT0", "usd"],
  ["USDT.e", "usd"],
  ["WXDAI", "usd"],
  ["xDAI", "usd"],
  ["sDAI", "usd"],
  ["aBasUSDC", "usd"],
  ["GHO", "usd"],
  ["GNO", "other"],
  ["POL", "other"],
  ["ETHFI", "other"],
  ["EURe", "other"],
])("%s is %s", (symbol, kind) => expect(tokenKind(symbol)).toBe(kind));
