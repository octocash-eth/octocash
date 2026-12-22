// @vitest-environment node
import { encodeAbiParameters, keccak256, pad, parseAbi, zeroAddress } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeMulticallClient } from "../../../test/fake-multicall3";

const multicall = vi.fn();
const client = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../public-client", () => ({ getPublicClient: () => client.current }));
client.current = {
  ...fakeMulticallClient(
    (batch) => multicall(batch),
    [
      parseAbi([
        "function getPair(address, address) view returns (address)",
        "function getPool(address, address, uint24) view returns (address)",
        "function liquidity() view returns (uint128)",
        "function extsload(bytes32) view returns (bytes32)",
      ]),
    ],
  ),
  getBlockNumber: vi.fn(async () => 100n),
};
const getBlockNumber = (client.current as { getBlockNumber: ReturnType<typeof vi.fn> }).getBlockNumber;

import { __resetQuoteCache, quoteMany } from "./multicall";
import { __resetPoolCache, existingPools, v4Slot0 } from "./pools";

const A = "0x00000000000000000000000000000000000000aa";
const B = "0x00000000000000000000000000000000000000bb";
const PAIR = "0x00000000000000000000000000000000000000cc";

type Call = { functionName: string; args: unknown[] };
/** Factories return PAIR (or zero) for lookups; pools answer `liquidity()` with `liquidity`. */
const chain =
  (opts: { found?: (c: Call) => boolean; liquidity?: bigint } = {}) =>
  async ({ contracts }: { contracts: Call[] }) =>
    contracts.map((c) => {
      if (c.functionName === "liquidity") return { status: "success", result: opts.liquidity ?? 1n };
      if (c.functionName === "extsload") return { status: "success", result: pad("0x01") };
      const found = opts.found ? opts.found(c) : true;
      return { status: "success", result: found ? PAIR : zeroAddress };
    });
const extsloadCalls = () =>
  multicall.mock.calls.flatMap(([{ contracts }]) => contracts as Call[]).filter((c) => c.functionName === "extsload");
const liquidityCalls = () =>
  multicall.mock.calls.flatMap(([{ contracts }]) => contracts as Call[]).filter((c) => c.functionName === "liquidity");

