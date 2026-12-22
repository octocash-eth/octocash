import type { Address } from "viem";
import { arbitrum, base, gnosis, linea, mainnet, optimism, polygon, unichain } from "viem/chains";
import { getPublicClient, retryOnRateLimit } from "./public-client";
import { sleep } from "./sleep";

/**
 * When a block counts for good. A transaction that failed, or lost its nonce to another one, can come back when its
 * block is undone. So nothing new is sent on such a conclusion before it rests on a block that stays.
 */

/**
 * Ethereum and Gnosis undo blocks now and then, so there the validators have to have voted for it: `safe`, about 7 to
 * 13 minutes on Ethereum and 2 to 3 on Gnosis. Polygon settles a block for good within seconds (`finalized`).
 */
const TAGS: Record<number, "safe" | "finalized"> = {
  [mainnet.id]: "safe",
  [gnosis.id]: "safe",
  [polygon.id]: "finalized",
};

/**
 * One sequencer makes the blocks of these networks, in one order. It doesn't undo them, apart from a restart that loses
 * its last ones. About 20 seconds of blocks covers that.
 */
const DEPTHS: Record<number, bigint> = {
  [optimism.id]: 10n,
  [base.id]: 10n,
  [unichain.id]: 20n,
  [arbitrum.id]: 80n,
  [linea.id]: 10n,
};

/** For a node that doesn't know the tag. */
const DEPTH_WITHOUT_TAG = 256n;

/** The conclusion holds now, but its block can still be undone. Waiting is enough. */
export class NotFinalError extends Error {
  override name = "NotFinalError";
  constructor(readonly chainId: number) {
    super(`Chain ${chainId} can still undo the block this depends on`);
  }
}

/** The newest block that counts for good. Throws when the node can't tell. */
export async function finalBlock(chainId: number): Promise<bigint> {
  const client = getPublicClient(chainId);
  const blockTag = TAGS[chainId];
  if (blockTag) {
    try {
      const { number } = await retryOnRateLimit(() => client.getBlock({ blockTag }));
      if (typeof number === "bigint") return number;
    } catch (error) {
      console.warn(`[finality] chain ${chainId} doesn't give its ${blockTag} block`, error);
    }
  }
  const latest = await retryOnRateLimit(() => client.getBlockNumber({ cacheTime: 0 }));
  const depth = DEPTHS[chainId] ?? DEPTH_WITHOUT_TAG;
  return latest > depth ? latest - depth : 0n;
}

/** Throws {@link NotFinalError} while `blockNumber` can still be undone. */
export async function assertBlockFinal(chainId: number, blockNumber: bigint): Promise<void> {
  if ((await finalBlock(chainId)) < blockNumber) throw new NotFinalError(chainId);
}

/** False while that isn't certain, also when the node can't tell. */
export const isBlockFinal = (chainId: number, blockNumber: bigint | undefined): Promise<boolean> =>
  blockNumber === undefined
    ? Promise.resolve(false)
    : assertBlockFinal(chainId, blockNumber).then(
        () => true,
        () => false,
      );

/** Throws {@link NotFinalError} while the use of `nonce` by `wallet` can still be undone. */
export async function assertNonceFinal(chainId: number, wallet: Address, nonce: number): Promise<void> {
  const blockNumber = await finalBlock(chainId);
  const count = await retryOnRateLimit(() =>
    getPublicClient(chainId).getTransactionCount({ address: wallet, blockNumber }),
  );
  if (count <= nonce) throw new NotFinalError(chainId);
}

/** Between two looks at a block that can still be undone. */
const FINAL_POLL_MS = 6_000;
/** Ethereum takes up to a quarter of an hour. Longer than this, something else is wrong. */
export const FINAL_TIMEOUT_MS = 30 * 60_000;
/**
 * The same for a transaction that is ready to go out: its quote and fees get old. After that the run pauses, and Retry
 * waits on and then makes a fresh one.
 */
export const FINAL_TIMEOUT_READY_MS = 60_000;

/**
 * Does `look` again until what it concludes can't be undone any more. The step stays as it is meanwhile, since nothing
 * is sent: a closed tab looks again later.
 */
export async function whenFinal<T>(
  look: () => Promise<T>,
  onWait: (chainId: number) => void,
  timeout = FINAL_TIMEOUT_MS,
): Promise<T> {
  for (let waited = 0; ; waited += FINAL_POLL_MS) {
    try {
      return await look();
    } catch (error) {
      if (!(error instanceof NotFinalError) || waited >= timeout) throw error;
      onWait(error.chainId);
      await sleep(FINAL_POLL_MS);
    }
  }
}
