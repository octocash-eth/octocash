import { type Address, type Hex, numberToHex, zeroAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { findNativeTransfers, findTokenTransfers } from "./find-transfer";

const node = vi.hoisted(() => ({
  tip: 50_000n,
  getBlock: vi.fn(),
  getLogs: vi.fn(),
  getTransactionCount: vi.fn(),
  otherCount: vi.fn(),
  getTransaction: vi.fn(),
  getTransactionReceipt: vi.fn(),
}));
vi.mock("./public-client", () => ({
  // With a transport of its own it is another node.
  getPublicClient: (_chainId: number, transport?: unknown) => ({
    ...node,
    ...(transport ? { getTransactionCount: node.otherCount } : {}),
    getBlockNumber: async () => node.tip,
  }),
  retryOnRateLimit: (call: () => unknown) => call(),
}));

const YOU: Address = "0x1111111111111111111111111111111111111111";
const SHOP: Address = "0x2222222222222222222222222222222222222222";
const TOKEN: Address = "0x3333333333333333333333333333333333333333";
const hash = (n: number): Hex => numberToHex(n, { size: 32 });
/** A block each second, the last one now. */
const NOW = Date.UTC(2026, 11, 22);
const timeOf = (block: bigint) => NOW - Number(node.tip - block) * 1000;
type Sent = { block: bigint; hash: Hex; to: Address; value: bigint; input: Hex };
let sent: Sent[];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.resetAllMocks();
  sent = [];
  node.getBlock.mockImplementation(async ({ blockNumber }: { blockNumber: bigint }) => ({
    timestamp: BigInt(timeOf(blockNumber) / 1000),
    transactions: sent.filter(({ block }) => block === blockNumber).map((tx) => ({ ...tx, from: YOU })),
  }));
  node.getTransactionCount.mockImplementation(
    async ({ blockNumber }: { blockNumber: bigint }) => sent.filter(({ block }) => block <= blockNumber).length,
  );
  node.getTransactionReceipt.mockResolvedValue({ status: "success" });
  node.getLogs.mockResolvedValue([]);
});

describe("a token", () => {
  const log = (n: number, value: bigint, blockNumber = 40_000n) => ({
    transactionHash: hash(n),
    blockNumber,
    args: { value },
  });
  const find = (chainId = 1) =>
    findTokenTransfers({ chainId, token: TOKEN, amount: 100n, from: YOU, since: timeOf(30_000n) });

  test("the whole amount, in parts, or next to a fee; not another amount", async () => {
    node.getLogs.mockResolvedValue([log(1, 100n), log(2, 60n), log(2, 40n), log(3, 100n), log(3, 1n), log(4, 99n)]);
    expect((await find()).map((one) => one.hash)).toEqual([hash(1), hash(2), hash(3)]);
    expect(node.getLogs.mock.calls[0][0]).toMatchObject({ fromBlock: 30_000n, toBlock: 50_000n });
  });

  test("a node that gives fewer blocks at once is asked in parts, without a gap", async () => {
    node.getLogs.mockImplementation(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      if (toBlock - fromBlock > 10_000n) throw new Error("range over 10000 blocks");
      return fromBlock <= 40_000n && toBlock >= 40_000n ? [log(1, 100n)] : [];
    });
    expect(await find(137)).toEqual([{ hash: hash(1), blockNumber: 40_000n }]);
    const parts = node.getLogs.mock.calls.slice(1).map(([{ fromBlock, toBlock }]) => [fromBlock, toBlock]);
    for (const [index, [from]] of parts.entries()) expect(from).toBe(index === 0 ? 30_000n : parts[index - 1][1] + 1n);
    expect(parts.at(-1)?.[1]).toBe(50_000n);
  });

  test("a node that is down is no answer", async () => {
    node.getLogs.mockRejectedValue(new Error("down"));
    await expect(find()).rejects.toThrow("down");
  });
});

describe("a native coin", () => {
  const find = (chainId = 1, isSmart = false, since = timeOf(30_000n)) =>
    findNativeTransfers({ chainId, amount: 100n, from: YOU, since }, isSmart, () => true);
  const tx = (n: number, block: bigint, value: bigint, more: Partial<Sent> = {}): Sent => ({
    block,
    hash: hash(n),
    to: SHOP,
    value,
    input: "0x",
    ...more,
  });

  test("what the wallet sent itself since then, and what it sent as a call to itself", async () => {
    const calls = numberToHex(100n, { size: 32 });
    sent = [
      tx(1, 20_000n, 100n),
      tx(2, 35_000n, 7n),
      tx(3, 36_000n, 100n),
      tx(4, 37_000n, 0n, { to: YOU, input: calls }),
    ];
    expect((await find()).map((one) => one.hash)).toEqual([hash(3), hash(4)]);
  });

  test("one that failed moved nothing", async () => {
    sent = [tx(1, 35_000n, 100n)];
    node.getTransactionReceipt.mockResolvedValue({ status: "reverted" });
    expect(await find()).toEqual([]);
  });

  test("what a smart wallet did, when it worked", async () => {
    node.getLogs.mockResolvedValue([
      { transactionHash: hash(1), blockNumber: 31_000n, args: { success: false } },
      { transactionHash: hash(2), blockNumber: 32_000n, args: { success: true } },
    ]);
    node.getTransaction.mockResolvedValue({ to: SHOP, value: 0n, input: numberToHex(100n, { size: 32 }) });
    expect((await find(1, true)).map((one) => one.hash)).toEqual([hash(2)]);
  });

  test("Linea: our own node says 0 for older blocks, so another one is asked", async () => {
    sent = [tx(1, 35_000n, 100n)];
    // Each is only right for its own part.
    const right = node.getTransactionCount.getMockImplementation() as (query: {
      blockNumber: bigint;
    }) => Promise<number>;
    node.getTransactionCount.mockImplementation(async (query) => (query.blockNumber > 49_000n ? right(query) : 0));
    node.otherCount.mockImplementation(async (query) => {
      if (query.blockNumber > 49_990n) throw new Error("no available upstreams");
      return right(query);
    });
    expect(await find(59144)).toEqual([{ hash: hash(1), blockNumber: 35_000n }]);

    node.otherCount.mockRejectedValue(new Error("down"));
    await expect(find(59144)).rejects.toThrow("down");
  });
});

test("nothing was mined since then", async () => {
  const query = { chainId: 1, token: zeroAddress, amount: 1n, from: YOU, since: NOW + 60_000 };
  expect(await findTokenTransfers(query)).toEqual([]);
});
