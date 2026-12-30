import { type Address, encodeFunctionData, erc20Abi } from "viem";
import { OCTOCASH_FEE_WALLET, OCTOCASH_ROUTE_FEE_PPM, PPM } from "~/data/settler";
import type { TokenAmount, TransactionStep } from "./types";

type Funds = Pick<TokenAmount, "amount" | "provenance" | "feeEligible">;

/** Source funds are new. A producer can pass on a balance that still owes its first fee. */
export function eligible(input: Funds): bigint {
  if (input.provenance === undefined) return input.amount;
  const amount = input.feeEligible ?? 0n;
  return amount > input.amount ? input.amount : amount;
}

export const totalOf = (inputs: readonly Funds[]) => inputs.reduce((sum, t) => sum + t.amount, 0n);
export const eligibleOf = (inputs: readonly Funds[]) => inputs.reduce((sum, t) => sum + eligible(t), 0n);
export const feeOf = (amount: bigint) => (amount * OCTOCASH_ROUTE_FEE_PPM) / PPM;

/** A waived bridge can carry both paid and unpaid funds. Allocate protocol costs pro rata. */
export function carried(inputs: readonly Funds[], delivered: bigint, collected = false): bigint {
  const total = totalOf(inputs);
  return collected || total === 0n ? 0n : (eligibleOf(inputs) * delivered) / total;
}

export function bridgeAmounts(inputs: readonly Funds[], mode?: TransactionStep["bridgeFeeMode"]) {
  const fee = mode ? feeOf(eligibleOf(inputs)) : 0n;
  return { fee, deposit: totalOf(inputs) - fee };
}

export function feeTransfer(token: Address, fee: bigint) {
  return {
    to: token,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [OCTOCASH_FEE_WALLET, fee] }),
  };
}

/** Split a mixed claim only when a swap needs a single fee rate. Both portions keep the claim dependency. */
export function swapInputs(input: TokenAmount): TokenAmount[] {
  const unpaid = eligible(input);
  if (unpaid === 0n || unpaid === input.amount) return [input];
  return [
    { ...input, amount: unpaid, feePart: "unpaid" },
    { ...input, amount: input.amount - unpaid, feeEligible: 0n, feePart: "paid" },
  ];
}

/** Refresh only this input's share when a claim delivers a different amount. */
export function fromProducer(input: TokenAmount, output: TokenAmount): TokenAmount {
  const unpaid = eligible(output);
  if (input.feePart === "unpaid") return { ...input, amount: unpaid, feeEligible: unpaid };
  if (input.feePart === "paid") return { ...input, amount: output.amount - unpaid, feeEligible: 0n };
  const updated = { ...input, amount: output.amount };
  if (output.feeEligible !== undefined || input.feeEligible !== undefined) updated.feeEligible = unpaid;
  return updated;
}
