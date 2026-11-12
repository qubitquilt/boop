// Tests for the error-shaping helpers shared by every model call:
// the BOOP-63 failure serializer, the BOOP-386 402 classification,
// the fail-fast guard, and abort detection.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isAbortError,
  isPermanent402,
  rethrowIfPermanent402,
  serializeExpertFailure,
  type SerializedExpertFailure,
} from "./errors.ts";

test("serializeExpertFailure: round-trips a wrapped SDK Error with every field populated", () => {
  // wrapSdkError stamps statusCode, errorContentType,
  // errorBody, durationMs, raw, stackDetail onto the
  // thrown Error. serializeExpertFailure must pull all
  // six onto the output shape.
  const wrapped = Object.assign(new Error("OpenRouter completion failed (402): in_flight_budget_exhausted"), {
    name: "PaymentRequiredResponseError",
    statusCode: 402,
    errorContentType: "application/json",
    errorBody: '{"error":{"message":"in_flight_budget_exhausted"},"retryAfterMs":120000}',
    durationMs: 30_123,
    raw: '{"id":"req-abc","error":{"code":"in_flight_budget_exhausted"}}',
    stackDetail:
      "Error: OpenRouter completion failed (402)\n    at sdk.ts:443\n    at orchestrator.ts:84",
  });
  const headers = new Headers();
  headers.set("retry-after", "120");
  (wrapped as { headers?: Headers }).headers = headers;

  const out: SerializedExpertFailure = serializeExpertFailure(
    "scenario-walk",
    wrapped,
  );

  assert.equal(out.schema, "boop-expert-failure/v1");
  assert.equal(out.name, "scenario-walk");
  assert.equal(out.error.message, wrapped.message);
  assert.equal(out.error.name, "PaymentRequiredResponseError");
  assert.equal(out.error.statusCode, 402);
  assert.equal(out.error.contentType, "application/json");
  assert.equal(out.error.body, wrapped.errorBody);
  assert.equal(out.error.durationMs, 30_123);
  assert.equal(out.error.raw, wrapped.raw);
  assert.equal(out.error.stackDetail, wrapped.stackDetail);
  assert.equal(out.error.retryAfterMs, 120_000);
});

test("serializeExpertFailure: tolerates a plain Error (no SDK fields)", () => {
  // A pre-cutover dispatch (or a test that throws a raw
  // Error) only carries message + name + stack. The helper
  // must serialize cleanly without inventing SDK fields.
  const plain = new Error("synthetic failure");
  plain.name = "CustomError";
  const out = serializeExpertFailure("plain-expert", plain);
  assert.equal(out.error.message, "synthetic failure");
  assert.equal(out.error.name, "CustomError");
  assert.equal(out.error.statusCode, undefined);
  assert.equal(out.error.body, undefined);
  assert.equal(out.error.retryAfterMs, undefined);
  // stackDetail falls back to top-5-frames of `stack`.
  assert.ok(
    typeof out.error.stackDetail === "string" &&
      out.error.stackDetail.length > 0,
    "stackDetail must fall back to stack top frames",
  );
});

test("serializeExpertFailure: coerces non-Error throws (string / object / number / null)", () => {
  // The dispatch code uses `instanceof Error` checks, but JS
  // allows `throw "string"`, `throw { ... }`, etc. The
  // helper must not throw on these.
  assert.equal(
    serializeExpertFailure("string-thrower", "just a string").error.message,
    "just a string",
  );
  assert.equal(
    serializeExpertFailure("obj-thrower", { reason: "no class here" })
      .error.message,
    '{"reason":"no class here"}',
  );
  assert.equal(
    serializeExpertFailure("num-thrower", 42).error.message,
    "42",
  );
  assert.equal(
    serializeExpertFailure("null-thrower", null).error.message,
    "(unknown error)",
  );
  // Name falls back to plain "Error" when no name field is present.
  assert.equal(
    serializeExpertFailure("null-thrower", null).error.name,
    "Error",
  );
});

test("serializeExpertFailure: truncates body at 2 KB and raw at 4 KB", () => {
  const big = "x".repeat(10_000);
  const wrapped = Object.assign(new Error("big"), {
    errorBody: big,
    raw: big,
  });
  const out = serializeExpertFailure("big", wrapped);
  assert.ok(
    out.error.body !== undefined &&
      out.error.body.length <= 2_000 + "...(truncated)".length,
    "body must be truncated at 2 KB",
  );
  assert.match(out.error.body || "", /\.\.\.\(truncated\)$/);
  assert.ok(
    out.error.raw !== undefined &&
      out.error.raw.length <= 4_000 + "...(truncated)".length,
    "raw must be truncated at 4 KB",
  );
  assert.match(out.error.raw || "", /\.\.\.\(truncated\)$/);
});

test("serializeExpertFailure: parses retry-after-ms (ms variant)", () => {
  const wrapped = Object.assign(new Error("rate-limited"), {
    name: "TooManyRequestsResponseError",
    statusCode: 429,
  });
  const headers = new Headers();
  headers.set("retry-after-ms", "1500");
  (wrapped as { headers?: Headers }).headers = headers;
  const out = serializeExpertFailure("rate", wrapped);
  assert.equal(out.error.retryAfterMs, 1500);
});

test("serializeExpertFailure: parses retry-after as HTTP-date", () => {
  // RFC 7231 §7.1.3: Retry-After may be an HTTP-date. Verify
  // the helper parses it to a positive delta.
  const future = new Date(Date.now() + 60_000).toUTCString();
  const wrapped = Object.assign(new Error("rate-limited"), {
    statusCode: 429,
  });
  const headers = new Headers();
  headers.set("retry-after", future);
  (wrapped as { headers?: Headers }).headers = headers;
  const out = serializeExpertFailure("rate", wrapped);
  assert.ok(
    typeof out.error.retryAfterMs === "number" &&
      out.error.retryAfterMs > 0 &&
      out.error.retryAfterMs <= 65_000,
    `retryAfterMs must be a positive delta ≤ 65s, got ${out.error.retryAfterMs}`,
  );
});

test("isPermanent402 separates exhausted credits from a transient budget", () => {
  assert.equal(
    isPermanent402({ statusCode: 402, errorBody: '{"error":{"limit_source":"openrouter_credits"}}' }),
    true,
  );
  assert.equal(
    isPermanent402({ statusCode: 402, errorBody: '{"error":{"limit_source":"openrouter_in_flight_budget"}}' }),
    false,
  );
  assert.equal(isPermanent402({ statusCode: 500, errorBody: "openrouter_credits" }), false);
  assert.equal(isPermanent402(null), false);
});

test("rethrowIfPermanent402 stamps nonRetryable and only rethrows permanent 402s", () => {
  const logged: string[] = [];
  const transient = { statusCode: 402, errorBody: "in_flight_budget" };
  rethrowIfPermanent402(transient, () => logged.push("log"), "expert");
  assert.deepEqual(logged, []);

  const permanent = { statusCode: 402, errorBody: "limit_source: openrouter_credits" } as { nonRetryable?: boolean };
  assert.throws(() => rethrowIfPermanent402(permanent, () => logged.push("log"), "expert"), (err: unknown) => err === permanent);
  assert.equal(permanent.nonRetryable, true);
  assert.deepEqual(logged, ["log"]);
});

test("isAbortError recognises abort and timeout error names", () => {
  for (const name of ["AbortError", "TimeoutError", "RequestTimeoutError"]) {
    assert.equal(isAbortError(Object.assign(new Error("x"), { name })), true);
  }
  assert.equal(isAbortError(new Error("plain")), false);
  assert.equal(isAbortError("AbortError"), false);
});