describe("existingPools", () => {
  beforeEach(() => {
    multicall.mockReset();
    __resetPoolCache();
    __resetQuoteCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  test("looks pools up at the search's block, without reading the block number", async () => {
    getBlockNumber.mockClear();
    multicall.mockImplementation(chain());
    await existingPools(1, [[A, B]], 4242n);
    expect(getBlockNumber).not.toHaveBeenCalled();
    expect(multicall.mock.calls.map(([batch]) => batch.blockNumber)).toEqual(multicall.mock.calls.map(() => 4242n));
  });

  test("pool lookups share a multicall with a quote batch at the same block", async () => {
    multicall.mockImplementation(chain());
    const OTHER = "0x00000000000000000000000000000000000000dd";
    const quote = {
      address: OTHER,
      abi: parseAbi(["function liquidity() view returns (uint128)"]),
      functionName: "liquidity",
      args: [],
    } as const;
    await Promise.all([existingPools(1, [[A, B]], 100n), quoteMany(1, [quote], 100n)]);
    const first = multicall.mock.calls[0][0] as { contracts: (Call & { address: string })[]; blockNumber: bigint };
    expect(first.blockNumber).toBe(100n);
    expect(first.contracts.some((c) => c.address.toLowerCase() === OTHER)).toBe(true);
    expect(first.contracts.some((c) => c.functionName === "getPool")).toBe(true);
  });

  test("returns null for a missing V2 pair", async () => {
    multicall.mockImplementation(async ({ contracts }) =>
      contracts.map(() => ({ status: "success", result: zeroAddress })),
    );
    const idx = await existingPools(1, [[A, B]], 100n);
    expect(idx.v2(A, B)).toBeNull();
    expect(idx.v3(A, B, 500)).toBe(false);
    expect(idx.pancake(A, B, 500)).toBe(false);
  });

  test("finds pools regardless of token order", async () => {
    multicall.mockImplementation(chain({ found: (c) => c.functionName === "getPair" || c.args[2] === 500 }));
    const idx = await existingPools(1, [[B, A]], 100n);
    expect(idx.v2(A, B)).toBe(PAIR);
    expect(idx.v3(B, A, 500)).toBe(true);
    expect(idx.v3(A, B, 3000)).toBe(false);
  });

  test("caches for 24h", async () => {
    multicall.mockImplementation(chain());
    await existingPools(1, [[A, B]], 100n);
    const first = multicall.mock.calls.length;
    expect(first).toBeGreaterThan(0);

    vi.setSystemTime(new Date("2026-01-01T23:00:00Z"));
    await existingPools(1, [[A, B]], 100n);
    expect(multicall).toHaveBeenCalledTimes(first);

    vi.setSystemTime(new Date("2026-01-02T00:00:01Z"));
    __resetQuoteCache();
    await existingPools(1, [[A, B]], 100n);
    expect(multicall.mock.calls.length).toBeGreaterThan(first);
  });

  test("reports a V3 or PancakeSwap pool with zero liquidity as nonexistent", async () => {
    multicall.mockImplementation(chain({ liquidity: 0n }));
    const idx = await existingPools(1, [[A, B]], 100n);
    expect(liquidityCalls().length).toBeGreaterThan(0);
    expect(idx.v3(A, B, 500)).toBe(false);
    expect(idx.pancake(A, B, 500)).toBe(false);
    // V2 pairs are judged by their reserves at quote time, not here.
    expect(idx.v2(A, B)).toBe(PAIR);
  });

  test("checks liquidity only for pools that exist", async () => {
    multicall.mockImplementation(chain({ found: (c) => c.functionName === "getPool" && c.args[2] === 500 }));
    const idx = await existingPools(1, [[A, B]], 100n);
    // Both V3 factories return PAIR at fee 500; the shared address is checked once.
    expect(liquidityCalls()).toHaveLength(1);
    expect(idx.v3(A, B, 500)).toBe(true);
  });

  test("rechecks a zero-liquidity pool after 1h", async () => {
    multicall.mockImplementation(chain({ liquidity: 0n }));
    await existingPools(1, [[A, B]], 100n);
    const first = multicall.mock.calls.length;

    vi.setSystemTime(new Date("2026-01-01T00:59:00Z"));
    await existingPools(1, [[A, B]], 100n);
    expect(multicall).toHaveBeenCalledTimes(first);

    vi.setSystemTime(new Date("2026-01-01T01:00:01Z"));
    __resetQuoteCache();
    multicall.mockImplementation(chain({ liquidity: 5n }));
    const idx = await existingPools(1, [[A, B]], 100n);
    expect(multicall.mock.calls.length).toBeGreaterThan(first);
    expect(idx.v3(A, B, 500)).toBe(true);
  });

  describe("Uniswap V4", () => {
    const SLOT0_PRICED = `0x${"0".repeat(24)}${"1".padStart(40, "0")}`;
    const SLOT0_EMPTY = `0x${"0".repeat(64)}`;
    // Only the (500, 10) pool is initialized.
    const v4Chain = async ({ contracts }: { contracts: Call[] }) =>
      contracts.map((c) => {
        if (c.functionName === "extsload") {
          return { status: "success", result: c.args[0] === v4Slot0(A, B, 500, 10) ? SLOT0_PRICED : SLOT0_EMPTY };
        }
        return { status: "success", result: zeroAddress };
      });

    test("reports only initialized V4 pools, in either token order, from one extsload per pool", async () => {
      multicall.mockImplementation(v4Chain);
      const idx = await existingPools(1, [[B, A]], 100n);
      expect(idx.v4(A, B, 500, 10)).toBe(true);
      expect(idx.v4(B, A, 500, 10)).toBe(true);
      expect(idx.v4(A, B, 3000, 60)).toBe(false);
      expect(extsloadCalls()).toHaveLength(4);
      expect(extsloadCalls().every((c) => c.args.length === 1)).toBe(true);
    });

    test("caches V4 initialization for 24h", async () => {
      multicall.mockImplementation(v4Chain);
      await existingPools(1, [[A, B]], 100n);
      vi.setSystemTime(new Date("2026-01-01T23:00:00Z"));
      __resetQuoteCache();
      await existingPools(1, [[A, B]], 100n);
      expect(extsloadCalls()).toHaveLength(4);
    });

    test("a failed V4 lookup leaves the pool quotable", async () => {
      multicall.mockImplementation(async ({ contracts }: { contracts: Call[] }) =>
        contracts.map((c) =>
          c.functionName === "extsload" ? { status: "failure" } : { status: "success", result: zeroAddress },
        ),
      );
      const idx = await existingPools(1, [[A, B]], 100n);
      expect(idx.v4(A, B, 500, 10)).toBe(true);
    });

    test("a pair with the wrapped native also looks up the native-ETH (address 0) pools", async () => {
      const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
      multicall.mockImplementation(async ({ contracts }: { contracts: Call[] }) =>
        contracts.map((c) =>
          c.functionName === "extsload"
            ? { status: "success", result: c.args[0] === v4Slot0(zeroAddress, B, 500, 10) ? SLOT0_PRICED : SLOT0_EMPTY }
            : { status: "success", result: zeroAddress },
        ),
      );
      const idx = await existingPools(1, [[WETH, B]], 100n);
      // Four WETH-currency pools and four native-currency pools.
      expect(extsloadCalls()).toHaveLength(8);
      expect(idx.v4(zeroAddress, B, 500, 10)).toBe(true);
      expect(idx.v4(B, zeroAddress, 500, 10)).toBe(true);
      expect(idx.v4(WETH, B, 500, 10)).toBe(false);
      expect(idx.v4(zeroAddress, B, 3000, 60)).toBe(false);
    });

    test("reads each V4 pool's protocol fee (both directions, in pips) from the same slot0 word", async () => {
      // lpFee 3000 | protocolFee 0x1f41f4 (500 each way) | tick | sqrtPriceX96, as Base's ETH/USDC 0.3% pool.
      const word = "0x000000000bb81f41f4fce4ae000000000000000000027c7e7643f308cbb31f65";
      multicall.mockImplementation(async ({ contracts }: { contracts: Call[] }) =>
        contracts.map((c) =>
          c.functionName === "extsload"
            ? { status: "success", result: c.args[0] === v4Slot0(A, B, 3000, 60) ? word : SLOT0_PRICED }
            : { status: "success", result: zeroAddress },
        ),
      );
      const idx = await existingPools(1, [[A, B]], 100n);
      expect(idx.v4ProtocolFee(A, B, 3000, 60)).toBe(1000);
      expect(idx.v4ProtocolFee(B, A, 3000, 60)).toBe(1000);
      expect(idx.v4ProtocolFee(A, B, 500, 10)).toBe(0);
      expect(idx.v4ProtocolFee(A, B, 100, 1)).toBe(0);
    });

    test("a pair without the wrapped native looks up no native-ETH pools", async () => {
      multicall.mockImplementation(v4Chain);
      await existingPools(1, [[A, B]], 100n);
      expect(extsloadCalls().some((c) => c.args[0] === v4Slot0(zeroAddress, B, 500, 10))).toBe(false);
    });

    test("matches the PoolManager slot0 layout for a known pool", () => {
      // Mainnet ETH/USDC 0.05% hookless pool: poolId 0x21c67e77…ca27, slot0 at keccak256(abi.encode(poolId, 6)).
      const usdc = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
      const slot = keccak256(
        encodeAbiParameters(
          [{ type: "bytes32" }, { type: "uint256" }],
          ["0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27", 6n],
        ),
      );
      expect(v4Slot0(usdc, zeroAddress, 500, 10)).toBe(slot);
    });
  });
});
