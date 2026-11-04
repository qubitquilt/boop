// BOOP-479 review: the receiver-failure copy table's classification.
// A service-side fault (5xx) and a refusal the receiver already gave
// (any other 4xx) must not tell the reader to check a connection that
// works; the connection hint belongs to throws that never reached the
// service.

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

test("an unmapped 4xx is a refusal, not a connection fault", () => {
  for (const status of [400, 410, 413]) {
    const copy = tenantActionError(new BoopApiError(status, `status ${status}`), "load runs");
    assert.match(copy, /Refresh and try again/);
    assert.doesNotMatch(copy, /connection/);
  }
});

test("422 keeps the field when the receiver names one", () => {
  const named = new BoopApiError(422, "invalid", {
    field: "repo",
    message: "required",
  });
  assert.equal(tenantActionError(named, "load runs"), "repo: required");

  const unnamed = tenantActionError(new BoopApiError(422, "invalid"), "load runs");
  assert.match(unnamed, /Refresh and try again/);
  assert.doesNotMatch(unnamed, /connection/);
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
