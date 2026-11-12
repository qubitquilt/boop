import assert from "node:assert/strict";
import { test } from "node:test";

import { unauthenticatedWarmUpLanding, warmUpTargets } from "./warm-up.mjs";

const ok = (url, body = null) => ({
  status: 200,
  url,
  body: body ?? { cancel: async () => {} },
});

test("warm-up auth accepts a landing on the target", () => {
  assert.equal(unauthenticatedWarmUpLanding(200, "http://localhost:3001/"), null);
  assert.equal(unauthenticatedWarmUpLanding(200, "http://localhost:3002/t/acme/home"), null);
});

test("warm-up auth rejects 401 and 403", () => {
  assert.equal(unauthenticatedWarmUpLanding(401, "http://localhost:3001/"), "/");
  assert.equal(unauthenticatedWarmUpLanding(403, "http://localhost:3001/"), "/");
});

test("warm-up auth rejects /login and scoped login landings", () => {
  assert.equal(unauthenticatedWarmUpLanding(200, "http://localhost:3001/login"), "/login");
  assert.equal(
    unauthenticatedWarmUpLanding(200, "http://localhost:3002/t/acme/login"),
    "/t/acme/login",
  );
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
  await assert.doesNotReject(() =>
    warmUpTargets([["http://x/site", null]], { fetchImpl }),
  );
});

test("passes the cookie and abort budget, and survives a rejecting cancel", async () => {
  let init;
  const fetchImpl = async (url, options) => {
    init = options;
    return {
      status: 200,
      url,
      body: {
        cancel: async () => {
          throw new Error("cancel failed");
        },
      },
    };
  };
  await warmUpTargets([["http://x/admin", "boop_admin_session=t"]], {
    fetchImpl,
    timeoutMs: 1234,
  });
  assert.equal(init.headers.cookie, "boop_admin_session=t");
  assert.ok(init.signal instanceof AbortSignal);
});