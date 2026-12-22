// @vitest-environment node
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const readContract = vi.fn();
vi.mock("../public-client", () => ({ getPublicClient: () => ({ readContract, getBlockNumber: async () => 1n }) }));
vi.mock("./search", () => ({ findBestRoute: vi.fn() }));

import { PINNED_SETTLER, SETTLER_REGISTRY } from "~/data/settler";
import { getOwnQuote, SettlerUnavailableError } from "./own-quote";
import { findBestRoute } from "./search";
import { __resetSettlerGuard, getLiveSettler, invalidateLiveSettler } from "./settler-guard";

const BASE = 8453;

describe("getLiveSettler", () => {
  beforeEach(() => {
    readContract.mockReset();
    __resetSettlerGuard();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  test("returns the pinned address when the registry agrees", async () => {
    readContract.mockResolvedValue(PINNED_SETTLER[BASE]);
    expect(await getLiveSettler(BASE)).toBe(PINNED_SETTLER[BASE]);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: SETTLER_REGISTRY, functionName: "ownerOf", args: [2n] }),
    );
  });

  test("agrees regardless of address casing", async () => {
    readContract.mockResolvedValue(PINNED_SETTLER[BASE].toLowerCase());
    expect(await getLiveSettler(BASE)).toBe(PINNED_SETTLER[BASE]);
  });

  test("returns null on mismatch", async () => {
    readContract.mockResolvedValue("0x0000000000000000000000000000000000000001");
    expect(await getLiveSettler(BASE)).toBeNull();
  });

  test("returns null when ownerOf reverts (paused) and does not cache the failure", async () => {
    readContract.mockRejectedValueOnce(new Error("reverted"));
    expect(await getLiveSettler(BASE)).toBeNull();
    readContract.mockResolvedValue(PINNED_SETTLER[BASE]);
    expect(await getLiveSettler(BASE)).toBe(PINNED_SETTLER[BASE]);
  });

  test.each([
    ["undefined", undefined],
    ["an object", { result: "0x0000000000000000000000000000000000000001" }],
    ["a number", 42],
    ["a short hex string", "0x1234"],
  ])(
    "a malformed registry result (%s) fails closed, without an unhandled rejection, and isn't cached",
    async (_, bad) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        readContract.mockResolvedValueOnce(bad);
        const [a, b] = await Promise.all([getLiveSettler(BASE), getLiveSettler(BASE)]);
        expect(a).toBeNull();
        expect(b).toBeNull();
        expect(readContract).toHaveBeenCalledTimes(1);
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);

        readContract.mockResolvedValue(PINNED_SETTLER[BASE]);
        expect(await getLiveSettler(BASE)).toBe(PINNED_SETTLER[BASE]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
  );

  test("a malformed registry result turns own routes off: the own quote fails as unavailable and never searches", async () => {
    readContract.mockResolvedValue({ not: "an address" });
    const input = {
      token: "0x00000000000000000000000000000000000000a1" as const,
      amount: 1000n,
      chainId: BASE,
      walletAddress: "0x00000000000000000000000000000000000000aa" as const,
      symbol: "A",
      decimals: 18,
    };
    const target = { ...input, token: "0x00000000000000000000000000000000000000b1" as const, symbol: "B" };
    await expect(getOwnQuote(input, target, { maxFeePerGas: 1n })).rejects.toBeInstanceOf(SettlerUnavailableError);
    expect(findBestRoute).not.toHaveBeenCalled();
  });

  test("returns null without a call for chains with no pinned settler", async () => {
    expect(await getLiveSettler(100)).toBeNull();
    expect(readContract).not.toHaveBeenCalled();
  });

  test("caches for 60s and can be invalidated", async () => {
    readContract.mockResolvedValue(PINNED_SETTLER[BASE]);
    await getLiveSettler(BASE);
    vi.setSystemTime(Date.now() + 59_000);
    await getLiveSettler(BASE);
    expect(readContract).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 2_000);
    await getLiveSettler(BASE);
    expect(readContract).toHaveBeenCalledTimes(2);
    invalidateLiveSettler(BASE);
    await getLiveSettler(BASE);
    expect(readContract).toHaveBeenCalledTimes(3);
  });

  test("concurrent lookups share one registry read", async () => {
    readContract.mockResolvedValue(PINNED_SETTLER[BASE]);
    const all = await Promise.all([getLiveSettler(BASE), getLiveSettler(BASE), getLiveSettler(BASE)]);
    expect(all).toEqual([PINNED_SETTLER[BASE], PINNED_SETTLER[BASE], PINNED_SETTLER[BASE]]);
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  test("an invalidation during a lookup is not overwritten by it", async () => {
    let answer: (v: string) => void = () => {};
    readContract.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const pending = getLiveSettler(BASE);
    invalidateLiveSettler(BASE);
    answer(PINNED_SETTLER[BASE]);
    await pending;
    readContract.mockResolvedValue(PINNED_SETTLER[BASE]);
    await getLiveSettler(BASE);
    expect(readContract).toHaveBeenCalledTimes(2);
  });
});
