import { type Address, zeroAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { QuoteCall } from "./types";

const quoteMany = vi.fn();
const existingPools = vi.fn();
vi.mock("./multicall", () => ({ quoteMany: (...a: unknown[]) => quoteMany(...a) }));
vi.mock("./pools", () => ({ existingPools: (...a: unknown[]) => existingPools(...a) }));

import { quoteLegs, TRANSMUTER_GAS_UNITS } from "./quote-legs";

const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7" as Address;
const PAIR = "0x00000000000000000000000000000000000000cc" as Address;

const idx = (over: Record<string, unknown> = {}) => ({
  v2: () => null,
  v3: () => false,
  pancake: () => false,
  v4: () => true,
  v4ProtocolFee: () => 0,
  ...over,
});

const ok = (result: unknown) => ({ ok: true, result });
const bad = { ok: false };
const hasFn = (c: QuoteCall, name: string) => c.functionName === name;

/** Answers each call from `answer`; unanswered calls revert. */
function answerWith(answer: (c: QuoteCall, round: number) => unknown) {
  let round = 0;
  quoteMany.mockImplementation(async (_chain: number, calls: QuoteCall[]) => {
    const r = round++;
    return calls.map((c) => {
      const a = answer(c, r);
      return a === undefined ? bad : ok(a);
    });
  });
}

const leg = { tokenIn: USDC, tokenOut: USDT, amountIn: 1_000_000n };
const MID = 79228162514264337593543950336n; // a price well inside the bounds

describe("quoteLegs", () => {
  beforeEach(() => {
    quoteMany.mockReset();
    existingPools.mockReset();
  });

  test("picks the highest output across venues", async () => {
    existingPools.mockResolvedValue(idx({ v3: (_a: Address, _b: Address, fee: number) => fee === 500 }));
    answerWith((c) => {
      if (hasFn(c, "quoteExactInputSingle") && (c.args[0] as { fee: number }).fee === 500)
        return [999n, MID, 1, 150_000n];
      if (hasFn(c, "get_dy")) return 1000n;
      return undefined;
    });
    const [best] = await quoteLegs(1, [leg], 100n);
    // Pool lookups run at the search's block, so they coalesce with its quote batches.
    expect(existingPools).toHaveBeenCalledWith(1, [[USDC, USDT]], 100n);
    expect(best?.venue).toBe("curve");
    expect(best?.amountOut).toBe(1000n);
    expect(best?.curve).toMatchObject({ indexType: expect.any(String) });
    expect(typeof best?.curve?.i).toBe("number");
    expect(typeof best?.curve?.j).toBe("number");
    expect(best?.fee).toBe(0);
    expect(best?.gasUnits).toBe(180_000n);
  });

  test("keeps the V3 quote with forkId, fee and gas estimate when it wins", async () => {
    existingPools.mockResolvedValue(idx({ v3: (_a: Address, _b: Address, fee: number) => fee === 500 }));
    answerWith((c) => (hasFn(c, "quoteExactInputSingle") ? [1200n, MID, 1, 150_000n] : undefined));
    const [best] = await quoteLegs(1, [leg], 100n);
    expect(best).toMatchObject({
      venue: "uniswap-v3",
      fee: 500,
      forkId: 0,
      amountIn: 1_000_000n,
      amountOut: 1200n,
      gasUnits: 150_000n,
    });
  });

  test("skips pools that do not exist", async () => {
    existingPools.mockResolvedValue(idx());
    answerWith(() => undefined);
    await quoteLegs(1, [leg], 100n);
    const calls = quoteMany.mock.calls.flatMap((c) => c[1] as QuoteCall[]);
    expect(calls.some((c) => hasFn(c, "getReserves"))).toBe(false);
    expect(
      calls.some(
        (c) => hasFn(c, "quoteExactInputSingle") && !Array.isArray(c.args[0]) && "fee" in (c.args[0] as object),
      ),
    ).toBe(false);
  });

  test("quotes a V2 pair with the constant-product formula", async () => {
    existingPools.mockResolvedValue(idx({ v2: () => PAIR }));
    // USDC (0xA0..) < USDT (0xdA..), so USDC is token0.
    answerWith((c) => (hasFn(c, "getReserves") ? [1_000_000_000n, 2_000_000_000n, 0] : undefined));
    const [best] = await quoteLegs(1, [leg], 100n);
    const inFee = 1_000_000n * 9970n;
    const expected = (inFee * 2_000_000_000n) / (1_000_000_000n * 10000n + inFee);
    expect(best).toMatchObject({ venue: "uniswap-v2", pool: PAIR, fee: 30, amountOut: expected, gasUnits: 80_000n });
  });

  test("drops a V3 quote that hit the price bound", async () => {
    existingPools.mockResolvedValue(idx({ v3: (_a: Address, _b: Address, fee: number) => fee === 500 }));
    answerWith((c) => (hasFn(c, "quoteExactInputSingle") ? [5000n, 4295128740n, 1, 150_000n] : undefined));
    const [best] = await quoteLegs(1, [leg], 100n);
    expect(best).toBeNull();
  });

  test("drops a V4 quote whose reverse check fails", async () => {
    existingPools.mockResolvedValue(idx());
    answerWith((c, round) => {
      if (!hasFn(c, "quoteExactInputSingle")) return undefined;
      return round === 0 ? [1_000_000n, 100_000n] : [500_000n, 100_000n];
    });
    const [best] = await quoteLegs(1, [leg], 100n);
    expect(best).toBeNull();
    expect(quoteMany).toHaveBeenCalledTimes(2);
  });

  test("keeps a V4 quote whose reverse check passes", async () => {
    existingPools.mockResolvedValue(idx());
    answerWith((c, round) => {
      if (!hasFn(c, "quoteExactInputSingle")) return undefined;
      return round === 0 ? [1_000_000n, 100_000n] : [999_900n, 100_000n];
    });
    const [best] = await quoteLegs(1, [leg], 100n);
    expect(best).toMatchObject({ venue: "uniswap-v4", fee: 100, tickSpacing: 1, forkId: 0, gasUnits: 100_000n });
  });

  test("the V4 reverse check allows for the pool's protocol fee in both directions", async () => {
    // fee 100 pool: LP fee 0.01% each way plus a 0.05% protocol fee each way (1000 pips round trip).
    // Selling 1_000_000 back returns 998_000: 0.2% lost, within 99.9% × (1 − 200/1e6 − 1000/1e6).
    const run = async (protocolFee: number) => {
      quoteMany.mockReset();
      existingPools.mockResolvedValue(
        idx({ v4: (_a: Address, _b: Address, fee: number) => fee === 100, v4ProtocolFee: () => protocolFee }),
      );
      answerWith((c, round) => {
        if (!hasFn(c, "quoteExactInputSingle")) return undefined;
        return round === 0 ? [1_000_000n, 100_000n] : [998_000n, 100_000n];
      });
      return (await quoteLegs(1, [leg], 100n))[0];
    };
    expect(await run(1000)).toMatchObject({ venue: "uniswap-v4", fee: 100 });
    expect(await run(0)).toBeNull();
  });

  test("reverse-checks only V4 quotes that could beat the other venues", async () => {
    // V3 quotes 1_000_000; V4 fee 100 beats it, V4 fee 500 ties it (V3 comes first and keeps a tie),
    // V4 fee 3000 is below it. Only the fee 100 pool is sold back.
    existingPools.mockResolvedValue(
      idx({
        v3: (_a: Address, _b: Address, fee: number) => fee === 500,
        v4: (_a: Address, _b: Address, fee: number) => fee !== 10000,
      }),
    );
    const v4Out: Record<number, bigint> = { 100: 1_000_001n, 500: 1_000_000n, 3000: 999_999n };
    answerWith((c, round) => {
      if (!hasFn(c, "quoteExactInputSingle")) return undefined;
      const arg = c.args[0] as { fee?: number; poolKey?: { fee: number } };
      if (arg.poolKey) return round === 0 ? [v4Out[arg.poolKey.fee], 100_000n] : [999_900n, 100_000n];
      return [1_000_000n, MID, 1, 150_000n];
    });
    const [best] = await quoteLegs(1, [leg], 100n);
    expect(best).toMatchObject({ venue: "uniswap-v4", fee: 100 });
    const back = quoteMany.mock.calls[1][1] as QuoteCall[];
    expect(back.map((c) => (c.args[0] as { poolKey: { fee: number } }).poolKey.fee)).toEqual([100]);
  });

  test("skips the V4 reverse round when no V4 quote could win", async () => {
    existingPools.mockResolvedValue(idx({ v3: () => true }));
    answerWith((c) => {
      if (!hasFn(c, "quoteExactInputSingle")) return undefined;
      return "poolKey" in (c.args[0] as object) ? [10n, 100_000n] : [1_000_000n, MID, 1, 150_000n];
    });
    const [best] = await quoteLegs(1, [leg], 100n);
    expect(best?.venue).toBe("uniswap-v3");
    expect(quoteMany).toHaveBeenCalledTimes(1);
  });

  test("skips V4 pools the pool index reports uninitialized", async () => {
    existingPools.mockResolvedValue(
      idx({ v4: (_a: Address, _b: Address, fee: number, tickSpacing: number) => fee === 500 && tickSpacing === 10 }),
    );
    answerWith(() => undefined);
    await quoteLegs(1, [leg], 100n);
    const v4 = (quoteMany.mock.calls[0][1] as QuoteCall[]).filter(
      (c) => typeof c.args[0] === "object" && c.args[0] !== null && "poolKey" in c.args[0],
    );
    expect(v4.map((c) => (c.args[0] as { poolKey: { fee: number } }).poolKey.fee)).toEqual([500]);
  });

  describe("V4 pools whose currency is native ETH", () => {
    type V4Arg = { poolKey: { currency0: Address; currency1: Address; fee: number }; zeroForOne: boolean };
    const v4Args = (round: number) =>
      (quoteMany.mock.calls[round][1] as QuoteCall[])
        .filter((c) => typeof c.args[0] === "object" && c.args[0] !== null && "poolKey" in c.args[0])
        .map((c) => c.args[0] as V4Arg);

    test("a WETH leg quotes the native pools with currency0 = 0 beside the WETH pools", async () => {
      existingPools.mockResolvedValue(idx({ v4: (_a: Address, _b: Address, fee: number) => fee === 500 }));
      answerWith(() => undefined);
      await quoteLegs(1, [{ tokenIn: WETH, tokenOut: USDC, amountIn: 10n ** 18n }], 100n);
      // USDC sorts below WETH; native ETH (address 0) sorts below everything.
      expect(v4Args(0).map((a) => [a.poolKey.currency0, a.poolKey.currency1, a.zeroForOne])).toEqual([
        [USDC, WETH, false],
        [zeroAddress, USDC, true],
      ]);
      expect(existingPools.mock.calls[0][2]).toBe(100n);
    });

    test("the index is asked about the native pool by its currencies", async () => {
      const v4 = vi.fn(() => false);
      existingPools.mockResolvedValue(idx({ v4 }));
      answerWith(() => undefined);
      await quoteLegs(1, [{ tokenIn: USDC, tokenOut: zeroAddress, amountIn: 10n ** 6n }], 100n);
      expect(v4).toHaveBeenCalledWith(USDC, zeroAddress, 500, 10);
      expect(v4).toHaveBeenCalledWith(USDC, WETH, 500, 10);
    });

    test("a winning native pool returns a hop on the wrapped token, flagged with its native side", async () => {
      existingPools.mockResolvedValue(idx({ v4: (_a: Address, _b: Address, fee: number) => fee === 500 }));
      answerWith((c, round) => {
        if (!hasFn(c, "quoteExactInputSingle")) return undefined;
        const { poolKey } = c.args[0] as V4Arg;
        if (round === 1) return [10n ** 18n, 100_000n]; // the reverse check returns the input
        return poolKey.currency0 === zeroAddress ? [3_100_000_000n, 120_000n] : [3_000_000_000n, 100_000n];
      });
      const [best] = await quoteLegs(1, [{ tokenIn: WETH, tokenOut: USDC, amountIn: 10n ** 18n }], 100n);
      expect(best).toMatchObject({
        venue: "uniswap-v4",
        tokenIn: WETH,
        tokenOut: USDC,
        native: "in",
        amountOut: 3_100_000_000n,
      });
      // The reverse check sells back through the same native pool.
      expect(v4Args(1).map((a) => [a.poolKey.currency0, a.zeroForOne])).toContainEqual([zeroAddress, false]);
    });

    test("buying native ETH flags the out side; legs without the wrapped native quote no native pools", async () => {
      existingPools.mockResolvedValue(idx({ v4: (_a: Address, _b: Address, fee: number) => fee === 500 }));
      answerWith((c, round) => {
        if (!hasFn(c, "quoteExactInputSingle")) return undefined;
        const { poolKey } = c.args[0] as V4Arg;
        if (round === 1) return [10n ** 6n, 100_000n];
        return poolKey.currency0 === zeroAddress ? [4n * 10n ** 14n, 100_000n] : undefined;
      });
      const [eth, stable] = await quoteLegs(
        1,
        [
          { tokenIn: USDC, tokenOut: zeroAddress, amountIn: 10n ** 6n },
          { tokenIn: USDC, tokenOut: USDT, amountIn: 10n ** 6n },
        ],
        100n,
      );
      expect(eth).toMatchObject({ venue: "uniswap-v4", tokenIn: USDC, tokenOut: WETH, native: "out" });
      expect(stable).toBeNull();
      expect(v4Args(0).filter((a) => a.poolKey.currency1 === USDT || a.poolKey.currency0 === USDT)).toHaveLength(1);
    });
  });

  test("returns null when nothing quotes", async () => {
    existingPools.mockResolvedValue(idx({ v2: () => PAIR }));
    answerWith(() => undefined);
    expect(await quoteLegs(1, [leg], 100n)).toEqual([null]);
  });

  test("maps native to wrapped", async () => {
    existingPools.mockResolvedValue(idx({ v2: () => PAIR }));
    answerWith(() => undefined);
    await quoteLegs(1, [{ tokenIn: zeroAddress, tokenOut: USDC, amountIn: 10n ** 18n }], 100n);
    expect(existingPools).toHaveBeenCalledWith(1, [[WETH, USDC]], 100n);
  });

  test("returns the wrapped address on the hop for a native leg", async () => {
    existingPools.mockResolvedValue(idx({ v2: () => PAIR }));
    answerWith((c) => (hasFn(c, "getReserves") ? [10n ** 18n, 10n ** 10n, 0] : undefined));
    const [best] = await quoteLegs(1, [{ tokenIn: zeroAddress, tokenOut: USDC, amountIn: 10n ** 15n }], 100n);
    expect(best?.tokenIn).toBe(WETH);
    expect(best?.tokenOut).toBe(USDC);
  });

  test("marks tick-walking quoter calls heavy and leaves the rest light", async () => {
    existingPools.mockResolvedValue(idx({ v2: () => PAIR, v3: () => true, pancake: () => true }));
    answerWith(() => undefined);
    await quoteLegs(1, [leg], 100n);
    const calls = quoteMany.mock.calls[0][1] as QuoteCall[];
    const quoters = calls.filter((c) => c.functionName === "quoteExactInputSingle");
    expect(quoters.length).toBeGreaterThan(0);
    expect(quoters.every((c) => c.heavy === true)).toBe(true);
    const light = calls.filter((c) => c.functionName !== "quoteExactInputSingle");
    expect(light.map((c) => c.functionName)).toEqual(expect.arrayContaining(["getReserves", "get_dy"]));
    expect(light.every((c) => c.heavy === undefined)).toBe(true);
  });
});

describe("transmuter legs", () => {
  const TRANSMUTER = "0x0392A2F5Ac47388945D8c84212469F545fAE52B2" as Address;
  const USDC_E = "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0" as Address;
  const LEGACY = "0xDDAfbb505ad214D7b80b1f830fcCc89B60fb7A83" as Address;
  const amountIn = 5_000_000n;

  beforeEach(() => {
    quoteMany.mockReset();
    existingPools.mockReset();
    existingPools.mockResolvedValue(idx({ sushi: () => false, v4: () => false }));
  });

  const quote = (tokenIn: Address, tokenOut: Address) => quoteLegs(100, [{ tokenIn, tokenOut, amountIn }], 100n);
  const transmuterCalls = () =>
    (quoteMany.mock.calls[0][1] as QuoteCall[]).filter((c) => hasFn(c, "balanceOf") || hasFn(c, "minterAllowance"));

  test("withdraw (USDC.e -> USDC) quotes 1:1 while the transmuter holds enough legacy USDC", async () => {
    answerWith((c) => (hasFn(c, "balanceOf") ? amountIn : undefined));
    const [best] = await quote(USDC_E, LEGACY);
    expect(best).toMatchObject({
      venue: "transmuter",
      pool: TRANSMUTER,
      fee: 0,
      amountIn,
      amountOut: amountIn,
      gasUnits: TRANSMUTER_GAS_UNITS,
    });
    const [call] = transmuterCalls();
    expect([call.address, call.args]).toEqual([LEGACY, [TRANSMUTER]]);
  });

  test("deposit (USDC -> USDC.e) quotes 1:1 within the transmuter's minter allowance", async () => {
    answerWith((c) => (hasFn(c, "minterAllowance") ? amountIn : undefined));
    const [best] = await quote(LEGACY, USDC_E);
    expect(best).toMatchObject({ venue: "transmuter", pool: TRANSMUTER, amountOut: amountIn });
    const [call] = transmuterCalls();
    expect([call.address, call.args]).toEqual([USDC_E, [TRANSMUTER]]);
  });

  test("drops the quote when the transmuter can't cover the amount", async () => {
    answerWith((c) => (hasFn(c, "balanceOf") || hasFn(c, "minterAllowance") ? amountIn - 1n : undefined));
    expect((await quote(USDC_E, LEGACY))[0]?.venue).not.toBe("transmuter");
    expect((await quote(LEGACY, USDC_E))[0]?.venue).not.toBe("transmuter");
  });

  test("offers no transmuter leg for other pairs", async () => {
    answerWith(() => undefined);
    await quote(USDC_E, "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d" as Address);
    expect(transmuterCalls()).toHaveLength(0);
  });
});
