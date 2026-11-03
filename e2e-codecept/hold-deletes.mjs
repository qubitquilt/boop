/**
 * Hold every DELETE matching `routePattern` until `release()` is called,
 * and let `settled()` wait for those requests to actually continue.
 *
 * The hold lets a spec assert on a busy dialog without racing the
 * response. Cleanup has to cover three orderings:
 *
 * - a request that is parked: `release()` unblocks it and `settled()`
 *   waits for its continue;
 * - a request that arrives after cleanup: `released` makes the handler
 *   skip the hold instead of blocking on a promise nothing will resolve;
 * - overlapping requests: each parks separately, so one release frees
 *   them all instead of stranding the earlier ones on a resolver that a
 *   later arrival replaced.
 *
 * `settled()` may be called more than once. The gate it waits on is
 * replaced every time the in-flight count returns to zero, so a later
 * in-flight window is awaited rather than finding the last one already
 * resolved.
 *
 * Its limit: it counts only requests the handler has already observed. A
 * DELETE whose route callback has not run yet is outside its view, but
 * such a request is never held — `released` makes the handler continue it
 * immediately — so cleanup can at worst surface a route error during
 * teardown, never hang or pass vacuously. A spec that needs the
 * browser-side truth waits for its own UI to settle after `settled()`.
 *
 * `I` only needs `mockRoute`, which keeps the helper unit-testable
 * without a browser.
 */
export function holdDeletes(I, routePattern) {
  // One resolver per request waiting for the release.
  const parked = [];
  let released = false;
  let inFlight = 0;
  // Replaced on every idle transition, so each in-flight window gets a
  // gate that is actually pending.
  let markQuiet;
  let quiet = new Promise((resolve) => {
    markQuiet = resolve;
  });

  I.mockRoute(routePattern, async (route) => {
    if (route.request().method() !== "DELETE") {
      await route.continue();
      return;
    }
    inFlight += 1;
    if (!released) {
      await new Promise((resolve) => {
        parked.push(resolve);
      });
    }
    try {
      await route.continue();
    } finally {
      // Signal even if the continue rejects, so cleanup cannot hang.
      inFlight -= 1;
      if (inFlight === 0) {
        markQuiet();
        quiet = new Promise((resolve) => {
          markQuiet = resolve;
        });
      }
    }
  });

  return {
    release() {
      released = true;
      for (const resolve of parked.splice(0)) resolve();
    },
    async settled() {
      if (inFlight > 0) await quiet;
    },
  };
}
