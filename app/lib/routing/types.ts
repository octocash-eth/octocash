import type { Abi, Address, Hex } from "viem";

export type Venue = "uniswap-v2" | "uniswap-v3" | "pancake-v3" | "sushi-v3" | "uniswap-v4" | "curve" | "balancer-v2";

export interface Hop {
  venue: Venue;
  tokenIn: Address;
  tokenOut: Address;
  fee: number;
  tickSpacing?: number;
  /** V2 pair, Curve pool, or the Balancer V2 vault. */
  pool?: Address;
  curve?: { i: number; j: number; indexType: "int128" | "uint256"; underlying?: boolean };
  /** Balancer V2 only: the pool within the vault. */
  poolId?: Hex;
  forkId?: number;
  /**
   * Uniswap V4 only: which side of the hop is the pool's native-ETH currency (`address(0)`). That
   * side's `tokenIn`/`tokenOut` still names the wrapped token, which is how routes hold native
   * value; the encoder converts between the two around the hop.
   */
  native?: "in" | "out";
}

export interface QuotedHop extends Hop {
  amountIn: bigint;
  amountOut: bigint;
  gasUnits: bigint;
}

export interface Route {
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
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
