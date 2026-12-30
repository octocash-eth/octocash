import { type Address, zeroAddress } from "viem";
import { SWAP_VENUES } from "~/data/swap-venues";
import { USDC } from "~/data/token-contracts";
import { type Leg, quoteLegs } from "./quote-legs";
import { afterFee, netRouteOutput } from "./route-fee";
import type { QuotedHop, Route } from "./types";

/** Settler's own gas on top of the hops: median of gasUsed - sum(hop gasUnits) over the Task 6 fork tests (75,480), rounded up to 5k. */
export const SETTLER_OVERHEAD_GAS = 80_000n;
/**
 * Settler's own gas on top of the hops when the route ends in a CCTP burn instead of a payout: the
 * Task 6 fork tests measured 165-175k (Base WETH -> USDC + fee + burn: 175,149), so the upper end.
 */
export const SETTLER_BURN_OVERHEAD_GAS = 175_000n;
export const MAX_HOPS = 3;

const PROBE_WEI = 10n ** 16n;
const PROBE_MAX_HOPS = 2;
const PROBE_BLOCKS_KEPT = 3;

export interface RouteRequest {
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
}

export interface RouteContext {
  feeExempt?: true;
  legacySwapFee?: true;
  maxFeePerGas: bigint;
  blockNumber: bigint;
}

const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();

function wrapped(chainId: number, token: Address): Address {
  return same(token, zeroAddress) ? SWAP_VENUES[chainId].wrappedNative : token;
}

export function isStableOrMajor(chainId: number, token: Address): boolean {
  const t = wrapped(chainId, token);
  return SWAP_VENUES[chainId].baseTokens.some((b) => same(b, t));
}

// Price probes: `chainId:block:tokenOut` -> output for PROBE_WEI of wrapped native.
// Only the latest PROBE_BLOCKS_KEPT blocks per chain are retained.
const probeCache = new Map<string, Promise<bigint | null>>();
const probeBlocks = new Map<number, bigint[]>();

export function __resetPriceProbeCache(): void {
  probeCache.clear();
  probeBlocks.clear();
}

function rememberProbeBlock(chainId: number, blockNumber: bigint): void {
  const known = probeBlocks.get(chainId) ?? [];
  if (known.includes(blockNumber)) return;
  const blocks = [...known, blockNumber].sort((x, y) => (x < y ? 1 : x > y ? -1 : 0));
  for (const old of blocks.splice(PROBE_BLOCKS_KEPT)) {
    for (const k of [...probeCache.keys()]) if (k.startsWith(`${chainId}:${old}:`)) probeCache.delete(k);
  }
  probeBlocks.set(chainId, blocks);
}

interface PathState {
  tokens: Address[];
  hops: QuotedHop[];
  amount: bigint;
  alive: boolean;
}

const legKey = (l: Leg) => `${l.tokenIn.toLowerCase()}:${l.tokenOut.toLowerCase()}:${l.amountIn}`;

