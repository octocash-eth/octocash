import { type Address, zeroAddress } from "viem";
import { fetchDeloraPrices } from "./api/delora";
import { fetchSwapQuote } from "./delora";
import type { GasRefuelQuote } from "./gas-refuel";

const MAX_QUOTES = 5;
const QUOTE_TIMEOUT_MS = 10_000;
/** Some of Delora's routes only hold for about a minute, and it doesn't say which. */
const VALID_MS = 60_000;

function fail(reason: string): never {
  throw new Error(`DeloraRefuelError: ${reason}`);
}

/** What `wei` of one native coin is worth in another, rounded up. All supported ones have 18 decimals. */
export function convertNative(wei: bigint, priceFrom: number, priceTo: number): bigint {
  const [from, to] = [priceFrom, priceTo].map((price) => BigInt(Math.round(price * 1e9)));
  if (from <= 0n || to <= 0n) fail("Missing price");
  return (wei * from + to - 1n) / to;
}

/**
 * A deposit through Delora, for when Gas.zip can't deliver (see gas-funding.ts). Its fees are mostly fixed, so sizing
 * the deposit by the rate of a first quote would move far too much. It starts at the bare value and adds only what a
 * quote falls short. The guaranteed output has to cover the target. It aims 2% higher, so that a small change of the
 * price after the approval doesn't stop the run.
 */
export async function getDeloraRefuelQuote(
  fromChainId: number,
  toChainId: number,
  targetWei: bigint,
  from: Address,
  to: Address,
  maxDepositWei: bigint,
): Promise<GasRefuelQuote> {
  if (targetWei <= 0n || maxDepositWei <= 0n) fail("Nothing to deposit");
  const native = (chainId: number) => ({ chainId, token: zeroAddress });
  const prices = await fetchDeloraPrices([native(fromChainId), native(toChainId)]);
  const priceOf = (chainId: number) => prices.get(`${chainId}:${zeroAddress}`) ?? 0;
  const toDeposit = (wei: bigint) => convertNative(wei, priceOf(toChainId), priceOf(fromChainId));
  const capped = (wei: bigint) => (wei > maxDepositWei ? maxDepositWei : wei);

  const aim = targetWei + targetWei / 50n;
  let deposit = capped(toDeposit(aim));
  let minimumApplied = false;
  for (let attempt = 0; attempt < MAX_QUOTES; attempt++) {
    const quote = await fetchSwapQuote(
      { token: zeroAddress, amount: deposit, chainId: fromChainId, walletAddress: from },
      native(toChainId),
      to,
      { withoutFee: true, signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS) },
    ).then(
      (r) => r.quote,
      (error: Error) => {
        // Too small for any of its routes, as far as we can tell.
        if (error.message.includes("NO_AVAILABLE_QUOTES")) return undefined;
        throw error;
      },
    );
    const delivered = BigInt(quote?.minOutputAmount ?? 0);
    if (quote && delivered >= targetWei) {
      const value = BigInt(quote.calldata.value ?? 0);
      if (value <= 0n || value > maxDepositWei) fail("Invalid deposit quote");
      return {
        provider: "delora",
        fromChainId,
        toChainId,
        depositWei: value,
        expectedWei: BigInt(quote.outputAmount),
        minDeliveredWei: targetWei,
        expiresAtMs: Date.now() + VALID_MS,
        minimumApplied,
        tx: { to: quote.calldata.to, data: quote.calldata.data, value },
      };
    }
    if (deposit === maxDepositWei) fail(quote ? "Insufficient output at deposit cap" : "Route unavailable");
    minimumApplied = !quote;
    deposit = capped(quote ? deposit + toDeposit(aim - delivered) : deposit * 2n);
  }
  return fail("Insufficient quoted output");
}
