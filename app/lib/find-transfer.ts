import {
  type Address,
  erc20Abi,
  getAbiItem,
  type Hex,
  http,
  isAddressEqual,
  numberToHex,
  type PublicClient,
  parseAbiItem,
  type Transport,
  zeroAddress,
} from "viem";
import { entryPoint06Address, entryPoint07Address, entryPoint08Address } from "viem/account-abstraction";
import { linea } from "viem/chains";
import { getPublicClient, retryOnRateLimit } from "./public-client";

/**
 * Finds on the chain what left a wallet, or reached it, without knowing any hash. Everything here throws when the node
 * can't tell, so that nothing found means that nothing is there.
 */

const TRANSFER = getAbiItem({ abi: erc20Abi, name: "Transfer" });

/** What waits longer than this is dropped by every node. */
export const DROPPED_AFTER_MS = 7 * 86_400_000;

/** Nodes give fewer blocks at once on some networks: Polygon 10,000. */
const RANGES = [100_000n, 9_999n];
const AT_ONCE = 4;

/**
 * Of more transactions only the first ones are looked at: finding each takes many requests, and a wallet sends in the
 * order of its nonces, so what it was asked for comes before what it did later.
 */
const MAX_TRANSACTIONS = 25;

/**
 * Who tells how many transactions a wallet had sent at an older block, where our own node doesn't: for Linea, dRPC with
 * our key answers 0 about half the time, without an error, and its public address is right (measured in December 2026).
 * That one allows fewer requests, so it is only for this. It gets the newest blocks a bit later, and there ours is right.
 */
const HISTORY: Record<number, Transport> = { [linea.id]: http("https://linea.drpc.org") };
const RECENT_BLOCKS = 600n;
const historyClients = new Map<number, PublicClient>();

function getHistoryClient(chainId: number): PublicClient {
  const transport = HISTORY[chainId];
  if (!transport) return getPublicClient(chainId);
  const client = historyClients.get(chainId) ?? getPublicClient(chainId, transport);
  historyClients.set(chainId, client);
  return client;
}

/** What a smart wallet does goes through one of these, which names the wallet. */
const ENTRY_POINTS = [entryPoint06Address, entryPoint07Address, entryPoint08Address];
const OPERATION = parseAbiItem(
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
);

export interface FoundTransfer {
  hash: Hex;
  blockNumber: bigint;
}

export interface TransferQuery {
  chainId: number;
  token: Address;
  amount: bigint;
  /** Exactly one of these is the wallet that is looked at. */
  from?: Address;
  to?: Address;
  /** When it can first have been sent, in milliseconds. */
  since: number;
}

const firstBlocks = new Map<string, bigint>();

/** The first block from `time` on. Undefined when there is none yet. Remembered, because the page looks again and again. */
async function firstBlockSince(chainId: number, time: number): Promise<bigint | undefined> {
  const key = `${chainId}:${time}`;
  const known = firstBlocks.get(key);
  if (known !== undefined) return known;
  const block = await searchBlockSince(chainId, time);
  if (block !== undefined) firstBlocks.set(key, block);
  return block;
}

async function searchBlockSince(chainId: number, time: number): Promise<bigint | undefined> {
  const client = getPublicClient(chainId);
  const isSince = async (blockNumber: bigint) => {
    const { timestamp } = await retryOnRateLimit(() => client.getBlock({ blockNumber }));
    return Number(timestamp) * 1000 >= time;
  };
  let after = await client.getBlockNumber({ cacheTime: 0 });
  if (!(await isSince(after))) return undefined;
  let before = -1n;
  for (let back = 1_000n; after - back > 0n; back *= 4n) {
    if (!(await isSince(after - back))) {
      before = after - back;
      break;
    }
    after -= back;
  }
  while (after - before > 1n) {
    const middle = (after + before) / 2n;
    if (await isSince(middle)) after = middle;
    else before = middle;
  }
  return after;
}

/** The blocks in which something sent at `since` can be. */
async function windowOf(chainId: number, since: number): Promise<{ first: bigint; last: bigint } | undefined> {
  const first = await firstBlockSince(chainId, since);
  if (first === undefined) return undefined;
  const end =
    since + DROPPED_AFTER_MS < Date.now() ? await firstBlockSince(chainId, since + DROPPED_AFTER_MS) : undefined;
  return { first, last: end ?? (await getPublicClient(chainId).getBlockNumber({ cacheTime: 0 })) };
}

