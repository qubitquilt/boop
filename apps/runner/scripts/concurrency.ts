// Bounded parallelism for the local loops.
//
// runPool drains a list through at most `concurrency` workers — the
// `--concurrency` knob the bench loop exposes. Every item is processed
// exactly once; a worker that throws does not stop the drain, and the
// first error is re-thrown only after every worker has finished, so a
// failure never orphans half-drained state.
//
// createKeyedLock serializes async sections per key. The per-repo
// store lock repo-cache.ts's header asks for is this lock: git fetch
// and worktree add take locks inside the shared clone, so two
// concurrent reviews of the same repository must hold the store's key
// for every store-mutating git step and run only the review itself
// outside it.

export type KeyedLock = <T>(key: string, fn: () => Promise<T>) => Promise<T>;

/**
 * createKeyedLock returns a lock keyed by string. Calls with the same
 * key run one at a time in call order; different keys never wait for
 * each other. The chain is the previous holder's completion joined to
 * this holder's release gate, so a key's next waiter starts only when
 * the current section has both finished and released.
 */
export function createKeyedLock(): KeyedLock {
  const tails = new Map<string, Promise<unknown>>();
  return async (key, fn) => {
    const tail = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    tails.set(key, tail.then(() => gate));
    await tail;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

/**
 * runPool processes items through at most `concurrency` workers. The
 * worker owns its own error handling for per-item failures; a throw
 * escaping it is a bug the pool survives: the error is recorded, the
 * worker keeps claiming, and the first error is re-thrown only after
 * every item has been claimed — a half-drained pool is never the
 * outcome.
 */
export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`concurrency must be a positive integer (got ${concurrency})`);
  }
  let next = 0;
  const claimNext = (): number | null => {
    if (next >= items.length) return null;
    const index = next;
    next += 1;
    return index;
  };
  let firstError: unknown;
  let hasError = false;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const index = claimNext();
      if (index === null) return;
      try {
        await worker(items[index] as T, index);
      } catch (err) {
        // A throwing worker must not strand the items behind it: keep
        // claiming and re-throw after the drain. Every worker can hit
        // this path, so the pool still runs every item.
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }
  });
  await Promise.all(workers);
  if (hasError) throw firstError;
}
