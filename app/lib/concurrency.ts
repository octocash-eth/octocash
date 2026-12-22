/**
 * Maps `items` through `fn` with at most `limit` calls in flight — a tiny
 * worker pool. Used to pace fan-outs against rate-limited public APIs (the
 * Safe Transaction Service 429s unauthenticated bursts). Results keep item
 * order; a rejection from `fn` rejects the whole map, so callers that want
 * partial results must catch inside `fn`.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** The same limit for calls that don't come from one list: what is over it waits for its turn. */
export function limitConcurrency(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (fn) => {
    if (running < limit) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      // The next one takes this place.
      if (next) next();
      else running--;
    }
  };
}
