import { type Address, formatUnits, zeroAddress } from "viem";
import { fetchSwapQuote } from "./delora";
import { min } from "./payment-picker";
import { getOwnQuote } from "./routing";
import { isUnroutableTokenError } from "./unroutable";

export interface SellRequest {
  chainId: number;
  token: Address;
  decimals: number;
  /** What it is sold for, on the same chain. */
  out: { token: Address; decimals: number };
  /** How much would be needed at the market price, with {@link SPARE} on top. */
  amount: bigint;
  /** The most that can be sold. */
  max: bigint;
  /** Market price of one whole token, in whole `out` tokens. */
  price: number;
}

/** What selling `amountIn` really gives. */
export interface SellQuote {
  amountIn: bigint;
  amountOut: bigint;
}

/** Above what is needed, for the usual fees of a swap: then one quote is enough. */
export const SPARE = 0.03;
/** An own route this close to the market price needs no second opinion. */
const GOOD = 0.99;
/** How often a larger amount is tried when the first gives too little. */
const TRIES = 3;

async function quote(req: SellRequest, amount: bigint): Promise<bigint | null> {
  // No wallet is named: this only asks for a price.
  const input = {
    token: req.token,
    chainId: req.chainId,
    walletAddress: zeroAddress,
    amount,
    symbol: "",
    decimals: req.decimals,
  };
  const out = { ...req.out, chainId: req.chainId, walletAddress: zeroAddress, symbol: "" };
  // Without an own route, Delora may still have one.
  const own = await getOwnQuote(input, out, { maxFeePerGas: 0n }).then(
    (found) => found?.output.amount ?? null,
    () => null,
  );
  if (own !== null && toNumber(own, req.out.decimals) >= toNumber(amount, req.decimals) * req.price * GOOD) return own;
  try {
    const { quote: delora } = await fetchSwapQuote(input, out, undefined, { cache: true });
    const amountOut = BigInt(delora.outputAmount);
    return own === null || own < amountOut ? amountOut : own;
  } catch (error) {
    if (own !== null) return own;
    if (isUnroutableTokenError(error)) return null;
    throw error;
  }
}

const toNumber = (raw: bigint, decimals: number) => Number(formatUnits(raw, decimals));

/**
 * What a token can really be sold for, at the size that is needed. When that gives too little, because there is not
 * enough to trade with, more of it is tried, up to `max`. Null when nobody buys it.
 */
export async function sellQuote(req: SellRequest): Promise<SellQuote | null> {
  const want = (toNumber(req.amount, req.decimals) * req.price) / (1 + SPARE);
  let amount = min(req.amount, req.max);
  let best: SellQuote | null = null;
  for (let i = 0; i < TRIES; i++) {
    const amountOut = await quote(req, amount);
    if (amountOut === null || amountOut <= 0n || (best && amountOut <= best.amountOut)) break;
    best = { amountIn: amount, amountOut };
    const got = toNumber(amountOut, req.out.decimals);
    if (got >= want || amount >= req.max) break;
    const more = (amount * BigInt(Math.ceil(Math.min(want / got, 1e6) * 1.05 * 1000))) / 1000n;
    amount = min(more, req.max);
  }
  return best;
}
