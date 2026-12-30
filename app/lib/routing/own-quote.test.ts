// @vitest-environment node
import type { Address } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getOwnQuote, SettlerUnavailableError } from "./own-quote";
import { findBestRoute } from "./search";
import { getLiveSettler } from "./settler-guard";

const getBlockNumber = vi.fn();
vi.mock("../public-client", () => ({ getPublicClient: () => ({ getBlockNumber }) }));
vi.mock("./search", () => ({ findBestRoute: vi.fn() }));
vi.mock("./settler-guard", () => ({ getLiveSettler: vi.fn() }));

const W = "0x00000000000000000000000000000000000000aa" as Address;
const A = "0x00000000000000000000000000000000000000a1" as Address;
const B = "0x00000000000000000000000000000000000000b1" as Address;
const input = { token: A, amount: 1000n, chainId: 8453, walletAddress: W, symbol: "A", decimals: 18 };
const target = { token: B, chainId: 1, walletAddress: W, symbol: "B", decimals: 6 };
const ctx = { maxFeePerGas: 7n };

describe("getOwnQuote", () => {
  beforeEach(() => {
    vi.mocked(findBestRoute).mockReset();
    vi.mocked(getLiveSettler).mockReset();
    getBlockNumber.mockReset().mockResolvedValue(99n);
  });

  it("nets the 0.2% fee and pins the block once", async () => {
    vi.mocked(getLiveSettler).mockResolvedValue(W);
    vi.mocked(findBestRoute).mockResolvedValue({ hops: [], amountOut: 1_000_000n, gasUnits: 300_000n } as never);
    const q = await getOwnQuote(input, target, ctx);
    expect(q?.output).toMatchObject({ amount: 998_000n, chainId: 8453, token: B, walletAddress: W });
    expect(q?.gasUnits).toBe(300_000n);
    expect(getBlockNumber).toHaveBeenCalledTimes(1);
    expect(vi.mocked(findBestRoute).mock.calls[0][1]).toEqual({ maxFeePerGas: 7n, blockNumber: 99n });
  });

  it("keeps the full last hop output if the fee was taken before a swap", async () => {
    vi.mocked(getLiveSettler).mockResolvedValue(W);
    vi.mocked(findBestRoute).mockResolvedValue({
      hops: [{ feeBeforeSwap: true }],
      amountOut: 998_000n,
      gasUnits: 1n,
    } as never);
    expect((await getOwnQuote(input, target, ctx))?.output.amount).toBe(998_000n);
  });

  it("returns null on unsupported chains", async () => {
    vi.mocked(getLiveSettler).mockResolvedValue(W);
    vi.mocked(findBestRoute).mockResolvedValue({ hops: [], amountOut: 1_000_000n, gasUnits: 1n } as never);
    expect(await getOwnQuote({ ...input, chainId: 100 }, target, ctx)).toBeNull();
    expect(getLiveSettler).not.toHaveBeenCalled();
    expect(getBlockNumber).not.toHaveBeenCalled();
    expect(findBestRoute).not.toHaveBeenCalled();
  });

  it("throws SettlerUnavailableError when the guard returns null, so callers can tell it from no route", async () => {
    vi.mocked(getLiveSettler).mockResolvedValue(null);
    await expect(getOwnQuote(input, target, ctx)).rejects.toBeInstanceOf(SettlerUnavailableError);
    await expect(getOwnQuote(input, target, ctx)).rejects.toMatchObject({ name: "SettlerUnavailableError" });
    expect(findBestRoute).not.toHaveBeenCalled();
  });

  it("returns null when no route is found", async () => {
    vi.mocked(getLiveSettler).mockResolvedValue(W);
    vi.mocked(findBestRoute).mockResolvedValue(null);
    expect(await getOwnQuote(input, target, ctx)).toBeNull();
  });
});
