import assert from "node:assert/strict";
import { test } from "node:test";

import { gotoTolerant } from "./support.js";

/**
 * Pins gotoTolerant's tolerate/rethrow boundary. Without this, the
 * exact-path check could be reverted to `startsWith` and every CI check
 * would still pass, silently re-admitting the root-"/"-accepts-"/login"
 * regression.
 *
 * No browser: `usePlaywrightTo` hands the callback a fake page.
 */

function fakeI(gotoError, landedUrl) {
  return {
    usePlaywrightTo: async (_description, fn) =>
      fn({
        page: {
          goto: async () => {
            throw gotoError;
          },
          url: () => landedUrl,
        },
      }),
  };
}

const timeout = () => new Error("page.goto: Timeout 60000ms exceeded.");

test("tolerates a committed navigation whose domcontentloaded stalls", async () => {
  const I = fakeI(timeout(), "http://localhost:3001/runs?status=failed");
  // Query strings are not part of the path comparison.
  await gotoTolerant(I, "http://localhost:3001/runs");
});

test("rethrows when the timeout landed on a different path", async () => {
  const I = fakeI(timeout(), "http://localhost:3001/login");
  await assert.rejects(() => gotoTolerant(I, "http://localhost:3001/"), /Timeout/);
});

test("rethrows when the timeout landed on a scoped login path", async () => {
  const I = fakeI(timeout(), "http://localhost:3002/t/acme/login");
  await assert.rejects(
    () => gotoTolerant(I, "http://localhost:3002/t/acme/home"),
    /Timeout/,
  );
});

test("rethrows a non-timeout navigation error", async () => {
  const I = fakeI(new Error("net::ERR_CONNECTION_REFUSED"), "about:blank");
  await assert.rejects(
    () => gotoTolerant(I, "http://localhost:3001/"),
    /ERR_CONNECTION_REFUSED/,
  );
});
