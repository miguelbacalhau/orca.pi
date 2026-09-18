/**
 * Bounded fan-out over a list, for use inside a phase. A pure function with
 * no pi dependency.
 */

/** The default number of callbacks in flight: a child pi is heavy, so it is conservative. */
export const DEFAULT_BATCH_CONCURRENCY = 4;

export interface BatchOptions {
  /** How many callbacks may run at once; a positive integer, default 4. */
  concurrency?: number;
  /** Once aborted, items not yet started settle rejected with an `AbortError`. */
  signal?: AbortSignal;
}

/** The error an unstarted item is rejected with once the signal aborts. */
export function abortError(message = "aborted"): Error {
  return new DOMException(message, "AbortError");
}

/**
 * Runs `fn` over `items` with at most `concurrency` calls in flight and
 * resolves with one settled result per item, in item order. A callback that
 * throws is a `rejected` entry, never a rejection of the whole batch. Once
 * `signal` aborts, items not yet started settle rejected with an `AbortError`
 * and the batch resolves as soon as the running ones finish; a running
 * callback sees the abort only if it observes the signal itself.
 */
export async function batch<T, R>(
  items: readonly T[],
  options: BatchOptions,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const concurrency = options.concurrency ?? DEFAULT_BATCH_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(
      `batch concurrency must be a positive integer, got ${String(concurrency)}`,
    );
  }
  const { signal } = options;
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      if (signal?.aborted) {
        results[index] = {
          status: "rejected",
          reason: abortError(`batch aborted before item ${index} started`),
        };
        continue;
      }
      try {
        const value = await fn(items[index] as T, index);
        results[index] = { status: "fulfilled", value };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}
