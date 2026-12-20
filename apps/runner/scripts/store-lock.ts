// A cross-process lock on the shared repo store.
//
// Git takes locks inside a repository, and this store's fetch writes
// the config file: every `--filter=blob:none` fetch records a promisor
// remote there, so the fetch writes the config even when the object
// is already cached. Two concurrent reviews of the same repository
// therefore race on the store's own files, and the loser fails. On
// this checkout, against a local origin, 12 of 12 concurrent fetch
// pairs lost one fetch with "could not lock config file config", and
// 15 of 15 in a second run.
//
// The in-process keyed lock (concurrency.ts) cannot help here: two
// `boop-local review` invocations are two processes. So the lock is a
// file beside the store, and the holder's pid is in it.
//
// The lock is held around the store-mutating git steps only. The
// review itself reads the worktree and takes minutes; holding the
// store for that long would serialise the very reviews this makes
// concurrent.

import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";

// How long a waiter waits for the lock before giving up.
//
// The long holder is the bare clone of a fresh store, which can take
// minutes on a large repository. The wait has to outlast it: a
// waiter that gives up first falls back to a full per-PR clone, and
// that is the cost the shared store exists to avoid.
//
// A holder that DIED is taken over at once, so this ceiling only
// bites a holder that is alive and stuck.
const DEFAULT_TIMEOUT_MS = 600_000;

// How long to wait between attempts.
const DEFAULT_POLL_MS = 50;

// A lock that was abandoned: the holder died, or it died between
// creating the file and writing its pid. Five seconds is long enough
// that a live holder is never mistaken for a dead one.
const ABANDONED_AFTER_MS = 5_000;

// The locks this CALL CHAIN holds, so a nested acquisition of the
// same store runs the work instead of waiting for itself.
//
// The chain, not the process: two concurrent callers in one process
// are two callers, and the second must queue for the file lock like
// any other waiter. Keying on the process would let it walk straight
// past the lock the first one holds.
const held = new AsyncLocalStorage<Set<string>>();

export type StoreLockOptions = {
  /** How long a waiter waits for the lock before giving up. */
  timeoutMs?: number;
  /** How long to wait between attempts. */
  pollMs?: number;
};

/**
 * withStoreLock runs fn while holding the store's lock.
 *
 * The lock is released when fn returns or throws. If release fails after
 * fn succeeded, the release error propagates; if fn threw, the release
 * failure is logged and swallowed so fn's error stays visible.
 */
export async function withStoreLock<T>(
  storePath: string,
  fn: () => Promise<T>,
  options: StoreLockOptions = {},
): Promise<T> {
  const lockPath = lockPathFor(storePath);
  const chain = held.getStore();
  if (chain?.has(lockPath)) {
    // This call chain already holds the lock. Running the work is
    // the point of a re-entrant lock: a nested acquisition must not
    // wait for itself.
    return await fn();
  }
  await acquire(lockPath, options);
  const next = new Set(chain ?? []);
  next.add(lockPath);
  let fnFailed = false;
  try {
    return await held.run(next, fn);
  } catch (err) {
    fnFailed = true;
    throw err;
  } finally {
    try {
      await release(lockPath);
    } catch (releaseErr) {
      if (!fnFailed) {
        // The work itself succeeded, so a surviving lock file with a
        // live pid would stall later reviews for the full timeout.
        throw releaseErr;
      }
      // The caller's own failure must stay visible: a release
      // failure on top of it would replace the cause, and a review
      // that failed for one reason would appear to have failed for a
      // filesystem one.
      console.warn(
        `[store-lock] releasing ${lockPath} failed: ${releaseErr instanceof Error ? releaseErr.message : String(releaseErr)}`,
      );
    }
  }
}

// lockPathFor is the lock file's path: a sibling of the store, so
// the store's own directory operations never touch it.
export function lockPathFor(storePath: string): string {
  return `${storePath}.lock`;
}

// acquire takes the lock, waiting for a holder that is still alive.
async function acquire(lockPath: string, options: StoreLockOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  // The store's directory may not exist yet: the first review of a
  // repository creates it, and the lock file sits beside it.
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  for (;;) {
    try {
      const handle = await fs.open(lockPath, "wx");
      try {
        await handle.writeFile(`${process.pid}\n`);
      } finally {
        await handle.close();
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    // The holder may be gone. A review killed mid-fetch leaves its
    // lock behind, and the next review would wait for ever.
    if (await abandoned(lockPath)) {
      await fs.rm(lockPath, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `the shared repo store ${lockPath} is held by another review; gave up after ${timeoutMs}ms`,
      );
    }
    await sleep(pollMs);
  }
}

// release removes the lock file, if this process still owns it.
async function release(lockPath: string): Promise<void> {
  const raw = await fs.readFile(lockPath, "utf8").catch(() => "");
  if (raw.trim() !== String(process.pid)) {
    // Another process took the lock over - it removed the file and
    // wrote its own pid. Removing it now would release THEIR lock.
    return;
  }
  await fs.rm(lockPath, { force: true });
}

// abandoned reports whether the lock's holder is gone.
async function abandoned(lockPath: string): Promise<boolean> {
  const raw = await fs.readFile(lockPath, "utf8").catch(() => null);
  if (raw === null) {
    // The holder released it between our attempt and this read.
    return false;
  }
  const pid = Number.parseInt(raw.trim(), 10);
  if (Number.isInteger(pid) && pid > 0) {
    return !alive(pid);
  }
  // No pid in the file: the holder is between creating the file and
  // writing its pid, or it died there. The mtime tells the two
  // apart.
  const stat = await fs.stat(lockPath).catch(() => null);
  if (!stat) return false;
  return Date.now() - stat.mtimeMs > ABANDONED_AFTER_MS;
}

// alive reports whether a process is still running. A pid that
// belongs to another user answers EPERM, which also means alive.
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
