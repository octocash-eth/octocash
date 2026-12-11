import { type Address, encodeAbiParameters, type Hex, hexToBigInt, keccak256, zeroAddress } from "viem";
import { SWAP_VENUES } from "~/data/swap-venues";
import { quoteMany } from "./multicall";
import type { QuoteCall } from "./types";

export const POOL_CACHE_TTL_MS = 86_400_000;
/** A V3-style pool that exists but holds no liquidity is rechecked sooner, so funding is picked up. */
export const EMPTY_POOL_CACHE_TTL_MS = 3_600_000;

export interface PoolIndex {
  v2(a: Address, b: Address): Address | null;
  v3(a: Address, b: Address, fee: number): boolean;
  pancake(a: Address, b: Address, fee: number): boolean;
  sushi(a: Address, b: Address, fee: number): boolean;
  /**
   * False only for a hookless V4 pool known to be uninitialized (its quote can only revert). A pool
   * whose lookup failed counts as possibly initialized, so it is still quoted. `a`/`b` are the
   * pool's currencies: the zero address for a native-ETH pool.
   */
  v4(a: Address, b: Address, fee: number, tickSpacing: number): boolean;
  /**
   * A V4 pool's protocol fee, both directions summed, in pips (0 when unknown). The quoter's
   * amounts already pay it; the reverse check allows for it on a round trip.
   */
  v4ProtocolFee(a: Address, b: Address, fee: number, tickSpacing: number): number;
}

const v2FactoryAbi = [
  {
    type: "function",
    name: "getPair",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }],
    outputs: [{ type: "address" }],
  },
] as const;

const v3FactoryAbi = [
  {
    type: "function",
    name: "getPool",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }, { type: "uint24" }],
    outputs: [{ type: "address" }],
  },
] as const;

const v3PoolAbi = [
  {
    type: "function",
    name: "liquidity",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint128" }],
  },
] as const;

const poolManagerAbi = [
  {
    type: "function",
    name: "extsload",
    stateMutability: "view",
    inputs: [{ type: "bytes32" }],
    outputs: [{ type: "bytes32" }],
  },
] as const;

/** `StateLibrary.POOLS_SLOT` of the V4 PoolManager. */
const V4_POOLS_SLOT = 6n;
const UINT160_MASK = (1n << 160n) - 1n;

/** Storage slot of a hookless V4 pool's slot0 (sqrtPriceX96 in the low 160 bits; zero when uninitialized). */
export function v4Slot0(a: Address, b: Address, fee: number, tickSpacing: number): Hex {
  const [currency0, currency1] = sortPair(a, b);
  const poolId = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [currency0, currency1, fee, tickSpacing, zeroAddress],
    ),
  );
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, V4_POOLS_SLOT]));
}

// `chainId:factory:a:b:fee` -> pool address (zero address when no pool exists). V4 pools are keyed
// by the PoolManager and `fee:tickSpacing`, holding the PoolManager when initialized.
const poolCache = new Map<string, { pool: Address; expiresAt: number; protocolFee?: number }>();

export function __resetPoolCache(): void {
  poolCache.clear();
}

const sameAddress = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();

function sortPair(a: Address, b: Address): [Address, Address] {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return (x < y ? [x, y] : [y, x]) as [Address, Address];
}

function key(chainId: number, factory: Address, a: Address, b: Address, fee: number | string): string {
  const [x, y] = sortPair(a, b);
  return `${chainId}:${factory.toLowerCase()}:${x}:${y}:${fee}`;
}

/**
 * Pool existence (and, for V3-style pools, liquidity) for every venue and pair, from a TTL cache
 * filled by lookups at `blockNumber`: the search's block, so the lookups join its quote batches.
 */
