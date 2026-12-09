import {
  BaseError,
  decodeFunctionResult,
  encodeFunctionData,
  type Hex,
  HttpRequestError,
  LimitExceededRpcError,
  multicall3Abi,
  numberToHex,
  TimeoutError,
} from "viem";
import { getPublicClient } from "../public-client";
import type { QuoteCall } from "./types";

export const QUOTE_BATCH_SIZE = 50;
/**
 * Chunk size for heavy (tick-walking) quoter calls. A few thin pools in one chunk can together pass
 * the ~60M eth_call gas cap, so `aggregate3` runs out of gas and every call in it reads as failed.
 */
export const HEAVY_QUOTE_BATCH_SIZE = 16;

export type QuoteResult = { ok: true; result: unknown } | { ok: false };

// Successful results only. Outer key `chainId:blockNumber`, inner key `address:calldata`.
// Only the latest BLOCKS_KEPT block numbers per chain are retained.
const BLOCKS_KEPT = 3;
const quoteCache = new Map<string, Map<string, unknown>>();
const blocksByChain = new Map<number, bigint[]>();

export function __resetQuoteCache(): void {
  quoteCache.clear();
  openBatches.clear();
  blocksByChain.clear();
}

export function __quoteCacheBlockCount(): number {
  return quoteCache.size;
}

function blockCache(chainId: number, blockNumber: bigint): Map<string, unknown> {
  const id = `${chainId}:${blockNumber}`;
  let entries = quoteCache.get(id);
  if (!entries) {
    entries = new Map();
    quoteCache.set(id, entries);
    const blocks = [...(blocksByChain.get(chainId) ?? []), blockNumber].sort((x, y) => (x < y ? 1 : x > y ? -1 : 0));
    for (const old of blocks.splice(BLOCKS_KEPT)) quoteCache.delete(`${chainId}:${old}`);
    blocksByChain.set(chainId, blocks);
  }
  return entries;
}

function callKey(call: QuoteCall): string | null {
  try {
    const data = encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args } as never);
    return `${call.address.toLowerCase()}:${data}`;
  } catch {
    return null;
  }
}

/** A transport failure (HTTP status, timeout, rate limit) rather than the node's answer to the call. */
function isTransient(error: unknown): boolean {
  return (
    error instanceof BaseError &&
    error.walk(
      (e) => e instanceof HttpRequestError || e instanceof TimeoutError || e instanceof LimitExceededRpcError,
    ) !== null
  );
}

/** A request timeout. On a heavy chunk it is most likely the node's compute time, not the network. */
const isTimeout = (error: unknown): boolean =>
  error instanceof BaseError && error.walk((e) => e instanceof TimeoutError) !== null;

/**
 * One `aggregate3` eth_call with every call allowed to fail. The node's own errors (out of gas, gas
 * cap, response size) are thrown at once: resending the same chunk would fail the same way, so the
 * caller splits it instead. Only transport failures get the transport's usual retries, except a
 * heavy chunk's timeout, which the caller splits like a node error.
 */
async function aggregate3(
  chainId: number,
  calls: QuoteCall[],
  blockNumber: bigint,
  heavy: boolean,
): Promise<QuoteResult[]> {
  const client = getPublicClient(chainId);
  const multicall3 = client.chain?.contracts?.multicall3?.address;
  if (!multicall3) throw new Error(`No Multicall3 on chain ${chainId}`);
  const data = encodeFunctionData({
    abi: multicall3Abi,
    functionName: "aggregate3",
    args: [
      calls.map((c) => ({
        target: c.address,
        allowFailure: true,
        callData: encodeFunctionData({ abi: c.abi, functionName: c.functionName, args: c.args } as never),
      })),
    ],
  });
  const request = { method: "eth_call", params: [{ to: multicall3, data }, numberToHex(blockNumber)] } as const;
  let raw: Hex;
  try {
    raw = await client.request(request, { retryCount: 0 });
  } catch (error) {
    if (!isTransient(error) || (heavy && isTimeout(error))) throw error;
    raw = await client.request(request);
  }
  const decoded = decodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", data: raw });
  return decoded.map(({ success, returnData }, i): QuoteResult => {
    if (!success) return { ok: false };
    const { abi, functionName } = calls[i];
    try {
      return { ok: true, result: decodeFunctionResult({ abi, functionName, data: returnData } as never) };
    } catch {
      return { ok: false };
    }
  });
}

/** An error's first message line: viem's details repeat the whole request body. */
const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0];

