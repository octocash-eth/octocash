import { type Address, zeroAddress } from "viem";
import { SWAP_VENUES } from "~/data/swap-venues";
import { quoteMany } from "./multicall";
import { existingPools } from "./pools";
import type { Hop, QuoteCall, QuotedHop } from "./types";

export interface Leg {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
}

const V2_GAS_UNITS = 80_000n;
const CURVE_GAS_UNITS = 180_000n;
export const BALANCER_V2_GAS_UNITS = 150_000n;
const MIN_SQRT_RATIO = 4295128739n;
const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

const v2PairAbi = [
  {
    type: "function",
    name: "getReserves",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }],
  },
] as const;

const v3QuoterAbi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "fee", type: "uint24" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "sqrtPriceX96After", type: "uint160" },
      { name: "initializedTicksCrossed", type: "uint32" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const;

const v4QuoterAbi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        type: "tuple",
        components: [
          {
            name: "poolKey",
            type: "tuple",
            components: [
              { name: "currency0", type: "address" },
              { name: "currency1", type: "address" },
              { name: "fee", type: "uint24" },
              { name: "tickSpacing", type: "int24" },
              { name: "hooks", type: "address" },
            ],
          },
          { name: "zeroForOne", type: "bool" },
          { name: "exactAmount", type: "uint128" },
          { name: "hookData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const;

const balancerVaultAbi = [
  {
    type: "function",
    name: "queryBatchSwap",
    stateMutability: "nonpayable",
    inputs: [
      { name: "kind", type: "uint8" },
      {
        name: "swaps",
        type: "tuple[]",
        components: [
          { name: "poolId", type: "bytes32" },
          { name: "assetInIndex", type: "uint256" },
          { name: "assetOutIndex", type: "uint256" },
          { name: "amount", type: "uint256" },
          { name: "userData", type: "bytes" },
        ],
      },
      { name: "assets", type: "address[]" },
      {
        name: "funds",
        type: "tuple",
        components: [
          { name: "sender", type: "address" },
          { name: "fromInternalBalance", type: "bool" },
          { name: "recipient", type: "address" },
          { name: "toInternalBalance", type: "bool" },
        ],
      },
    ],
    outputs: [{ name: "assetDeltas", type: "int256[]" }],
  },
] as const;

const curveAbi = (indexType: "int128" | "uint256", name: "get_dy" | "get_dy_underlying") =>
  [
    {
      type: "function",
      name,
      stateMutability: "view",
      inputs: [
        { name: "i", type: indexType },
        { name: "j", type: indexType },
        { name: "dx", type: "uint256" },
      ],
      outputs: [{ type: "uint256" }],
    },
  ] as const;

interface Candidate {
  leg: number;
  hop: Hop;
  call: QuoteCall;
  /** Turns the raw call result into amountOut and gas, or null when the quote must be dropped. */
  read: (result: unknown) => { amountOut: bigint; gasUnits: bigint } | null;
}

const sameAddr = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();

/** A V4 hop's pool currencies in and out: native ETH is the zero address. */
const v4Currencies = ({ tokenIn, tokenOut, native }: Pick<Hop, "tokenIn" | "tokenOut" | "native">) =>
  [native === "in" ? zeroAddress : tokenIn, native === "out" ? zeroAddress : tokenOut] as const;

function v4Call(
  quoter: Address,
  tokenIn: Address,
  tokenOut: Address,
  fee: number,
  tickSpacing: number,
  amount: bigint,
): QuoteCall {
  const zeroForOne = tokenIn.toLowerCase() < tokenOut.toLowerCase();
  const [currency0, currency1] = zeroForOne ? [tokenIn, tokenOut] : [tokenOut, tokenIn];
  return {
    address: quoter,
    abi: v4QuoterAbi,
    functionName: "quoteExactInputSingle",
    args: [
      {
        poolKey: { currency0, currency1, fee, tickSpacing, hooks: zeroAddress },
        zeroForOne,
        exactAmount: amount,
        hookData: "0x",
      },
    ],
    heavy: true,
  };
}

/**
 * Quotes every venue for each leg in one `quoteMany` round (plus one round of V4 reverse checks) and
 * returns the highest-output candidate per leg, or null when nothing quotes. Native legs are quoted
 * as the wrapped native token; the returned hop keeps the wrapped address.
 */
export async function quoteLegs(chainId: number, legs: Leg[], blockNumber: bigint): Promise<(QuotedHop | null)[]> {
  const venues = SWAP_VENUES[chainId];
  if (!venues) return legs.map(() => null);
  const wrap = (t: Address) => (t === zeroAddress ? venues.wrappedNative : t);
  const wrapped = legs.map((l) => ({ ...l, tokenIn: wrap(l.tokenIn), tokenOut: wrap(l.tokenOut) }));
  const live = wrapped.map((l) => !sameAddr(l.tokenIn, l.tokenOut) && l.amountIn > 0n);

  const index = await existingPools(
    chainId,
    wrapped.filter((_, i) => live[i]).map((l) => [l.tokenIn, l.tokenOut] as [Address, Address]),
    blockNumber,
  );

  const candidates: Candidate[] = [];
  wrapped.forEach((l, leg) => {
    if (!live[leg]) return;
    const { tokenIn, tokenOut, amountIn } = l;
    const base = { tokenIn, tokenOut };

    if (venues.uniswapV2) {
      const pair = index.v2(tokenIn, tokenOut);
      if (pair) {
        const { feeBps } = venues.uniswapV2;
        const inIsToken0 = tokenIn.toLowerCase() < tokenOut.toLowerCase();
        candidates.push({
          leg,
          hop: { ...base, venue: "uniswap-v2", fee: feeBps, pool: pair },
          call: { address: pair, abi: v2PairAbi, functionName: "getReserves", args: [] },
          read: (result) => {
            const [r0, r1] = result as readonly [bigint, bigint, number];
            const [rIn, rOut] = inIsToken0 ? [r0, r1] : [r1, r0];
            if (rIn === 0n || rOut === 0n) return null;
            const inFee = amountIn * BigInt(10000 - feeBps);
            const amountOut = (inFee * rOut) / (rIn * 10000n + inFee);
            return amountOut > 0n ? { amountOut, gasUnits: V2_GAS_UNITS } : null;
          },
        });
      }
    }

    const v3Like = [
      { venue: "uniswap-v3" as const, cfg: venues.uniswapV3, exists: index.v3 },
      { venue: "pancake-v3" as const, cfg: venues.pancakeV3, exists: index.pancake },
      { venue: "sushi-v3" as const, cfg: venues.sushiV3, exists: index.sushi },
    ];
    for (const { venue, cfg, exists } of v3Like) {
      if (!cfg) continue;
      for (const fee of cfg.feeTiers) {
        if (!exists(tokenIn, tokenOut, fee)) continue;
        candidates.push({
          leg,
          hop: { ...base, venue, fee, forkId: cfg.forkId },
          call: {
            address: cfg.quoter,
            abi: v3QuoterAbi,
            functionName: "quoteExactInputSingle",
            args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
            heavy: true,
          },
          read: (result) => {
            const [amountOut, sqrtAfter, , gas] = result as readonly [bigint, bigint, number, bigint];
            // A price pushed to either bound means the pool ran out of liquidity.
            if (sqrtAfter <= MIN_SQRT_RATIO + 1n || sqrtAfter >= MAX_SQRT_RATIO - 1n) return null;
            return amountOut > 0n ? { amountOut, gasUnits: gas } : null;
          },
        });
      }
    }

    if (venues.uniswapV4) {
      const { quoter, forkId, pools } = venues.uniswapV4;
      // Pools in the wrapped native, and pools in native ETH itself (much of V4's ETH liquidity).
      const sides: (Hop["native"] | undefined)[] = [undefined];
      if (sameAddr(tokenIn, venues.wrappedNative)) sides.push("in");
      if (sameAddr(tokenOut, venues.wrappedNative)) sides.push("out");
      for (const native of sides) {
        const [currencyIn, currencyOut] = v4Currencies({ tokenIn, tokenOut, native });
        for (const [fee, tickSpacing] of pools) {
          if (!index.v4(currencyIn, currencyOut, fee, tickSpacing)) continue;
          candidates.push({
            leg,
            hop: { ...base, venue: "uniswap-v4", fee, tickSpacing, forkId, ...(native ? { native } : {}) },
            call: v4Call(quoter, currencyIn, currencyOut, fee, tickSpacing, amountIn),
            read: (result) => {
              const [amountOut, gas] = result as readonly [bigint, bigint];
              return amountOut > 0n ? { amountOut, gasUnits: gas } : null;
            },
          });
        }
      }
    }

    for (const pool of venues.curvePools) {
      const i = pool.coins.findIndex((c) => sameAddr(c, tokenIn));
      const j = pool.coins.findIndex((c) => sameAddr(c, tokenOut));
      if (i < 0 || j < 0) continue;
      const name = pool.underlying ? "get_dy_underlying" : "get_dy";
      candidates.push({
        leg,
        hop: {
          ...base,
          venue: "curve",
          fee: 0,
          pool: pool.address,
          curve: { i, j, indexType: pool.indexType, ...(pool.underlying ? { underlying: true } : {}) },
        },
        call: {
          address: pool.address,
          abi: curveAbi(pool.indexType, name),
          functionName: name,
          args: [BigInt(i), BigInt(j), amountIn],
        },
        read: (result) => ((result as bigint) > 0n ? { amountOut: result as bigint, gasUnits: CURVE_GAS_UNITS } : null),
      });
    }

    if (venues.balancerV2) {
      const { vault, pools } = venues.balancerV2;
      for (const pool of pools) {
        if (!pool.tokens.some((t) => sameAddr(t, tokenIn)) || !pool.tokens.some((t) => sameAddr(t, tokenOut))) continue;
        candidates.push({
          leg,
          hop: { ...base, venue: "balancer-v2", fee: 0, pool: vault, poolId: pool.poolId },
          call: {
            address: vault,
            abi: balancerVaultAbi,
            functionName: "queryBatchSwap",
            args: [
              0, // GIVEN_IN
              [{ poolId: pool.poolId, assetInIndex: 0n, assetOutIndex: 1n, amount: amountIn, userData: "0x" }],
              [tokenIn, tokenOut],
              { sender: vault, fromInternalBalance: false, recipient: vault, toInternalBalance: false },
            ],
          },
          read: (result) => {
            const out = -(result as readonly bigint[])[1];
            return out > 0n ? { amountOut: out, gasUnits: BALANCER_V2_GAS_UNITS } : null;
          },
        });
      }
    }
  });

  const results = await quoteMany(
    chainId,
    candidates.map((c) => c.call),
    blockNumber,
  );

  const quoted: { leg: number; hop: QuotedHop }[] = [];
  candidates.forEach((c, n) => {
    const r = results[n];
    if (!r.ok) return;
    const read = c.read(r.result);
    if (read) quoted.push({ leg: c.leg, hop: { ...c.hop, amountIn: wrapped[c.leg].amountIn, ...read } });
  });

  // V4 reverse check: sell the obtained amountOut back through the same pool. A pool that cannot
  // return at least 99.9% of the input, less a round-trip of both fee legs (LP fee each way plus the
  // pool's protocol fee in each direction), is dropped.
  // Only a V4 quote that could still be picked is checked: the pick below is the first highest
  // output in `quoted` order, and other venues are never dropped, so a V4 quote at or under an
  // earlier other-venue quote, or under a later one, loses whatever the check says.
  const v4 = quoted.filter(
    (q, n) =>
      q.hop.venue === "uniswap-v4" &&
      quoted.every(
        (o, m) =>
          o.leg !== q.leg ||
          o.hop.venue === "uniswap-v4" ||
          (m < n ? q.hop.amountOut > o.hop.amountOut : q.hop.amountOut >= o.hop.amountOut),
      ),
  );
  const dropped = new Set<(typeof quoted)[number]>();
  const v4Quoter = venues.uniswapV4?.quoter;
  if (v4.length > 0 && v4Quoter) {
    const back = await quoteMany(
      chainId,
      v4.map((q) => {
        const [currencyIn, currencyOut] = v4Currencies(q.hop);
        return v4Call(v4Quoter, currencyOut, currencyIn, q.hop.fee, q.hop.tickSpacing ?? 0, q.hop.amountOut);
      }),
      blockNumber,
    );
    v4.forEach((q, n) => {
      const r = back[n];
      const returned = r.ok ? (r.result as readonly [bigint, bigint])[0] : 0n;
      const [currencyIn, currencyOut] = v4Currencies(q.hop);
      const fees = 2 * q.hop.fee + index.v4ProtocolFee(currencyIn, currencyOut, q.hop.fee, q.hop.tickSpacing ?? 0);
      const ok = returned * 1000n * 1_000_000n >= q.hop.amountIn * 999n * BigInt(1_000_000 - fees);
      if (!ok) dropped.add(q);
    });
  }

  const best: (QuotedHop | null)[] = legs.map(() => null);
  for (const q of quoted) {
    if (dropped.has(q)) continue;
    const cur = best[q.leg];
    if (!cur || q.hop.amountOut > cur.amountOut) best[q.leg] = q.hop;
  }
  return best;
}