export async function existingPools(
  chainId: number,
  pairs: [Address, Address][],
  blockNumber: bigint,
): Promise<PoolIndex> {
  const venues = SWAP_VENUES[chainId];
  const lookups = new Map<string, { call: QuoteCall; kind: "v2" | "v3" | "v4" }>();
  const now = Date.now();

  const want = (factory: Address, a: Address, b: Address, fee: number, kind: "v2" | "v3") => {
    const k = key(chainId, factory, a, b, fee);
    const hit = poolCache.get(k);
    if ((hit && hit.expiresAt > now) || lookups.has(k)) return;
    const [x, y] = sortPair(a, b);
    lookups.set(k, {
      kind,
      call:
        kind === "v2"
          ? { address: factory, abi: v2FactoryAbi, functionName: "getPair", args: [x, y] }
          : { address: factory, abi: v3FactoryAbi, functionName: "getPool", args: [x, y, fee] },
    });
  };

  if (venues) {
    for (const [a, b] of pairs) {
      if (venues.uniswapV2) want(venues.uniswapV2.factory, a, b, 0, "v2");
      for (const v3 of [venues.uniswapV3, venues.pancakeV3, venues.sushiV3]) {
        if (!v3) continue;
        for (const fee of v3.feeTiers) want(v3.factory, a, b, fee, "v3");
      }
      if (venues.uniswapV4) {
        const { poolManager } = venues.uniswapV4;
        // A pair with the wrapped native also has pools whose currency is native ETH (address 0).
        const currencies: [Address, Address][] = [[a, b]];
        if (sameAddress(a, venues.wrappedNative)) currencies.push([zeroAddress, b]);
        if (sameAddress(b, venues.wrappedNative)) currencies.push([a, zeroAddress]);
        for (const [c0, c1] of currencies) {
          for (const [fee, tickSpacing] of venues.uniswapV4.pools) {
            const k = key(chainId, poolManager, c0, c1, `${fee}:${tickSpacing}`);
            const hit = poolCache.get(k);
            if ((hit && hit.expiresAt > now) || lookups.has(k)) continue;
            lookups.set(k, {
              kind: "v4",
              call: {
                address: poolManager,
                abi: poolManagerAbi,
                functionName: "extsload",
                args: [v4Slot0(c0, c1, fee, tickSpacing)],
              },
            });
          }
        }
      }
    }
  }

  if (lookups.size > 0) {
    const entries = [...lookups.entries()];
    const results = await quoteMany(
      chainId,
      entries.map(([, l]) => l.call),
      blockNumber,
    );

    // V3-style pools that exist must also hold liquidity: quoting an empty pool walks ticks until
    // it runs out of gas, which can take the whole quote multicall down with it.
    const toCheck = new Map<Address, string[]>();
    entries.forEach(([k, l], i) => {
      const r = results[i];
      // Failed lookups are not cached, so they are retried next time.
      if (!r.ok) return;
      if (l.kind === "v4") {
        const word = hexToBigInt(r.result as Hex);
        const initialized = (word & UINT160_MASK) !== 0n;
        // slot0: sqrtPriceX96 (160) | tick (24) | protocolFee (24: 12 bits per direction) | lpFee (24).
        const protocolFee = Number((word >> 184n) & 0xffffffn);
        // Initialization is permanent, so both answers keep for the full TTL; so does the protocol
        // fee, which only governance changes.
        poolCache.set(k, {
          pool: initialized ? l.call.address : zeroAddress,
          expiresAt: now + POOL_CACHE_TTL_MS,
          protocolFee: (protocolFee & 0xfff) + (protocolFee >> 12),
        });
        return;
      }
      const pool = r.result as Address;
      if (l.kind === "v2" || pool === zeroAddress) {
        poolCache.set(k, { pool, expiresAt: now + POOL_CACHE_TTL_MS });
      } else {
        toCheck.set(pool, [...(toCheck.get(pool) ?? []), k]);
      }
    });

    if (toCheck.size > 0) {
      const pools = [...toCheck.keys()];
      const liquidity = await quoteMany(
        chainId,
        pools.map((pool) => ({ address: pool, abi: v3PoolAbi, functionName: "liquidity", args: [] })),
        blockNumber,
      );
      pools.forEach((pool, i) => {
        const r = liquidity[i];
        if (!r.ok) return;
        const funded = (r.result as bigint) > 0n;
        for (const k of toCheck.get(pool) ?? []) {
          poolCache.set(
            k,
            funded
              ? { pool, expiresAt: now + POOL_CACHE_TTL_MS }
              : { pool: zeroAddress, expiresAt: now + EMPTY_POOL_CACHE_TTL_MS },
          );
        }
      });
    }
  }

  const poolAt = (factory: Address | undefined, a: Address, b: Address, fee: number): Address | null => {
    if (!factory) return null;
    const hit = poolCache.get(key(chainId, factory, a, b, fee));
    return hit && hit.pool !== zeroAddress ? hit.pool : null;
  };

  return {
    v2: (a, b) => poolAt(venues?.uniswapV2?.factory, a, b, 0),
    v3: (a, b, fee) => poolAt(venues?.uniswapV3?.factory, a, b, fee) !== null,
    pancake: (a, b, fee) => poolAt(venues?.pancakeV3?.factory, a, b, fee) !== null,
    sushi: (a, b, fee) => poolAt(venues?.sushiV3?.factory, a, b, fee) !== null,
    v4: (a, b, fee, tickSpacing) => {
      const manager = venues?.uniswapV4?.poolManager;
      if (!manager) return false;
      const hit = poolCache.get(key(chainId, manager, a, b, `${fee}:${tickSpacing}`));
      return !hit || hit.pool !== zeroAddress;
    },
    v4ProtocolFee: (a, b, fee, tickSpacing) => {
      const manager = venues?.uniswapV4?.poolManager;
      if (!manager) return 0;
      return poolCache.get(key(chainId, manager, a, b, `${fee}:${tickSpacing}`))?.protocolFee ?? 0;
    },
  };
}
