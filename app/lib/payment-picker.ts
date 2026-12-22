import type { Address } from "viem";
import { formatUnits, isAddressEqual, zeroAddress } from "viem";
import { gnosis, mainnet } from "viem/chains";
import { USDC } from "~/data/token-contracts";
import { estimateChainGasCosts, fetchFastFees, type OperationType } from "./gas-estimation";
import { tokenKind } from "./token-kind";
import type { TokenAmount } from "./types";

/** How many tokens the automatic pick may combine. */
export const MAX_AUTO_PICKS = 5;

export interface PickerToken {
  id: string;
  raw: bigint;
  /** What the automatic pick may use: `raw` minus the fee reserve for native coins. */
  spendable: bigint;
  decimals: number;
  price: number;
  usd: number;
  /** 0 same token and chain, 0.5 same chain when others sign for it, 1 USDC elsewhere, 2 other USD-like, 3 other, 4 native, 5 Ethereum, 6 Gnosis. */
  rank: number;
}

export interface PickerTarget {
  raw: bigint;
  decimals: number;
  price: number;
}

/** `missing` is in target units. */
export interface Pick {
  amounts: Map<string, bigint>;
  missing: bigint;
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);

const tokenId = (t: TokenAmount) => `${t.chainId}:${t.walletAddress.toLowerCase()}:${t.token.toLowerCase()}`;

interface Target {
  token: Address;
  chainId: number;
  /**
   * More than one owner has to sign. A swap on the payment's own network is signed together with it, while money from
   * another network takes one more round of signatures.
   */
  hasCosigners?: boolean;
}

function rankOf(t: TokenAmount, target: Target): number {
  const sameToken = t.chainId === target.chainId && isAddressEqual(t.token, target.token);
  if (sameToken) return 0;
  if (target.hasCosigners && t.chainId === target.chainId) return 0.5;
  if (t.chainId === mainnet.id && target.chainId !== mainnet.id) return 5;
  if (t.chainId === gnosis.id && target.chainId !== gnosis.id) return 6;
  const usdc = USDC[t.chainId];
  if (usdc && isAddressEqual(t.token, usdc)) return 1;
  // Native first: xDAI is a USD-like symbol, but on Gnosis it is the coin that pays fees.
  if (isAddressEqual(t.token, zeroAddress)) return 4;
  if (tokenKind(t.symbol) === "usd") return 2;
  return 3;
}

export function toPickerTokens(
  tokens: TokenAmount[],
  target: Target,
  usdOf: (t: TokenAmount) => number | undefined,
  reserveOf: (chainId: number) => bigint | undefined,
): PickerToken[] {
  const out: PickerToken[] = [];
  for (const t of tokens) {
    const usd = usdOf(t);
    if (usd === undefined || !(usd > 0) || t.amount <= 0n) continue;
    const price = usd / Number(formatUnits(t.amount, t.decimals));
    if (!Number.isFinite(price) || !(price > 0)) continue;
    let spendable = t.amount;
    if (isAddressEqual(t.token, zeroAddress)) {
      const reserve = reserveOf(t.chainId);
      spendable = reserve === undefined ? 0n : t.amount > reserve ? t.amount - reserve : 0n;
    }
    out.push({
      id: tokenId(t),
      raw: t.amount,
      spendable,
      decimals: t.decimals,
      price,
      usd,
      rank: rankOf(t, target),
    });
  }
  return out;
}

/** Native wei to keep back on a chain, from live fees (the gas estimator adds its own safety margin). */
export async function feeReserve(chainId: number): Promise<bigint> {
  const bridge: OperationType[] = chainId === gnosis.id ? ["omnibridge-relay"] : ["cctp-approval", "cctp-burn"];
  const operations: OperationType[] = ["erc20-approval", "swap", ...bridge, "transfer-erc20"];
  const { maxFeePerGas } = await fetchFastFees(chainId);
  return (await estimateChainGasCosts(chainId, operations, maxFeePerGas)).totalGasCost;
}

