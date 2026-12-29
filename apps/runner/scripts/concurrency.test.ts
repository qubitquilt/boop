// Tests for the local loops' concurrency helpers: the bounded worker
// pool and the keyed lock. The contracts under test are the ones the
// bench loop leans on — bounded parallelism, every item processed
// exactly once, a worker's failure draining before it propagates, and
// same-key sections never overlapping while different keys do not
// wait for each other.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createKeyedLock, runPool } from "./concurrency.ts";

// --- runPool -----------------------------------------------------------------

test("runPool with concurrency 1 processes items in order", async () => {
  const seen: number[] = [];
  await runPool([1, 2, 3], 1, async (n) => {
    seen.push(n);
  });
  assert.deepEqual(seen, [1, 2, 3]);
});

test("runPool bounds in-flight workers at the concurrency and drains every item", async () => {
  let inFlight = 0;
  let peak = 0;
  const processed: number[] = [];
  await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    processed.push(n);
  });
  assert.equal(peak, 3);
  assert.deepEqual([...processed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [1, 2, 3, 4, 5, 6, 7]);
});

test("runPool with more workers than items caps at the item count", async () => {
  const seen: number[] = [];
  await runPool([1, 2], 8, async (n) => {
    seen.push(n);
  });
  assert.deepEqual([...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [1, 2]);
});

test("runPool with zero items resolves without spawning workers", async () => {
  let calls = 0;
  await runPool([], 5, async () => {
    calls += 1;
  });
  assert.equal(calls, 0);
});

test("runPool drains every item before re-throwing a worker's error", async () => {
  const processed: number[] = [];
  await assert.rejects(
    runPool([1, 2, 3, 4], 2, async (n) => {
      processed.push(n);
      if (n === 2) throw new Error("boom");
    }),
    /boom/,
  );
  assert.deepEqual([...processed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [1, 2, 3, 4]);
});

test("runPool drains every item even when every worker throws on its first item", async () => {
  const processed: number[] = [];
  await assert.rejects(
    runPool([1, 2, 3, 4, 5, 6], 3, async (n) => {
      processed.push(n);
      throw new Error(`boom ${n}`);
    }),
    /boom 1/,
  );
  assert.deepEqual([...processed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [1, 2, 3, 4, 5, 6]);
});

test("runPool rejects a non-positive or non-integer concurrency", async () => {
  await assert.rejects(runPool([1], 0, async () => {}), /positive integer/);
  await assert.rejects(runPool([1], 1.5, async () => {}), /positive integer/);
  await assert.rejects(runPool([1], -2, async () => {}), /positive integer/);
});

// --- createKeyedLock -----------------------------------------------------------

test("the keyed lock serializes sections with the same key", async () => {
  const lock = createKeyedLock();
  let inFlight = 0;
  let overlap = false;
  await Promise.all(
    [1, 2, 3].map((n) =>
      lock("store", async () => {
        inFlight += 1;
        if (inFlight > 1) overlap = true;
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return n;
      }),
    ),
  );
  assert.equal(overlap, false);
});

test("the keyed lock runs different keys concurrently", async () => {
  const lock = createKeyedLock();
  let inFlight = 0;
  let peak = 0;
  await Promise.all(
    ["a", "b", "c"].map((key) =>
      lock(key, async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
      }),
    ),
  );
  assert.equal(peak, 3);
});

test("the keyed lock preserves call order per key", async () => {
  const lock = createKeyedLock();
  const order: number[] = [];
  // All sections are queued before any runs; each appends after a
  // tick so a reordered run would interleave.
  await Promise.all(
    [1, 2, 3].map((n) =>
      lock("store", async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        order.push(n);
      }),
    ),
  );
  assert.deepEqual(order, [1, 2, 3]);
});

test("the keyed lock releases when a section throws", async () => {
  const lock = createKeyedLock();
  await assert.rejects(lock("store", async () => Promise.reject(new Error("boom"))), /boom/);
  const value = await lock("store", async () => "after");
  assert.equal(value, "after");
});

test("the keyed lock propagates the section's value", async () => {
  const lock = createKeyedLock();
  const value = await lock("store", async () => 42);
  assert.equal(value, 42);
});
