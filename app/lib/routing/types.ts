import type { Abi, Address } from "viem";

export type Venue = "uniswap-v2" | "uniswap-v3" | "pancake-v3" | "uniswap-v4" | "curve";

export interface Hop {
  venue: Venue;
  tokenIn: Address;
  tokenOut: Address;
  fee: number;
  tickSpacing?: number;
  /** V2 pair or Curve pool. */
  pool?: Address;
  curve?: { i: number; j: number; indexType: "int128" | "uint256"; underlying?: boolean };
  forkId?: number;
  /**
   * Uniswap V4 only: which side of the hop is the pool's native-ETH currency (`address(0)`). That
   * side's `tokenIn`/`tokenOut` still names the wrapped token, which is how routes hold native
   * value; the encoder converts between the two around the hop.
   */
  native?: "in" | "out";
}

export interface QuotedHop extends Hop {
  /** Take the Octocash fee in USDC before this hop. amountIn is the remainder to swap. */
  feeBeforeSwap?: true;
  amountIn: bigint;
  amountOut: bigint;
  gasUnits: bigint;
}

export interface Route {
  /** This value already paid Octocash's fee in the run. */
  feeExempt?: true;
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  /** Full amount to pull, including any input fee. */
  amountIn: bigint;
  /** Last hop output, before any fee still due on output. */
  amountOut: bigint;
  hops: QuotedHop[];
  gasUnits: bigint;
}

export interface QuoteCall {
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
  /**
   * A tick-walking quoter call (V3/PancakeSwap QuoterV2, V4Quoter). A thin pool can burn tens of
   * millions of gas, so these run in their own smaller chunks that are split when they starve.
   */
  heavy?: true;
}
