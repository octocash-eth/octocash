import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Address } from "viem";
import { expect, test } from "vitest";
import type { TokenAmount } from "~/lib/types";
import { SelectedTokens } from "./selected-tokens";

const token = (index: number, over: Partial<TokenAmount> = {}): TokenAmount => ({
  symbol: `T${index}`,
  name: `Token ${index}`,
  chainId: 8453,
  walletAddress: "0x1111111111111111111111111111111111111111" as Address,
  token: `0x${String(index).padStart(40, "0")}` as Address,
  amount: 1_500_000n,
  decimals: 6,
  ...over,
});
const usdOf = ({ amount }: TokenAmount) => Number(amount) / 1e6;
const rows = () => screen.getAllByRole("listitem").map((row) => row.textContent);

test("each token with its amount, network and value", () => {
  render(<SelectedTokens tokens={[token(1), token(2, { amount: 0n })]} usdOf={usdOf} />);
  expect(rows()).toEqual([expect.stringMatching(/1\.5 T1Base\$1\.50$/), expect.stringMatching(/0 T2Base\$0\.00$/)]);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

test("the same token in two wallets says which wallet", () => {
  const other = token(1, { walletAddress: "0x2222222222222222222222222222222222222222" });
  render(<SelectedTokens tokens={[token(1), other]} usdOf={() => undefined} />);
  expect(rows()[0]).toMatch(/0x1111.*No price$/);
  expect(rows()[1]).toMatch(/0x2222.*No price$/);
});

test("the first five, and the rest on request", async () => {
  render(<SelectedTokens tokens={[1, 2, 3, 4, 5, 6, 7, 8].map((index) => token(index))} usdOf={usdOf} />);
  expect(rows()).toHaveLength(5);
  await userEvent.setup().click(screen.getByRole("button", { name: "+3 more" }));
  expect(rows()).toHaveLength(8);
  await userEvent.setup().click(screen.getByRole("button", { name: "Show less" }));
  expect(rows()).toHaveLength(5);
});
