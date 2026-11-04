// BOOP-479 review: the receiver-failure copy table's classification.
// A 5xx is the receiver's fault, so it must not tell the reader to
// check a connection that is fine; a non-receiver throw still gets the
// connection hint, and the statuses with their own sentence keep it.

import { test } from "bun:test";
import assert from "node:assert/strict";
import { BoopApiError } from "@boop/api-client";
import { tenantActionError } from "@/lib/action-error";

test("a 5xx names the service, not the connection", () => {
  for (const status of [500, 502, 503, 504]) {
    const copy = tenantActionError(new BoopApiError(status, `status ${status}`), "load runs");
    assert.match(copy, /service had a problem/);
    assert.doesNotMatch(copy, /connection/);
  }
});

test("the statuses with their own sentence keep it", () => {
  assert.match(
    tenantActionError(new BoopApiError(403, "forbidden"), "load runs"),
    /no longer have access/,
  );
  assert.match(
    tenantActionError(new BoopApiError(429, "limited"), "load runs"),
    /current limit/,
  );
});

test("a non-receiver throw keeps the connection hint", () => {
  assert.match(
    tenantActionError(new TypeError("Failed to fetch"), "load runs"),
    /Check your connection/,
  );
});
