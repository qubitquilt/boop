import assert from "node:assert/strict";
import { test } from "node:test";

import { warmUpTargets } from "./warm-up.mjs";

const ok = (url, body = null) => ({
  status: 200,
  url,
  body: body ?? { cancel: async () => {} },
});

test("collects transport misses and warms every remaining target", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.endsWith("/down")) throw new Error("connect ECONNREFUSED");
    return ok(url);
  };
  await assert.rejects(
    () =>
      warmUpTargets(
        [
          ["http://x/down", null],
          ["http://x/ok", null],
        ],
        { fetchImpl },
      ),
    /warm-up missed 1 target/,
  );
  assert.deepEqual(seen, ["http://x/down", "http://x/ok"]);
});

test("collects an unauthenticated landing and warms every remaining target", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return ok(url.includes("admin") ? "http://x/login" : url);
  };
  await assert.rejects(
    () =>
      warmUpTargets(
        [
          ["http://x/admin", "boop_admin_session=t"],
          ["http://x/tenant", "boop_session=t"],
        ],
        { fetchImpl },
      ),
    /not authenticated/,
  );
  assert.deepEqual(seen, ["http://x/admin", "http://x/tenant"]);
});

test("resolves when every target answers", async () => {
  const fetchImpl = async (url) => ok(url);
  await warmUpTargets([["http://x/site", null]], { fetchImpl });
});