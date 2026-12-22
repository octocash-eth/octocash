import { parseUnits } from "viem";
import { expect, test } from "vitest";
import { shortAmount } from "./short-amount";

test.each([
  ["0.049636521668314515", 18, "0.049", "0.05"],
  ["0.00000865169371293", 18, "0.0000086", "0.0000087"],
  ["2000", 6, "2,000", "2,000"],
  ["1240.509999", 6, "1,240.5", "1,240.51"],
  ["9.411523", 6, "9.4115", "9.4116"],
  ["0", 18, "0", "0"],
  ["5", 0, "5", "5"],
])("%s with %i decimals is %s of what there is, %s of what is needed", (amount, decimals, down, up) => {
  const raw = parseUnits(amount, decimals);
  expect(shortAmount(raw, decimals, "down")).toBe(down);
  expect(shortAmount(raw, decimals, "up")).toBe(up);
});
