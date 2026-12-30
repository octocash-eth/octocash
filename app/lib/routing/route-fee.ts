import { LEGACY_SWAP_FEE_PPM, OCTOCASH_ROUTE_FEE_PPM, PPM } from "~/data/settler";
import type { QuotedHop, Route } from "./types";

export const afterFee = (amount: bigint, legacy = false) =>
  amount - (amount * (legacy ? LEGACY_SWAP_FEE_PPM : OCTOCASH_ROUTE_FEE_PPM)) / PPM;

/** A USDC sell can pay the fee before its hop instead of at payout. */
export function paysBeforeSwap(hops: readonly Pick<QuotedHop, "feeBeforeSwap">[]): boolean {
  return hops.some((hop) => hop.feeBeforeSwap);
}

export function netRouteOutput(
  { hops, amountOut, feeExempt }: Pick<Route, "hops" | "amountOut" | "feeExempt">,
  legacy = false,
): bigint {
  return feeExempt || paysBeforeSwap(hops) ? amountOut : afterFee(amountOut, legacy);
}
