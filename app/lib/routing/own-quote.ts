import type { Address } from "viem";
import { SETTLER_ROUTE_CHAINS } from "~/data/settler";
import { eligible } from "../move-fees";
import { getPublicClient } from "../public-client";
import type { TokenAmount } from "../types";
import { netRouteOutput } from "./route-fee";
import { findBestRoute } from "./search";
import { getLiveSettler } from "./settler-guard";
import type { Route } from "./types";

export interface OwnQuote {
  route: Route;
  /** Route output net of the Octocash fee. */
  output: TokenAmount;
  gasUnits: bigint;
  settler: Address;
}

/**
 * The 0x registry no longer points at the pinned Settler (or can't be read): own routes are off on
 * this chain for now. Thrown rather than returned as null so callers can tell it from "no route".
 */
export class SettlerUnavailableError extends Error {
  override name = "SettlerUnavailableError" as const;
  constructor(chainId: number) {
    super(`The pinned 0x Settler on chain ${chainId} is not the registered one, or the registry can't be read`);
  }
}

/**
 * Best Octocash-built Settler route for `input` -> `target`, or null when the chain has no own
 * routes or no route is found. Throws {@link SettlerUnavailableError} when the Settler guard fails.
 */
export async function getOwnQuote(
  input: TokenAmount,
  target: Omit<TokenAmount, "amount">,
  ctx: { maxFeePerGas: bigint },
): Promise<OwnQuote | null> {
  const chainId = input.chainId;
  if (!SETTLER_ROUTE_CHAINS.includes(chainId)) return null;
  const settler = await getLiveSettler(chainId);
  if (!settler) throw new SettlerUnavailableError(chainId);

  const blockNumber = await getPublicClient(chainId).getBlockNumber();
  const route = await findBestRoute(
    { chainId, tokenIn: input.token, tokenOut: target.token, amountIn: input.amount },
    {
      maxFeePerGas: ctx.maxFeePerGas,
      blockNumber,
      ...(input.legacySwapFee ? { legacySwapFee: true } : eligible(input) === 0n && { feeExempt: true }),
    },
  );
  if (!route) return null;

  const net = netRouteOutput(route, input.legacySwapFee);
  return {
    route,
    output: { ...target, chainId, walletAddress: input.walletAddress, amount: net },
    gasUnits: route.gasUnits,
    settler,
  };
}
