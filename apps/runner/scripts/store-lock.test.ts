// Tests for the shared store's cross-process lock.
//
// The lock is a file beside the store, so two `boop-local review`
// invocations - two processes - queue on it instead of racing git's
// locks inside the store. These tests pin the three properties the
// local path depends on: one holder at a time, an abandoned lock
// taken over, and the lock released when the work throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { lockPathFor, withStoreLock } from "./store-lock.ts";

async function tmp(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `boop-lock-${prefix}-`));
}

// The lock serialises: the second holder's work starts only after the
// first holder's finished.
test("withStoreLock: one holder at a time", async () => {
  const dir = await tmp("exclusive");
  const store = path.join(dir, "acme-demo");
  const order: string[] = [];

  const first = withStoreLock(store, async () => {
    order.push("first in");
    await new Promise((resolve) => setTimeout(resolve, 60));
    order.push("first out");
  });
  // The second holder asks for the same store while the first holds
  // it.
  const second = withStoreLock(store, async () => {
    order.push("second in");
    order.push("second out");
  });

  await Promise.all([first, second]);
  assert.deepEqual(
    order,
    ["first in", "first out", "second in", "second out"],
    "the two holders overlapped",
  );

  await fs.rm(dir, { recursive: true, force: true });
});

// The lock file is gone when the work is done, so the next review
// does not wait for a lock nobody holds.
test("withStoreLock: the lock is released when the work ends", async () => {
  const dir = await tmp("release");
  const store = path.join(dir, "acme-demo");
  await withStoreLock(store, async () => {});
  await assert.rejects(() => fs.stat(lockPathFor(store)));
  await fs.rm(dir, { recursive: true, force: true });
});

// A work that throws still releases the lock: the next review must
// not queue behind a failure.
test("withStoreLock: a throwing work still releases the lock", async () => {
  const dir = await tmp("throw");
  const store = path.join(dir, "acme-demo");
  await assert.rejects(
    () =>
      withStoreLock(store, async () => {
        throw new Error("the work failed");
      }),
    /the work failed/,
  );
  await assert.rejects(() => fs.stat(lockPathFor(store)));
  await fs.rm(dir, { recursive: true, force: true });
});

// A review killed mid-fetch leaves its lock behind. The next review
// must take it over rather than wait for ever.
test("withStoreLock: an abandoned lock is taken over", async () => {
  const dir = await tmp("abandoned");
  const store = path.join(dir, "acme-demo");
  const lockPath = lockPathFor(store);
  await fs.mkdir(dir, { recursive: true });
  // A pid no process can have: the holder is gone.
  await fs.writeFile(lockPath, "4194303\n");

  let ran = false;
  await withStoreLock(
    store,
    async () => {
      ran = true;
    },
    { timeoutMs: 2000, pollMs: 10 },
  );
  assert.equal(ran, true, "the abandoned lock was not taken over");

  await fs.rm(dir, { recursive: true, force: true });
});

// A live holder is waited for, not taken over: its work is still
// running, and stealing its lock would put two reviews in the store
// at once.
test("withStoreLock: a live holder is waited for", async () => {
  const dir = await tmp("live");
  const store = path.join(dir, "acme-demo");
  const lockPath = lockPathFor(store);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(lockPath, `${process.pid}\n`);

  await assert.rejects(
    () =>
      withStoreLock(
        store,
        async () => {
          throw new Error("the lock was taken from a live holder");
        },
        { timeoutMs: 150, pollMs: 10 },
      ),
    /held by another review/,
  );

  await fs.rm(dir, { recursive: true, force: true });
});
