// @vitest-environment node
import { decodeFunctionData, erc20Abi, getAddress, type Hex, pad, parseAbi, zeroAddress } from "viem";
import { expect, test } from "vitest";
import { chainIdToDomain, tokenAddresses, tokenMessenger } from "~/data/cctp-contracts";
import { ALLOWANCE_HOLDER, OCTOCASH_FEE_WALLET, PINNED_SETTLER } from "~/data/settler";
import { getDestinationCaller, settlerBurnCall } from "./cctp";
import { bridgeAmounts, carried, eligibleOf, fromProducer, swapInputs, totalOf } from "./move-fees";
import type { TokenAmount } from "./types";

const fresh: TokenAmount = {
  token: tokenAddresses[8453],
  symbol: "USDC",
  decimals: 6,
  chainId: 8453,
  walletAddress: "0x1111111111111111111111111111111111111111",
  amount: 10_000_000n,
};
const paid = { ...fresh, provenance: "swap", amount: 90_000_000n };
const mixed = [fresh, paid];

test("a waiver preserves the unpaid share through subsequent bridges until one collects", () => {
  expect(bridgeAmounts(mixed)).toEqual({ fee: 0n, deposit: 100_000_000n });
  const claim = { ...fresh, provenance: "claim", amount: 99_000_000n, feeEligible: carried(mixed, 99_000_000n) };
  expect(claim.feeEligible).toBe(9_900_000n);
  const next = bridgeAmounts([claim], "batch");
  expect(next).toEqual({ fee: 19_800n, deposit: 98_980_200n });
  const delivered = { ...claim, amount: next.deposit, feeEligible: carried([claim], next.deposit, next.fee > 0n) };
  expect(bridgeAmounts([delivered], "settler").fee).toBe(0n);
});

test("split swaps consume the actual delivery once, including a skipped part", () => {
  const claim = { ...fresh, provenance: "claim", amount: 100_000_000n, feeEligible: 10_000_000n };
  const parts = swapInputs(claim);
  for (const unpaid of [0n, 9_999_998n, 99_999_998n]) {
    const actual = { ...claim, amount: 99_999_998n, feeEligible: unpaid };
    const updated = parts.map((t) => fromProducer(t, actual));
    expect(totalOf(updated)).toBe(actual.amount);
    expect(eligibleOf(updated)).toBe(unpaid);
    expect(updated.map((t) => t.amount)).toEqual([unpaid, actual.amount - unpaid]);
  }
});

test("a direct CCTP burn pulls the total once, transfers the exact fee and burns only the rest", () => {
  const output = { ...fresh, chainId: 42161, token: tokenAddresses[42161] };
  const { fee, deposit } = bridgeAmounts(mixed, "settler");
  const call = settlerBurnCall({ ...fresh, amount: totalOf(mixed) }, output, fee, 123n);
  expect(call.to).toBe(ALLOWANCE_HOLDER);
  const { args } = decodeFunctionData({
    abi: parseAbi([
      "function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)",
    ]),
    data: call.data as Hex,
  });
  const settler = PINNED_SETTLER[8453];
  expect(args.slice(0, 4)).toEqual([settler, getAddress(fresh.token), 100_000_000n, settler]);
  const {
    args: [, actions],
  } = decodeFunctionData({
    abi: parseAbi([
      "struct AllowedSlippage { address recipient; address buyToken; uint256 minAmountOut; }",
      "function execute(AllowedSlippage slippage, bytes[] actions, bytes32 zid) payable returns (bool)",
    ]),
    data: args[4],
  });
  expect(actions).toHaveLength(4);
  const fixed = (index: number, target: string) => {
    const { args } = decodeFunctionData({
      abi: parseAbi(["function BASIC(address sellToken, uint256 ppm, address pool, uint256 offset, bytes data)"]),
      data: actions[index],
    });
    expect(args.slice(0, 4)).toEqual([zeroAddress, 0n, getAddress(target), 0n]);
    return args[4];
  };
  expect(decodeFunctionData({ abi: erc20Abi, data: fixed(1, fresh.token) })).toMatchObject({
    functionName: "transfer",
    args: [getAddress(OCTOCASH_FEE_WALLET), 20_000n],
  });
  expect(decodeFunctionData({ abi: erc20Abi, data: fixed(2, fresh.token) })).toMatchObject({
    functionName: "approve",
    args: [getAddress(tokenMessenger[8453]), deposit],
  });
  const burn = decodeFunctionData({
    abi: parseAbi(["function depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)"]),
    data: fixed(3, tokenMessenger[8453]),
  });
  expect(burn.args).toEqual([
    99_980_000n,
    chainIdToDomain[42161],
    pad(output.walletAddress),
    getAddress(fresh.token),
    getDestinationCaller(42161).toLowerCase(),
    123n,
    1000,
  ]);
});
