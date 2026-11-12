import assert from "node:assert/strict";
import { test } from "node:test";

import { holdDeletes } from "./hold-deletes.mjs";

/** Yield a macrotask, so handler continuations are not a counting game. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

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
  // `holdContinue` defers the continue, so a test can assert that
  // `settled()` stays pending while the request is provably still in
  // flight. Without it, a test that awaits the handler first would also
  // pass against a `settled()` that returns immediately.
  const route = ({ holdContinue = false } = {}) => {
    let releaseContinue;
    const gate = holdContinue
      ? new Promise((resolve) => {
          releaseContinue = resolve;
        })
      : Promise.resolve();
    return {
      request: () => ({ method: () => "DELETE" }),
      continue: async () => {
        await gate;
        continued.push(true);
      },
      releaseContinue,
    };
  };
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

test("settled waits while an in-flight request is still continuing", async () => {
  // `continue()` is deferred, so the handler is provably mid-request when
  // `settled()` is called. A test that awaited the handler first would
  // also pass against a `settled()` that returns immediately.
  const { I, route, invoke, continued } = harness();
  const held = holdDeletes(I, "**/repos/**");

  const request = route({ holdContinue: true });
  const running = invoke(request);
  await tick(); // the handler is parked, nothing has continued
  assert.equal(continued.length, 0);

  let settledDone = false;
  const settling = held.settled().then(() => {
    settledDone = true;
  });

  await tick();
  assert.equal(
    settledDone,
    false,
    "settled() returned while the request was in flight",
  );

  // Free the hold, but leave the continue deferred: the request is still
  // in flight, so `settled()` must stay pending.
  held.release();
  await tick();
  assert.equal(
    settledDone,
    false,
    "settled() returned before the continue finished",
  );

  request.releaseContinue();
  await running;
  await settling;
  assert.equal(settledDone, true);
});

test("a later in-flight window is awaited again", async () => {
  // O1: the gate is one-shot unless it is reset on each idle transition.
  // Without the reset, the second `settled()` call would find the first
  // window's promise already resolved and return before the continue.
  const { I, route, invoke } = harness();
  const held = holdDeletes(I, "**/repos/**");

  const first = route({ holdContinue: true });
  const runningFirst = invoke(first);
  const settlingFirst = held.settled();
  held.release();
  first.releaseContinue();
  await runningFirst;
  await settlingFirst;

  const second = route({ holdContinue: true });
  const runningSecond = invoke(second);
  await tick(); // the second request is parked
  let settledDone = false;
  const settlingSecond = held.settled().then(() => {
    settledDone = true;
  });

  // Free the hold, leave the continue deferred.
  held.release();
  await tick();
  assert.equal(settledDone, false, "settled() reused the first window's gate");

  second.releaseContinue();
  await runningSecond;
  await settlingSecond;
  assert.equal(settledDone, true);
});

test("settled resolves when nothing was intercepted", async () => {
  const { I } = harness();
  const held = holdDeletes(I, "**/repos/**");

  // No DELETE arrived; cleanup must not wait on a request that never was.
  await assert.doesNotReject(() => held.settled());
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