async function runChunk(
  chainId: number,
  calls: QuoteCall[],
  blockNumber: bigint,
  heavy = false,
): Promise<QuoteResult[]> {
  let results: QuoteResult[];
  try {
    results = await aggregate3(chainId, calls, blockNumber, heavy);
  } catch (error) {
    const failed = calls.map((): QuoteResult => ({ ok: false }));
    // A transport failure (rate limit, 5xx, timeout) already had the transport's retries. Halving
    // would only multiply requests against a struggling RPC, so the chunk reads as failed. A heavy
    // chunk's timeout is the exception: tick walks that take the node too long are split below.
    if (isTransient(error) && !(heavy && isTimeout(error))) {
      console.debug(
        `[routing] Quote chunk of ${calls.length} failed in transport on chain ${chainId}: ${firstLine(error)}`,
      );
      return failed;
    }
    // A node-side failure (gas cap, response size, out of gas, or a heavy chunk's compute timeout) is
    // retried in halves, down to single calls.
    console.debug(
      `[routing] Quote chunk of ${calls.length} thrown by the node on chain ${chainId}: ${firstLine(error)}`,
    );
    if (calls.length <= 1) return failed;
    return runHalves(chainId, calls, blockNumber, heavy);
  }
  // A heavy chunk where nothing succeeded may have starved as a whole (aggregate3 out of gas), so it
  // is split too. Light chunks keep R4: an all-reverting light chunk is a real answer.
  if (heavy && calls.length > 1 && results.every((r) => !r.ok)) return runHalves(chainId, calls, blockNumber, heavy);
  return results;
}

async function runHalves(
  chainId: number,
  calls: QuoteCall[],
  blockNumber: bigint,
  heavy: boolean,
): Promise<QuoteResult[]> {
  const mid = Math.ceil(calls.length / 2);
  const [left, right] = await Promise.all([
    runChunk(chainId, calls.slice(0, mid), blockNumber, heavy),
    runChunk(chainId, calls.slice(mid), blockNumber, heavy),
  ]);
  return [...left, ...right];
}

type Batch = { calls: Map<string, QuoteCall>; results: Promise<Map<string, QuoteResult>> };

// Calls queued per `chainId:blockNumber`, sent together once the current task yields. Concurrent
// route searches (one per token in a plan) then share chunks, and a call two of them need is sent once.
const openBatches = new Map<string, Batch>();

/**
 * Resolves on the next macrotask, after every caller in the current task has queued its calls.
 * A MessageChannel message is used because background tabs throttle `setTimeout` to 1s or more
 * (common while the user is in their wallet app); `setTimeout` is the fallback where it is absent.
 */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel === "undefined") {
      setTimeout(resolve, 0);
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

function enqueue(
  chainId: number,
  blockNumber: bigint,
  calls: [string, QuoteCall][],
): Promise<Map<string, QuoteResult>> {
  const id = `${chainId}:${blockNumber}`;
  let batch = openBatches.get(id);
  if (!batch) {
    const queued = new Map<string, QuoteCall>();
    const results = nextTask().then(() => {
      if (openBatches.get(id)?.calls === queued) openBatches.delete(id);
      return runBatch(chainId, [...queued], blockNumber);
    });
    batch = { calls: queued, results };
    openBatches.set(id, batch);
  }
  for (const [key, call] of calls) if (!batch.calls.has(key)) batch.calls.set(key, call);
  return batch.results;
}

async function runBatch(
  chainId: number,
  calls: [string, QuoteCall][],
  blockNumber: bigint,
): Promise<Map<string, QuoteResult>> {
  // Heavy and light calls never share a chunk, so a starved heavy chunk can't take light quotes down.
  const chunks: { heavy: boolean; items: [string, QuoteCall][] }[] = [];
  for (const heavy of [false, true]) {
    const kind = calls.filter(([, c]) => (c.heavy === true) === heavy);
    const size = heavy ? HEAVY_QUOTE_BATCH_SIZE : QUOTE_BATCH_SIZE;
    for (let i = 0; i < kind.length; i += size) chunks.push({ heavy, items: kind.slice(i, i + size) });
  }

  const out = new Map<string, QuoteResult>();
  await Promise.all(
    chunks.map(async ({ heavy, items }) => {
      const results = await runChunk(
        chainId,
        items.map(([, c]) => c),
        blockNumber,
        heavy,
      );
      items.forEach(([key], i) => {
        out.set(key, results[i]);
        // The block may have been evicted while this chunk was in flight; cache into the live map only.
        if (results[i].ok) blockCache(chainId, blockNumber).set(key, (results[i] as { result: unknown }).result);
      });
    }),
  );
  return out;
}

/**
 * Runs quote calls through multicall in chunks, pinned to `blockNumber`. Calls issued by concurrent
 * callers for the same chain and block before the current task yields are sent in shared chunks.
 */
export async function quoteMany(chainId: number, calls: QuoteCall[], blockNumber: bigint): Promise<QuoteResult[]> {
  const out: QuoteResult[] = new Array(calls.length);
  const pending: { index: number; key: string }[] = [];
  const cache = blockCache(chainId, blockNumber);

  calls.forEach((call, index) => {
    const key = callKey(call);
    if (key === null) {
      out[index] = { ok: false };
    } else if (cache.has(key)) {
      out[index] = { ok: true, result: cache.get(key) };
    } else {
      pending.push({ index, key });
    }
  });
  if (pending.length === 0) return out;

  const results = await enqueue(
    chainId,
    blockNumber,
    pending.map((p) => [p.key, calls[p.index]]),
  );
  for (const p of pending) out[p.index] = results.get(p.key) ?? { ok: false };
  return out;
}
