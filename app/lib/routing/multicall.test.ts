// @vitest-environment node
import { type Abi, HttpRequestError, InternalRpcError, RpcRequestError, TimeoutError } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";

const multicall = vi.fn();
const client = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../public-client", () => ({ getPublicClient: () => client.current }));

import { fakeMulticallClient } from "../../../test/fake-multicall3";
import {
  __quoteCacheBlockCount,
  __resetQuoteCache,
  HEAVY_QUOTE_BATCH_SIZE,
  QUOTE_BATCH_SIZE,
  quoteMany,
} from "./multicall";
import type { QuoteCall } from "./types";

const abi = [
  {
    type: "function",
    name: "f",
    stateMutability: "view",
    inputs: [{ type: "uint256" }],
    outputs: [{ type: "uint256" }],
  },
] as const satisfies Abi;
const fake = fakeMulticallClient((batch) => multicall(batch), [abi]);
client.current = fake;
const makeCalls = (n: number, offset = 0): QuoteCall[] =>
  Array.from({ length: n }, (_, i) => ({
    address: "0x0000000000000000000000000000000000000001",
    abi,
    functionName: "f",
    args: [BigInt(i + offset)],
  }));
const okAll = ({ contracts }: { contracts: unknown[] }) =>
  contracts.map((_, i) => ({ status: "success", result: BigInt(i) }));