/** Every completed route (no gas ranking) for the pair, one `quoteLegs` round per depth. */
async function findCandidates(
  req: RouteRequest,
  blockNumber: bigint,
  maxHops: number,
  chargeFee: boolean,
): Promise<QuotedHop[][]> {
  const { chainId, amountIn } = req;
  const tokenIn = wrapped(chainId, req.tokenIn);
  const tokenOut = wrapped(chainId, req.tokenOut);
  if (same(tokenIn, tokenOut)) return [];

  const bases = SWAP_VENUES[chainId].baseTokens.filter((b) => !same(b, tokenIn) && !same(b, tokenOut));
  const exotic = !isStableOrMajor(chainId, tokenIn) || !isStableOrMajor(chainId, tokenOut);

  const lists: Address[][] = [[tokenIn, tokenOut]];
  if (maxHops >= 2) for (const b of bases) lists.push([tokenIn, b, tokenOut]);
  if (maxHops >= 3 && exotic) {
    for (const b1 of bases) for (const b2 of bases) if (!same(b1, b2)) lists.push([tokenIn, b1, b2, tokenOut]);
  }
  const paths: PathState[] = lists.map((tokens) => ({ tokens, hops: [], amount: amountIn, alive: true }));
  const done: QuotedHop[][] = [];

  for (let depth = 1; depth <= maxHops; depth++) {
    // 3-hop paths only matter while no 1-2 hop route has completed.
    if (done.length > 0) for (const p of paths) if (p.tokens.length === 4) p.alive = false;
    const live = paths.filter((p) => p.alive && p.hops.length === depth - 1 && p.tokens.length - 1 >= depth);
    if (live.length === 0) break;

    // Paths never revisit a token. If they sell USDC, quote that hop with the
    // spendable remainder. A USDC payout instead pays at the end as usual.
    const chargeHere = (p: PathState) => chargeFee && same(p.tokens[depth - 1], USDC[chainId]);
    const legs = new Map<string, Leg>();
    for (const p of live) {
      if (chargeHere(p)) p.amount = afterFee(p.amount);
      const leg = { tokenIn: p.tokens[depth - 1], tokenOut: p.tokens[depth], amountIn: p.amount };
      legs.set(legKey(leg), leg);
    }
    const legList = [...legs.values()];
    const quoted = await quoteLegs(chainId, legList, blockNumber);
    const byKey = new Map(legList.map((l, i) => [legKey(l), quoted[i]]));

    for (const p of live) {
      const hop = byKey.get(legKey({ tokenIn: p.tokens[depth - 1], tokenOut: p.tokens[depth], amountIn: p.amount }));
      if (!hop) {
        p.alive = false;
        continue;
      }
      p.hops.push(chargeHere(p) ? { ...hop, feeBeforeSwap: true } : hop);
      p.amount = hop.amountOut;
      if (p.tokens.length - 1 === depth) {
        p.alive = false;
        done.push(p.hops);
      }
    }
  }
  return done;
}

function bestByOutput(candidates: QuotedHop[][]): bigint | null {
  let best: bigint | null = null;
  for (const hops of candidates) {
    const out = hops[hops.length - 1].amountOut;
    if (best === null || out > best) best = out;
  }
  return best;
}

/** Output of `PROBE_WEI` wrapped native in `tokenOut`, or null when unroutable. */
function priceProbe(chainId: number, tokenOut: Address, blockNumber: bigint): Promise<bigint | null> {
  const native = SWAP_VENUES[chainId].wrappedNative;
  if (same(wrapped(chainId, tokenOut), native)) return Promise.resolve(PROBE_WEI);
  const key = `${chainId}:${blockNumber}:${tokenOut.toLowerCase()}`;
  const hit = probeCache.get(key);
  if (hit) return hit;
  rememberProbeBlock(chainId, blockNumber);
  const p = findCandidates(
    { chainId, tokenIn: native, tokenOut, amountIn: PROBE_WEI },
    blockNumber,
    PROBE_MAX_HOPS,
    false,
  )
    .then(bestByOutput)
    .catch(() => null);
  // A block that was evicted on arrival (older than the kept ones) is not cached.
  if (probeBlocks.get(chainId)?.includes(blockNumber)) probeCache.set(key, p);
  return p;
}

export async function findBestRoute(req: RouteRequest, ctx: RouteContext): Promise<Route | null> {
  const { chainId, tokenIn, tokenOut, amountIn } = req;
  const candidates = await findCandidates(req, ctx.blockNumber, MAX_HOPS, !ctx.feeExempt && !ctx.legacySwapFee);
  if (candidates.length === 0) return null;

  const gasOf = (hops: QuotedHop[]) => hops.reduce((s, h) => s + h.gasUnits, 0n) + SETTLER_OVERHEAD_GAS;
  let best = candidates[0];
  if (candidates.length > 1) {
    const probe = ctx.maxFeePerGas > 0n ? await priceProbe(chainId, tokenOut, ctx.blockNumber) : null;
    const net = (hops: QuotedHop[]) => {
      const out = netRouteOutput(
        { hops, feeExempt: ctx.feeExempt, amountOut: hops[hops.length - 1].amountOut },
        ctx.legacySwapFee,
      );
      return probe === null ? out : out - (gasOf(hops) * ctx.maxFeePerGas * probe) / PROBE_WEI;
    };
    for (const c of candidates.slice(1)) {
      const diff = net(c) - net(best);
      if (diff > 0n || (diff === 0n && c.length < best.length)) best = c;
    }
  }

  return {
    chainId,
    tokenIn,
    tokenOut,
    amountIn,
    ...(ctx.feeExempt && { feeExempt: true as const }),
    amountOut: best[best.length - 1].amountOut,
    hops: best,
    gasUnits: gasOf(best),
  };
}
