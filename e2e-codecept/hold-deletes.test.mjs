import assert from "node:assert/strict";
import { test } from "node:test";

import { holdDeletes } from "./hold-deletes.mjs";

/**
 * Pins the branch logic in `holdDeletes` that a browser spec cannot reach
 * reliably: a DELETE that arrives after cleanup, and overlapping DELETEs.
 * The route callback ordering that makes those interesting is a timing
 * property of Playwright, so it is exercised here with a fake `I`.
 */

function harness() {
  let handler = null;
  const I = {
    mockRoute(_pattern, fn) {
      handler = fn;
    },
  };
  const continued = [];
  const route = () => ({
    request: () => ({ method: () => "DELETE" }),
    continue: async () => {
      continued.push(true);
    },
  });
  return {
    I,
    route,
    continued,
    // Invoke the registered handler; callers decide when to await it.
    invoke: (r = route()) => handler(r),
  };
}

test("a parked DELETE continues only after release", async () => {
  const { I, invoke, continued } = harness();
  const held = holdDeletes(I, "**/repos/**");

  let done = false;
  const running = invoke().then(() => {
    done = true;
  });

  // Give the handler a turn; it must be parked, not continued.
  await Promise.resolve();
  assert.equal(done, false);
  assert.equal(continued.length, 0);

  held.release();
  await running;
  assert.equal(continued.length, 1);
  await held.settled();
});

test("a DELETE that arrives after release skips the hold", async () => {
  // The released-before-callback path: cleanup already ran when the route
  // callback shows up. Without `released`, this would park forever.
  const { I, invoke, continued } = harness();
  const held = holdDeletes(I, "**/repos/**");

  held.release();
  await invoke();
  assert.equal(continued.length, 1);
  await held.settled();
});

test("one release frees overlapping DELETEs", async () => {
  // Two requests park independently; a single-resolver helper would free
  // only the last arrival and strand the first.
  const { I, invoke, continued } = harness();
  const held = holdDeletes(I, "**/repos/**");

  const first = invoke();
  const second = invoke();
  await Promise.resolve();
  assert.equal(continued.length, 0);

  held.release();
  await Promise.all([first, second]);
  assert.equal(continued.length, 2);
  await held.settled();
});

test("settled resolves when nothing was intercepted", async () => {
  const { I } = harness();
  const held = holdDeletes(I, "**/repos/**");

  // No DELETE arrived; cleanup must not wait on a request that never was.
  await held.settled();
});

test("non-DELETE requests are never held", async () => {
  const { I, invoke, continued } = harness();
  holdDeletes(I, "**/repos/**");

  const get = {
    request: () => ({ method: () => "GET" }),
    continue: async () => {
      continued.push(true);
    },
  };
  await invoke(get);
  assert.equal(continued.length, 1);
});
