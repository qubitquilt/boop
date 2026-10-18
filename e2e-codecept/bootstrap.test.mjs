import assert from "node:assert/strict";
import { test } from "node:test";

import { config } from "./codecept.conf.js";
import { SURFACES } from "./support.js";

/**
 * Pins the config's bootstrap call site. The warm-up loop has its own
 * tests; this one proves the hook actually awaits it and passes every
 * target. Dropping the `await`, or a target from the list, fails here.
 */
test("bootstrap warms every target and awaits the result", async () => {
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seen.push(url);
    return { status: 200, url, body: { cancel: async () => {} } };
  };
  try {
    await config.bootstrap();
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(seen, [
    `${SURFACES.site}/`,
    `${SURFACES.admin}/login`,
    `${SURFACES.tenant}/login`,
    `${SURFACES.admin}/`,
    `${SURFACES.tenant}/t/acme/home`,
    `${SURFACES.tenant}/t/acme/settings/skills`,
  ]);
});