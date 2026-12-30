// @vitest-environment node
import { type Address, zeroAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { QuotedHop } from "./types";

const quoteLegs = vi.fn();
vi.mock("./quote-legs", () => ({ quoteLegs: (...a: unknown[]) => quoteLegs(...a) }));

import { __resetPriceProbeCache, findBestRoute, isStableOrMajor, SETTLER_OVERHEAD_GAS } from "./search";

const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7" as Address;
const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F" as Address;
const EXOTIC = "0x00000000000000000000000000000000000000e1" as Address;
const EXOTIC2 = "0x00000000000000000000000000000000000000e2" as Address;

interface Leg {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
}
type Pricer = (leg: Leg) => { out: bigint; gas?: bigint } | null;

/** Answers every leg through `price`; returns the calls seen per round. */
function market(price: Pricer) {
  quoteLegs.mockImplementation(async (_c: number, legs: Leg[]) =>
    legs.map((l): QuotedHop | null => {
      const p = price(l);
      return p ? { venue: "uniswap-v3", fee: 500, ...l, amountOut: p.out, gasUnits: p.gas ?? 100_000n } : null;
    }),
  );
}
const is = (l: Leg, a: Address, b: Address) => l.tokenIn === a && l.tokenOut === b;
const ctx = { maxFeePerGas: 0n, blockNumber: 100n };
const req = (tokenIn: Address, tokenOut: Address, amountIn = 1_000_000n) => ({
  chainId: 1,
  tokenIn,
  tokenOut,
  amountIn,
});

beforeEach(() => {
  quoteLegs.mockReset();
  __resetPriceProbeCache();
});

describe("isStableOrMajor", () => {
  test("is true for base tokens and native, false otherwise", () => {
    expect(isStableOrMajor(1, USDC)).toBe(true);
    expect(isStableOrMajor(1, zeroAddress)).toBe(true);
    expect(isStableOrMajor(1, EXOTIC)).toBe(false);
  });
});

describe("findBestRoute", () => {
  test("quotes the USDC sell net of the fee while pulling the full input", async () => {
    market((l) => (is(l, USDC, WETH) ? { out: l.amountIn * 2n } : null));
    const r = await findBestRoute(req(USDC, WETH, 1_000_123n), ctx);
    expect(r).toMatchObject({
      amountIn: 1_000_123n,
      amountOut: 1_996_246n,
      hops: [{ amountIn: 998_123n, feeBeforeSwap: true }],
    });
  });

  test("a previously charged USDC balance sells in full", async () => {
    market((l) => (is(l, USDC, WETH) ? { out: l.amountIn * 2n } : null));
    const route = await findBestRoute(req(USDC, WETH), { ...ctx, feeExempt: true });
    expect(route).toMatchObject({ feeExempt: true, amountOut: 2_000_000n, hops: [{ amountIn: 1_000_000n }] });
    expect(route?.hops[0].feeBeforeSwap).toBeUndefined();
  });

  test("ranks a USDC intermediate against the direct route after fees on both", async () => {
    let direct = 1_000_000n;
    market((l) => {
      if (is(l, WETH, DAI)) return { out: direct };
      if (is(l, WETH, USDC)) return { out: 1_000_000n };
      if (is(l, USDC, DAI)) return { out: l.amountIn + 100n };
      return null;
    });
    const via = await findBestRoute(req(WETH, DAI), ctx);
    expect(via?.hops).toHaveLength(2);
    expect(via?.hops[0].feeBeforeSwap).toBeUndefined();
    expect(via?.hops[1]).toMatchObject({ amountIn: 998_000n, amountOut: 998_100n, feeBeforeSwap: true });
    direct = 1_001_000n;
    expect((await findBestRoute(req(WETH, DAI), ctx))?.hops).toHaveLength(1);
  });

  test("returns the direct route when it nets more than a 2-hop one", async () => {
    market((l) => {
      if (is(l, USDC, USDT)) return { out: 990_000n };
      if (is(l, USDC, WETH)) return { out: 500n };
      if (is(l, WETH, USDT)) return { out: 980_000n };
      return null;
    });
    const r = await findBestRoute(req(USDC, USDT), ctx);
    expect(r?.hops).toHaveLength(1);
    expect(r?.amountOut).toBe(990_000n);
    expect(r?.gasUnits).toBe(100_000n + SETTLER_OVERHEAD_GAS);
  });

  test("prefers a 2-hop route when its extra output beats its extra gas", async () => {
    quoteLegs.mockImplementation(async (_c: number, legs: Leg[]) =>
      legs.map((l): QuotedHop | null => {
        const out = is(l, USDC, USDT)
          ? 900_000n
          : is(l, USDC, WETH)
            ? 500n
            : is(l, WETH, USDT)
              ? l.amountIn === 10n ** 16n
                ? 10_000n
                : 990_000n
              : null;
        return out === null ? null : { venue: "uniswap-v3", fee: 500, ...l, amountOut: out, gasUnits: 100_000n };
      }),
    );
    // extra hop costs 100_000 * 1e9 * 10_000 / 1e16 = 100 units < 90_000 extra output
    const r = await findBestRoute(req(USDC, USDT), { maxFeePerGas: 10n ** 9n, blockNumber: 100n });
    expect(r?.hops).toHaveLength(2);
    expect(r?.amountOut).toBe(990_000n);
  });

  test("prefers the direct route when the 2-hop's extra output is eaten by gas", async () => {
    quoteLegs.mockImplementation(async (_c: number, legs: Leg[]) =>
      legs.map((l): QuotedHop | null => {
        const out = is(l, USDC, USDT)
          ? 990_000n
          : is(l, USDC, WETH)
            ? 500n
            : is(l, WETH, USDT)
              ? l.amountIn === 10n ** 16n
                ? 10_000_000_000n // 1e16 wei buys 1e10 units: gas is expensive
                : 995_000n
              : null;
        return out === null ? null : { venue: "uniswap-v3", fee: 500, ...l, amountOut: out, gasUnits: 100_000n };
      }),
    );
    const r = await findBestRoute(req(USDC, USDT), { maxFeePerGas: 10n ** 9n, blockNumber: 100n });
    // extra hop costs 100_000 * 1e9 * 1e10 / 1e16 = 100_000 units > 5_000 extra output
    expect(r?.hops).toHaveLength(1);
  });

  test("quotes the second hop with the first hop's output", async () => {
    market((l) => {
      if (is(l, USDC, WETH)) return { out: 777n };
      if (is(l, WETH, EXOTIC)) return { out: 5_000n };
      return null;
    });
    const r = await findBestRoute(req(USDC, EXOTIC), ctx);
    expect(r?.hops).toHaveLength(2);
    const second = quoteLegs.mock.calls.flatMap((c) => c[1] as Leg[]).find((l) => is(l, WETH, EXOTIC));
    expect(second?.amountIn).toBe(777n);
  });

  test("does not try 3 hops between stables", async () => {
    // USDC -> WETH -> DAI -> USDT is fully quotable, but no 1-2 hop route exists.
    market((l) => {
      if (is(l, USDC, WETH) || is(l, WETH, DAI) || is(l, DAI, USDT)) return { out: 500n };
      return null;
    });
    expect(await findBestRoute(req(USDC, USDT), ctx)).toBeNull();
    const requested = quoteLegs.mock.calls.flatMap((c) => c[1] as Leg[]);
    expect(requested.some((l) => is(l, WETH, DAI))).toBe(false);
  });

  test("tries 3 hops for an exotic token when 1-2 hops fail", async () => {
    market((l) => {
      if (is(l, EXOTIC, USDC)) return { out: 400n };
      if (is(l, USDC, WETH)) return { out: 300n };
      if (is(l, WETH, DAI)) return { out: 200n };
      return null;
    });
    const r = await findBestRoute(req(EXOTIC, DAI), ctx);
    expect(r?.hops.map((h) => h.tokenOut)).toEqual([USDC, WETH, DAI]);
    expect(quoteLegs).toHaveBeenCalledTimes(3);
  });

  test("skips 3 hops when a 2-hop route exists", async () => {
    market((l) => {
      if (is(l, EXOTIC, USDC)) return { out: 400n };
      if (is(l, USDC, DAI)) return { out: 390n };
      if (is(l, EXOTIC, WETH)) return { out: 1n };
      return null;
    });
    const r = await findBestRoute(req(EXOTIC, DAI), ctx);
    expect(r?.hops).toHaveLength(2);
    expect(quoteLegs).toHaveBeenCalledTimes(2);
  });

  test("returns null when no path completes", async () => {
    market(() => null);
    expect(await findBestRoute(req(EXOTIC, EXOTIC2), ctx)).toBeNull();
  });

  test("keeps the caller's native sentinel on the route while hops use wrapped native", async () => {
    market((l) => (is(l, WETH, USDC) ? { out: 123n } : null));
    const r = await findBestRoute(req(zeroAddress, USDC), ctx);
    expect(r?.tokenIn).toBe(zeroAddress);
    expect(r?.hops[0].tokenIn).toBe(WETH);
  });

  test("issues at most 3 quoteLegs rounds plus 1 price probe", async () => {
    quoteLegs.mockImplementation(async (_c: number, legs: Leg[]) =>
      legs.map((l): QuotedHop | null => {
        // Two 3-hop routes (via USDC and via USDT) both complete, so ranking needs the price probe.
        const out = is(l, EXOTIC, USDC)
          ? 400n
          : is(l, EXOTIC, USDT)
            ? 400n
            : is(l, USDC, WETH) || is(l, USDT, WETH)
              ? 300n
              : is(l, WETH, DAI)
                ? 200n
                : is(l, WETH, USDC) && l.amountIn === 10n ** 16n
                  ? 1n
                  : null;
        return out === null ? null : { venue: "uniswap-v3", fee: 500, ...l, amountOut: out, gasUnits: 1n };
      }),
    );
    const r = await findBestRoute(req(EXOTIC, DAI), { maxFeePerGas: 1n, blockNumber: 100n });
    expect(r).not.toBeNull();
    // The probe starts at the first round quoting 1e16 wei; everything before it is the main search.
    const probeStart = quoteLegs.mock.calls.findIndex((c) => (c[1] as Leg[]).some((l) => l.amountIn === 10n ** 16n));
    expect(probeStart).toBeGreaterThan(0);
    expect(probeStart).toBeLessThanOrEqual(3);
    expect(quoteLegs.mock.calls.length).toBeLessThanOrEqual(5);
  });

  test("caches the price probe per block and token", async () => {
    quoteLegs.mockImplementation(async (_c: number, legs: Leg[]) =>
      legs.map((l): QuotedHop | null => {
        const out = is(l, USDC, USDT) ? 900_000n : is(l, USDC, WETH) ? 5n : is(l, WETH, USDT) ? 990_000n : null;
        return out === null ? null : { venue: "uniswap-v3", fee: 500, ...l, amountOut: out, gasUnits: 1n };
      }),
    );
    const c = { maxFeePerGas: 1n, blockNumber: 100n };
    await findBestRoute(req(USDC, USDT), c);
    const first = quoteLegs.mock.calls.length;
    expect(quoteLegs.mock.calls.some((x) => (x[1] as Leg[]).some((l) => l.amountIn === 10n ** 16n))).toBe(true);
    await findBestRoute(req(USDC, USDT), c);
    const probeCalls = (n: number) =>
      quoteLegs.mock.calls.slice(0, n).filter((x) => (x[1] as Leg[]).some((l) => l.amountIn === 10n ** 16n)).length;
    expect(probeCalls(quoteLegs.mock.calls.length)).toBe(probeCalls(first));
  });

  test("evicts probe entries of old blocks and does not cache a probe for an already-evicted block", async () => {
    quoteLegs.mockImplementation(async (_c: number, legs: Leg[]) =>
      legs.map((l): QuotedHop | null => {
        const out = is(l, USDC, USDT) ? 900_000n : is(l, USDC, WETH) ? 5n : is(l, WETH, USDT) ? 990_000n : null;
        return out === null ? null : { venue: "uniswap-v3", fee: 500, ...l, amountOut: out, gasUnits: 1n };
      }),
    );
    const probes = () =>
      quoteLegs.mock.calls.filter((x) => (x[1] as Leg[]).some((l) => l.amountIn === 10n ** 16n)).length;
    const at = (blockNumber: bigint) => findBestRoute(req(USDC, USDT), { maxFeePerGas: 1n, blockNumber });
    for (const b of [100n, 101n, 102n, 103n]) await at(b);
    // Block 100 was evicted by 103: asking again must re-probe, and must not be cached afterwards.
    let before = probes();
    await at(100n);
    expect(probes()).toBeGreaterThan(before);
    before = probes();
    await at(100n);
    expect(probes()).toBeGreaterThan(before);
    // Recent blocks stay cached.
    before = probes();
    await at(103n);
    expect(probes()).toBe(before);
  });
});