/** Native wei that sending a native payment costs on a chain, from live fees (as planning measures it). */
export async function paymentFee(chainId: number): Promise<bigint> {
  const { maxFeePerGas } = await fetchFastFees(chainId);
  return (await estimateChainGasCosts(chainId, ["transfer-native"], maxFeePerGas)).totalGasCost;
}

const SCALE = 10n ** 12n;
/** Below this rate (one part in a million) the price ratio is too coarse to trust: the token counts as unpriced. */
const MIN_RATE = 1_000_000n;
/** Rounded down, so a token is never worth more than its price says. */
const rateOf = (t: PickerToken, d: PickerTarget) => {
  const rate = BigInt(Math.floor((t.price / d.price) * 1e12));
  return rate < MIN_RATE ? 0n : rate;
};

/** Target units that `raw` of a token pays; other tokens count 1% short to absorb price moves. */
export function covers(t: PickerToken, raw: bigint, d: PickerTarget): bigint {
  if (t.rank === 0) return raw;
  return (raw * rateOf(t, d) * 10n ** BigInt(d.decimals) * 100n) / (10n ** BigInt(t.decimals) * SCALE * 101n);
}

/** The least token amount whose `covers` reaches `want` (target units). */
export function needs(t: PickerToken, want: bigint, d: PickerTarget): bigint {
  if (want <= 0n) return 0n;
  if (t.rank === 0) return want;
  const den = rateOf(t, d) * 10n ** BigInt(d.decimals) * 100n;
  if (den === 0n) return t.raw + 1n;
  return (want * 10n ** BigInt(t.decimals) * SCALE * 101n + den - 1n) / den;
}

function fill(order: PickerToken[], d: PickerTarget, locks: ReadonlyMap<string, bigint>, cap: number): Pick {
  const amounts = new Map<string, bigint>();
  let missing = d.raw;
  for (const t of order) {
    // locked amounts count first
    const lock = locks.get(t.id);
    if (lock === undefined) continue;
    const value = lock > 0n ? min(lock, t.raw) : 0n;
    if (value > 0n) amounts.set(t.id, value);
    missing -= covers(t, value, d);
  }
  let added = 0;
  for (const t of order) {
    if (missing <= 0n || added >= cap) break;
    if (locks.has(t.id) || t.spendable <= 0n) continue;
    const value = min(t.spendable, needs(t, missing, d));
    if (covers(t, value, d) <= 0n) continue;
    amounts.set(t.id, value);
    missing -= covers(t, value, d);
    added++;
  }
  return { amounts, missing: missing > 0n ? missing : 0n };
}

export function pickTokens(
  tokens: PickerToken[],
  target: PickerTarget,
  locks: ReadonlyMap<string, bigint> = new Map(),
  cap: number = MAX_AUTO_PICKS,
): Pick {
  const byRank = [...tokens].sort((a, b) => a.rank - b.rank || b.usd - a.usd);
  const first = fill(byRank, target, locks, cap);
  if (first.missing === 0n) return first;
  const byUsd = [...tokens].sort((a, b) => b.usd - a.usd);
  const second = fill(byUsd, target, locks, cap);
  return second.missing < first.missing ? second : first;
}

/** Where a token's slider stops: the most it can pay before the other locks plus it cover the target. */
export function room(
  token: PickerToken,
  tokens: PickerToken[],
  target: PickerTarget,
  locks: ReadonlyMap<string, bigint>,
): bigint {
  let remaining = target.raw;
  for (const t of tokens) {
    if (t.id === token.id) continue;
    const lock = locks.get(t.id);
    if (lock !== undefined && lock > 0n) remaining -= covers(t, min(lock, t.raw), target);
  }
  if (token.rank !== 0 && rateOf(token, target) === 0n) return 0n;
  return min(needs(token, remaining, target), token.raw);
}

/** The most that can be paid in target units: everything spendable, counted as `pickTokens` counts it. */
export function maxPayment(tokens: PickerToken[], target: PickerTarget): bigint {
  return tokens.reduce((sum, t) => sum + covers(t, t.spendable, target), 0n);
}
