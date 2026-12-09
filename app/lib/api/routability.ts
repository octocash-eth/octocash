import { isAddressEqual, parseUnits, zeroAddress } from "viem";
import { USDC } from "~/data/token-contracts";
import { getOwnQuote } from "~/lib/routing";
import { checkDeloraRoutableToUsdc, type RoutabilityProbe } from "./delora";

/**
 * Own-router probe: true when Octocash can build a Settler route for a
 * ~$1-equivalent amount of `probe.token` into the chain's USDC. Gas is ignored
 * (`maxFeePerGas: 0n`) so routability does not flip with gas prices. Any error
 * counts as "not routable by own router" so the Delora probe still runs.
 */
async function checkOwnRoutableToUsdc(probe: RoutabilityProbe): Promise<boolean> {
  const usdc = USDC[probe.chainId];
  if (usdc === undefined || isAddressEqual(probe.token, usdc)) return false;
  if (!Number.isFinite(probe.unitaryPrice) || probe.unitaryPrice <= 0) return false;
  try {
    let amount = parseUnits((1 / probe.unitaryPrice).toFixed(probe.decimals), probe.decimals);
    if (amount === 0n) amount = 1n;
    const quote = await getOwnQuote(
      {
        token: probe.token,
        amount,
        chainId: probe.chainId,
        walletAddress: zeroAddress,
        symbol: "",
        decimals: probe.decimals,
      },
      { token: usdc, chainId: probe.chainId, walletAddress: zeroAddress, symbol: "USDC", decimals: 6 },
      { maxFeePerGas: 0n },
    );
    return quote !== null;
  } catch {
    return false;
  }
}

/** Routable to USDC when Octocash's own router finds a route or Delora can quote one. */
export async function checkRoutableToUsdc(probe: RoutabilityProbe, signal?: AbortSignal): Promise<boolean> {
  // The own probe is a full route search: skip it once the caller has moved on.
  if (signal?.aborted) return false;
  if (await checkOwnRoutableToUsdc(probe)) return true;
  if (signal?.aborted) return false;
  return checkDeloraRoutableToUsdc(probe, signal);
}