/** Asks for all blocks at once, and for smaller parts when the node doesn't give that many. */
async function inRanges<T>(
  first: bigint,
  last: bigint,
  read: (from: bigint, to: bigint) => Promise<T[]>,
): Promise<T[]> {
  let failure: unknown;
  for (const size of [last - first, ...RANGES.filter((range) => range < last - first)]) {
    const parts: [bigint, bigint][] = [];
    for (let from = first; from <= last; from += size + 1n) {
      parts.push([from, from + size < last ? from + size : last]);
    }
    try {
      const found: T[] = [];
      for (let at = 0; at < parts.length; at += AT_ONCE) {
        const some = await Promise.all(parts.slice(at, at + AT_ONCE).map(([from, to]) => read(from, to)));
        found.push(...some.flat());
      }
      return found;
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/**
 * The transactions that moved exactly this much of a token, oldest first. An exchange can take it in parts, and a smart
 * wallet can pay its fee with the same token: so all of it counts, one transfer, or all but one.
 */
export async function findTokenTransfers(query: TransferQuery): Promise<FoundTransfer[]> {
  const { chainId, token, amount, from, to, since } = query;
  const blocks = await windowOf(chainId, since);
  if (!blocks) return [];
  const args = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
  const logs = await inRanges(blocks.first, blocks.last, (fromBlock, toBlock) =>
    retryOnRateLimit(() =>
      getPublicClient(chainId).getLogs({ address: token, event: TRANSFER, args, fromBlock, toBlock, strict: true }),
    ),
  );
  const byHash = new Map<Hex, { blockNumber: bigint; values: bigint[] }>();
  for (const { transactionHash, blockNumber, args: transfer } of logs) {
    const { values } = byHash.get(transactionHash) ?? { values: [] };
    byHash.set(transactionHash, { blockNumber, values: [...values, transfer.value] });
  }
  return [...byHash]
    .filter(([, { values }]) => {
      const total = values.reduce((sum, value) => sum + value, 0n);
      return values.some((value) => value === amount || total - value === amount) || total === amount;
    })
    .map(([hash, { blockNumber }]) => ({ hash, blockNumber }))
    .sort((a, b) => Number(a.blockNumber - b.blockNumber));
}

interface OwnTransaction extends FoundTransfer {
  to: Address | null;
  value: bigint;
  input: Hex;
}

/** What a wallet with a key sent itself in that time, oldest first. */
async function findOwnTransactions(chainId: number, wallet: Address, since: number): Promise<OwnTransaction[]> {
  const client = getPublicClient(chainId);
  const blocks = await windowOf(chainId, since);
  if (!blocks) return [];
  const history = getHistoryClient(chainId);
  const tip = await client.getBlockNumber({ cacheTime: 0 });
  const countAt = (blockNumber: bigint) => {
    const node = tip - blockNumber < RECENT_BLOCKS ? client : history;
    return retryOnRateLimit(() => node.getTransactionCount({ address: wallet, blockNumber }));
  };

  const found: OwnTransaction[] = [];
  /** In the blocks after `low`, up to `high`. */
  const search = async (low: bigint, before: number, high: bigint, after: number): Promise<void> => {
    if (after <= before || found.length >= MAX_TRANSACTIONS) return;
    if (high - low > 1n) {
      const middle = (low + high) / 2n;
      const count = await countAt(middle);
      await search(low, before, middle, count);
      return search(middle, count, high, after);
    }
    const { transactions } = await retryOnRateLimit(() =>
      client.getBlock({ blockNumber: high, includeTransactions: true }),
    );
    const own = transactions.filter((tx) => isAddressEqual(tx.from, wallet));
    if (own.length < after - before) throw new Error(`Block ${high} doesn't show all transactions of the wallet`);
    for (const { hash, to, value, input } of own) {
      found.push({ hash, blockNumber: high, to: to ?? null, value: value ?? 0n, input });
    }
  };
  const low = blocks.first > 0n ? blocks.first - 1n : 0n;
  const [before, after] = await Promise.all([countAt(low), countAt(blocks.last)]);
  await search(low, before, blocks.last, after);
  return found;
}

/** What a smart wallet did in that time and what worked, oldest first. */
async function findOperations(chainId: number, wallet: Address, since: number): Promise<OwnTransaction[]> {
  const client = getPublicClient(chainId);
  const blocks = await windowOf(chainId, since);
  if (!blocks) return [];
  const logs = await inRanges(blocks.first, blocks.last, (fromBlock, toBlock) =>
    retryOnRateLimit(() =>
      client.getLogs({
        address: ENTRY_POINTS,
        event: OPERATION,
        args: { sender: wallet },
        fromBlock,
        toBlock,
        strict: true,
      }),
    ),
  );
  const found = new Map<Hex, bigint>();
  for (const { transactionHash, blockNumber, args } of logs) if (args.success) found.set(transactionHash, blockNumber);
  return Promise.all(
    [...found].slice(0, MAX_TRANSACTIONS).map(async ([hash, blockNumber]) => {
      const { to, value, input } = await retryOnRateLimit(() => client.getTransaction({ hash }));
      return { hash, blockNumber, to: to ?? null, value, input };
    }),
  );
}

/**
 * The transactions that sent exactly this much of the native coin, oldest first. That leaves no record like a token's.
 * So this goes through what the wallet sent itself, and through what it did as a smart wallet, where the amount is in
 * the calls. `isOurs`: whether a transaction of the wallet itself is what it was asked for. Without an amount only that
 * tells.
 */
export async function findNativeTransfers(
  { chainId, amount, from, since }: { chainId: number; amount?: bigint; from: Address; since: number },
  isSmart: boolean,
  isOurs: (tx: { to: Address | null; value: bigint; input: Hex }) => boolean,
): Promise<FoundTransfer[]> {
  const word = amount === undefined ? undefined : numberToHex(amount, { size: 32 }).slice(2);
  const hasAmount = (input: Hex) => word !== undefined && input.includes(word);
  const [sent, operations] = await Promise.all([
    findOwnTransactions(chainId, from, since),
    isSmart ? findOperations(chainId, from, since) : [],
  ]);
  const own = sent.filter((tx) => {
    // A call to the wallet itself can hold others.
    const isWrapped = tx.to !== null && isAddressEqual(tx.to, from) && tx.input !== "0x";
    return isWrapped ? hasAmount(tx.input) : (amount === undefined || tx.value === amount) && isOurs(tx);
  });
  const worked: FoundTransfer[] = [];
  for (const { hash, blockNumber } of own) {
    const { status } = await retryOnRateLimit(() => getPublicClient(chainId).getTransactionReceipt({ hash }));
    if (status === "success") worked.push({ hash, blockNumber });
  }
  const done = operations.filter(({ input }) => hasAmount(input));
  return [...worked, ...done.map(({ hash, blockNumber }) => ({ hash, blockNumber }))].sort((a, b) =>
    Number(a.blockNumber - b.blockNumber),
  );
}

export const isNative = (token: Address): boolean => isAddressEqual(token, zeroAddress);
