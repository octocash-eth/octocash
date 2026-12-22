// @vitest-environment node
import { WALLET } from "test/test-helpers";
import { arbitrum, base, gnosis, linea, mainnet, optimism, polygon, unichain } from "viem/chains";
import { beforeEach, describe, expect, test, vi } from "vitest";

const node = vi.hoisted(() => ({ getBlock: vi.fn(), getBlockNumber: vi.fn(), getTransactionCount: vi.fn() }));
vi.mock("./public-client", () => ({
  getPublicClient: () => node,
  retryOnRateLimit: <T>(fn: () => Promise<T>) => fn(),
}));

import { assertBlockFinal, assertNonceFinal, finalBlock, NotFinalError } from "./finality";

beforeEach(() => {
  node.getBlock.mockReset().mockResolvedValue({ number: 900n });
  node.getBlockNumber.mockReset().mockResolvedValue(1000n);
  node.getTransactionCount.mockReset().mockResolvedValue(6);
});

describe("which block counts for good", () => {
  test.each([
    [mainnet.id, "safe"],
    [gnosis.id, "safe"],
    [polygon.id, "finalized"],
  ])("chain %i: the validators decide, with the tag %s", async (chainId, blockTag) => {
    expect(await finalBlock(chainId)).toBe(900n);
    expect(node.getBlock).toHaveBeenCalledWith({ blockTag });
  });

  test.each([
    [optimism.id, 990n],
    [base.id, 990n],
    [linea.id, 990n],
    [unichain.id, 980n],
    [arbitrum.id, 920n],
  ])("chain %i, with one sequencer: some seconds of blocks, up to %i", async (chainId, expected) => {
    expect(await finalBlock(chainId)).toBe(expected);
    expect(node.getBlock).not.toHaveBeenCalled();
  });

  test("a node without the tag: many more blocks", async () => {
    node.getBlock.mockRejectedValue(new Error("unknown block tag"));
    expect(await finalBlock(mainnet.id)).toBe(744n);
  });

  test("a node that doesn't answer: an error, not a guess", async () => {
    node.getBlockNumber.mockRejectedValue(new Error("down"));
    await expect(finalBlock(base.id)).rejects.toThrow("down");
  });
});

test("a conclusion holds from its block on, and before that the error says which network to wait for", async () => {
  await expect(assertBlockFinal(base.id, 990n)).resolves.toBeUndefined();
  await expect(assertBlockFinal(base.id, 991n)).rejects.toEqual(expect.objectContaining({ chainId: base.id }));
  await expect(assertBlockFinal(base.id, 991n)).rejects.toBeInstanceOf(NotFinalError);
});

test("a nonce is used for good when it was in the final block already", async () => {
  await expect(assertNonceFinal(base.id, WALLET, 5)).resolves.toBeUndefined();
  expect(node.getTransactionCount).toHaveBeenCalledWith({ address: WALLET, blockNumber: 990n });
  await expect(assertNonceFinal(base.id, WALLET, 6)).rejects.toBeInstanceOf(NotFinalError);
});
