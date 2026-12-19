import { render, screen } from "@testing-library/react";
import { zeroAddress } from "viem";
import { expect, test, vi } from "vitest";
import type { PaymentForm } from "~/hooks/use-payment-form";
import { PaymentBox } from "./payment-box";

vi.mock("~/components/token", () => ({ TokenIcon: () => null }));
vi.mock("~/components/chain/chain-icon", () => ({ ChainIcon: () => null }));

test('"Enough for" shows the exact amount: 0.0123456 ETH, not 0.02', () => {
  const coin = {
    symbol: "ETH",
    name: "Ether",
    chainId: 8453,
    walletAddress: zeroAddress,
    token: zeroAddress,
    decimals: 18,
  };
  const raw = 12_345_600_000_000_000n;
  const form = {
    fields: {
      recipient: "",
      amount: "0.0123456",
      chainId: 8453,
      token: { address: zeroAddress, decimals: 18, symbol: "ETH" },
    },
    amountRaw: raw,
    pick: { amounts: new Map([["eth", raw * 2n]]), missing: 0n },
    rows: [{ id: "eth", token: { ...coin, amount: raw * 3n }, amount: raw * 2n, share: 1 }],
    added: new Set(),
    locked: new Set(),
    isAdjusted: false,
    usdOf: () => undefined,
  } as unknown as PaymentForm;
  render(<PaymentBox form={form} isAdjusting={false} onAdjustingChange={() => {}} addToken={null} />);
  expect(screen.getByRole("img", { name: "Enough for 0.0123456 ETH" })).toBeInTheDocument();
  expect(screen.getByText("Enough for 0.0123456 ETH")).toBeInTheDocument();
});
