// BOOP-479 review: the receiver-failure copy table's classification.
// A service-side fault (5xx) and a refusal the receiver already gave
// (any other 4xx) must not tell the reader to check a connection that
// works; the connection hint belongs to throws that never reached the
// service. The table reads both error classes' status shape, and the
// server wrapper picks the sentence for a throw that never reached the
// browser.

import { test } from "bun:test";
import assert from "node:assert/strict";
import { BoopApiError } from "@boop/api-client";
import { ServerApiError } from "@/lib/server-api";
import {
  tenantActionError,
  tenantServerError,
} from "@/lib/action-error";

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

test("the table maps a ServerApiError too, not just BoopApiError", () => {
  // The server error class is a different class with the same status
  // shape; passing it here must not read as a connection failure.
  assert.match(
    tenantActionError(new ServerApiError(500, "store error"), "load runs"),
    /service had a problem/,
  );
  const refusal = tenantActionError(
    new ServerApiError(400, "invalid filter"),
    "load runs",
  );
  assert.match(refusal, /Refresh and try again/);
  assert.doesNotMatch(refusal, /connection/);
});

test("the server wrapper gives a throw that never reached the browser the service sentence", () => {
  for (const thrown of [
    new TypeError("fetch failed"),
    new SyntaxError("Unexpected token <"),
  ]) {
    const copy = tenantServerError(thrown, "load runs");
    assert.match(copy, /service had a problem/);
    assert.doesNotMatch(copy, /connection/);
  }
});

test("the server wrapper maps a receiver answer through the same table", () => {
  assert.match(
    tenantServerError(new ServerApiError(403, "forbidden"), "load runs"),
    /no longer have access/,
  );
  assert.match(
    tenantServerError(new ServerApiError(400, "invalid filter"), "load runs"),
    /Refresh and try again/,
  );
  assert.match(
    tenantServerError(new ServerApiError(503, "unavailable"), "load runs"),
    /service had a problem/,
  );
});