describe("quoteMany", () => {
  beforeEach(() => {
    multicall.mockReset();
    fake.request.mockClear();
    __resetQuoteCache();
    vi.spyOn(console, "debug").mockImplementation(() => {});
  });

  test("splits into chunks of 50", async () => {
    multicall.mockImplementation(async (a) => okAll(a));
    const res = await quoteMany(1, makeCalls(120), 100n);
    expect(QUOTE_BATCH_SIZE).toBe(50);
    expect(multicall).toHaveBeenCalledTimes(3);
    expect(multicall.mock.calls[0][0]).toMatchObject({ blockNumber: 100n });
    expect(res).toHaveLength(120);
    expect(res.every((r) => r.ok)).toBe(true);
  });

  test("halves a chunk that fails as a whole", async () => {
    multicall.mockRejectedValueOnce(new Error("gas cap"));
    multicall.mockImplementation(async (a) => okAll(a));
    const res = await quoteMany(1, makeCalls(4), 100n);
    expect(res.every((r) => r.ok)).toBe(true);
    expect(multicall).toHaveBeenCalledTimes(3);
    expect(multicall.mock.calls.slice(1).map((c) => c[0].contracts.length)).toEqual([2, 2]);
  });

  test("does not retry a chunk whose calls all revert", async () => {
    const failure = { status: "failure", error: new Error("revert") };
    multicall.mockResolvedValue([failure, failure, failure, failure]);
    const res = await quoteMany(1, makeCalls(4), 100n);
    expect(res.every((r) => !r.ok)).toBe(true);
    expect(multicall).toHaveBeenCalledTimes(1);
  });

  test("halves when the multicall call itself throws, single failing call is not ok", async () => {
    multicall.mockRejectedValue(new Error("boom"));
    const res = await quoteMany(1, makeCalls(3), 100n);
    expect(res).toEqual([{ ok: false }, { ok: false }, { ok: false }]);
  });

  test("serves repeated calls at the same block from cache", async () => {
    multicall.mockImplementation(async (a) => okAll(a));
    await quoteMany(1, makeCalls(5), 100n);
    multicall.mockClear();
    const res = await quoteMany(1, makeCalls(5), 100n);
    expect(multicall).not.toHaveBeenCalled();
    expect(res.every((r) => r.ok)).toBe(true);
    await quoteMany(1, makeCalls(5), 101n);
    expect(multicall).toHaveBeenCalledTimes(1);
  });

  test("evicts cache entries for old blocks", async () => {
    multicall.mockImplementation(async (a) => okAll(a));
    for (let b = 100n; b < 110n; b++) await quoteMany(1, makeCalls(2), b);
    expect(__quoteCacheBlockCount()).toBe(3);
    multicall.mockClear();
    await quoteMany(1, makeCalls(2), 100n);
    expect(multicall).toHaveBeenCalledTimes(1);
    await quoteMany(1, makeCalls(2), 109n);
    expect(multicall).toHaveBeenCalledTimes(1);
  });

  test("returns not-ok for a call whose args cannot be encoded", async () => {
    multicall.mockImplementation(async (a) => okAll(a));
    const bad: QuoteCall = { ...makeCalls(1)[0], args: ["nope"] };
    const res = await quoteMany(1, [bad, ...makeCalls(1)], 100n);
    expect(res[0]).toEqual({ ok: false });
    expect(res[1].ok).toBe(true);
  });

  describe("RPC retries", () => {
    const outOfGas = () =>
      new InternalRpcError(
        new RpcRequestError({ body: {}, error: { code: -32603, message: "EVM error OutOfGas" }, url: "http://node" }),
      );

    test("a node error is not resent as is: the chunk is split right away", async () => {
      multicall.mockRejectedValueOnce(outOfGas());
      multicall.mockImplementation(async (a) => okAll(a));
      const res = await quoteMany(1, makeCalls(4), 100n);
      expect(res.every((r) => r.ok)).toBe(true);
      expect(multicall.mock.calls.map((c) => c[0].contracts.length)).toEqual([4, 2, 2]);
      expect(fake.request.mock.calls.every((c) => c[1]?.retryCount === 0)).toBe(true);
    });

    test("a transport failure is resent with the transport's retries", async () => {
      multicall.mockRejectedValueOnce(new HttpRequestError({ url: "http://node", status: 429 }));
      multicall.mockImplementation(async (a) => okAll(a));
      const res = await quoteMany(1, makeCalls(4), 100n);
      expect(res.every((r) => r.ok)).toBe(true);
      expect(multicall.mock.calls.map((c) => c[0].contracts.length)).toEqual([4, 4]);
      expect(fake.request.mock.calls.map((c) => c[1])).toEqual([{ retryCount: 0 }, undefined]);
    });

    test("a transport failure that outlasts the retries fails the chunk without halving it", async () => {
      multicall.mockRejectedValue(new HttpRequestError({ url: "http://node", status: 429 }));
      const res = await quoteMany(1, makeCalls(4), 100n);
      expect(res).toEqual([{ ok: false }, { ok: false }, { ok: false }, { ok: false }]);
      // One try without retries, one with the transport's retries; never a half-chunk.
      expect(multicall.mock.calls.map((c) => c[0].contracts.length)).toEqual([4, 4]);
      expect(fake.request.mock.calls.map((c) => c[1])).toEqual([{ retryCount: 0 }, undefined]);
      expect(console.debug).toHaveBeenCalled();
    });

    test("a heavy chunk failing in transport is not halved either", async () => {
      multicall.mockRejectedValue(new HttpRequestError({ url: "http://node", status: 503 }));
      const res = await quoteMany(
        1,
        makeCalls(4).map((c) => ({ ...c, heavy: true as const })),
        100n,
      );
      expect(res.every((r) => !r.ok)).toBe(true);
      expect(multicall.mock.calls.map((c) => c[0].contracts.length)).toEqual([4, 4]);
    });
    describe("timeouts", () => {
      const timeout = () => new TimeoutError({ body: {}, url: "http://node" });

      test("a heavy chunk that times out is split at once (node compute time), without transport retries", async () => {
        multicall.mockRejectedValueOnce(timeout());
        multicall.mockImplementation(async (a) => okAll(a));
        const res = await quoteMany(
          1,
          makeCalls(4).map((c) => ({ ...c, heavy: true as const })),
          100n,
        );
        expect(res.every((r) => r.ok)).toBe(true);
        expect(multicall.mock.calls.map((c) => c[0].contracts.length)).toEqual([4, 2, 2]);
        expect(fake.request.mock.calls.every((c) => c[1]?.retryCount === 0)).toBe(true);
      });

      test("a single heavy call that times out fails without a resend", async () => {
        multicall.mockRejectedValue(timeout());
        const res = await quoteMany(1, [{ ...makeCalls(1)[0], heavy: true as const }], 100n);
        expect(res).toEqual([{ ok: false }]);
        expect(multicall).toHaveBeenCalledTimes(1);
      });

      test("a light chunk that times out keeps the transport retry and is not halved", async () => {
        multicall.mockRejectedValue(timeout());
        const res = await quoteMany(1, makeCalls(4), 100n);
        expect(res.every((r) => !r.ok)).toBe(true);
        expect(multicall.mock.calls.map((c) => c[0].contracts.length)).toEqual([4, 4]);
        expect(fake.request.mock.calls.map((c) => c[1])).toEqual([{ retryCount: 0 }, undefined]);
      });
    });
  });

  describe("coalescing concurrent callers", () => {
    test("two concurrent calls in one tick for the same chain and block share one multicall", async () => {
      multicall.mockImplementation(async (a) => okAll(a));
      const [a, b] = await Promise.all([quoteMany(1, makeCalls(3), 100n), quoteMany(1, makeCalls(4, 10), 100n)]);
      expect(multicall).toHaveBeenCalledTimes(1);
      expect(multicall.mock.calls[0][0].contracts).toHaveLength(7);
      expect(a.map((r) => (r as { result: bigint }).result)).toEqual([0n, 1n, 2n]);
      expect(b.map((r) => (r as { result: bigint }).result)).toEqual([3n, 4n, 5n, 6n]);
    });

    test("a call both callers need is sent once and answers both", async () => {
      multicall.mockImplementation(async (a) => okAll(a));
      const [a, b] = await Promise.all([quoteMany(1, makeCalls(2), 100n), quoteMany(1, makeCalls(2, 1), 100n)]);
      expect(multicall.mock.calls[0][0].contracts).toHaveLength(3);
      expect(a[1]).toEqual(b[0]);
    });

    test("different blocks or chains are not merged", async () => {
      multicall.mockImplementation(async (a) => okAll(a));
      await Promise.all([
        quoteMany(1, makeCalls(2), 100n),
        quoteMany(1, makeCalls(2), 101n),
        quoteMany(10, makeCalls(2), 100n),
      ]);
      expect(multicall).toHaveBeenCalledTimes(3);
    });

    test("merged calls still fill chunks of 50", async () => {
      multicall.mockImplementation(async (a) => okAll(a));
      await Promise.all([quoteMany(1, makeCalls(30), 100n), quoteMany(1, makeCalls(30, 100), 100n)]);
      expect(multicall.mock.calls.map((c) => c[0].contracts.length)).toEqual([50, 10]);
    });

    test("the batch is sent without waiting on setTimeout, which background tabs throttle", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        multicall.mockImplementation(async (a) => okAll(a));
        const [a, b] = await Promise.all([quoteMany(1, makeCalls(2), 100n), quoteMany(1, makeCalls(2, 10), 100n)]);
        expect(multicall).toHaveBeenCalledTimes(1);
        expect([...a, ...b].every((r) => r.ok)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    test("a call issued after the batch was sent goes in the next one", async () => {
      multicall.mockImplementation(async (a) => okAll(a));
      await quoteMany(1, makeCalls(2), 100n);
      await quoteMany(1, makeCalls(2, 10), 100n);
      expect(multicall).toHaveBeenCalledTimes(2);
    });
  });

  describe("heavy (tick-walking) quoter calls", () => {
    const heavy = (n: number, offset = 0): QuoteCall[] =>
      makeCalls(n, offset).map((c) => ({ ...c, heavy: true as const }));
    const failAll = ({ contracts }: { contracts: unknown[] }) =>
      contracts.map(() => ({ status: "failure", error: new Error("out of gas") }));

    test("a light chunk whose calls all revert is sent exactly once", async () => {
      multicall.mockImplementation(async (a) => failAll(a));
      const res = await quoteMany(1, makeCalls(4), 100n);
      expect(res.every((r) => !r.ok)).toBe(true);
      expect(multicall).toHaveBeenCalledTimes(1);
    });

    test("a heavy chunk whose calls all fail is retried in halves down to single calls", async () => {
      // The whole chunk starves (aggregate3 out of gas); each half then quotes on its own.
      multicall.mockImplementationOnce(async (a) => failAll(a));
      multicall.mockImplementation(async (a) => okAll(a));
      const res = await quoteMany(1, heavy(4), 100n);
      expect(res.every((r) => r.ok)).toBe(true);
      expect(multicall.mock.calls.map((c) => c[0].contracts.length)).toEqual([4, 2, 2]);
    });

    test("a heavy chunk that keeps failing recurses to single calls and stops there", async () => {
      multicall.mockImplementation(async (a) => failAll(a));
      const res = await quoteMany(1, heavy(4), 100n);
      expect(res).toEqual([{ ok: false }, { ok: false }, { ok: false }, { ok: false }]);
      // 4 -> 2 + 2 -> 1 + 1 + 1 + 1
      expect(multicall.mock.calls.map((c) => c[0].contracts.length)).toEqual([4, 2, 2, 1, 1, 1, 1]);
    });

    test("a heavy chunk with any success is not retried", async () => {
      multicall.mockImplementation(async ({ contracts }: { contracts: unknown[] }) =>
        contracts.map((_, i) => (i === 0 ? { status: "success", result: 1n } : { status: "failure" })),
      );
      await quoteMany(1, heavy(4), 100n);
      expect(multicall).toHaveBeenCalledTimes(1);
    });

    test("heavy and light calls never share a chunk; heavy chunks hold at most 16", async () => {
      multicall.mockImplementation(async (a) => okAll(a));
      const calls = [...makeCalls(3), ...heavy(20, 100), ...makeCalls(2, 200)];
      const res = await quoteMany(1, calls, 100n);
      expect(HEAVY_QUOTE_BATCH_SIZE).toBe(16);
      expect(res.every((r) => r.ok)).toBe(true);
      const chunks = multicall.mock.calls.map((c) => c[0].contracts as { args: [bigint] }[]);
      const kinds = chunks.map((chunk) => new Set(chunk.map((c) => c.args[0] >= 100n && c.args[0] < 200n)));
      expect(kinds.every((k) => k.size === 1)).toBe(true);
      expect(chunks.map((c) => c.length).sort((a, b) => a - b)).toEqual([4, 5, 16]);
    });

    test("a starved heavy chunk does not take light quotes down with it", async () => {
      multicall.mockImplementation(async ({ contracts }: { contracts: { args: [bigint] }[] }) =>
        contracts.map((c) => (c.args[0] >= 100n ? { status: "failure" } : { status: "success", result: c.args[0] })),
      );
      const res = await quoteMany(1, [...makeCalls(2), ...heavy(2, 100)], 100n);
      expect(res.map((r) => r.ok)).toEqual([true, true, false, false]);
    });
  });
});
