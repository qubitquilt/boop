// BOOP-287 D1: lib/flags.ts accessor tests. The env stamp
// contract: BOOP_FEATURE_FLAGS_JSON carries the receiver's
// RESOLVED map (key → true); absent / empty / malformed
// resolve to an empty set and never fail a review.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isEnabled, parseFeatureFlags } from "./flags.ts";

describe("parseFeatureFlags", () => {
  it("absent / empty resolve to an empty set", () => {
    assert.deepEqual(parseFeatureFlags(undefined), {});
    assert.deepEqual(parseFeatureFlags(""), {});
    assert.deepEqual(parseFeatureFlags("   "), {});
    assert.deepEqual(parseFeatureFlags(null), {});
  });

  it("the receiver's resolution shape parses", () => {
    assert.deepEqual(parseFeatureFlags('{"sample":true}'), { sample: true });
    assert.deepEqual(parseFeatureFlags('{"sample":false}'), { sample: false });
    assert.deepEqual(parseFeatureFlags('{"a":true,"b":true,"c":false}'), {
      a: true,
      b: true,
      c: false,
    });
  });

  it("malformed JSON resolves to an empty set", () => {
    assert.deepEqual(parseFeatureFlags("{not json"), {});
    assert.deepEqual(parseFeatureFlags("[1,2,3]"), {});
    assert.deepEqual(parseFeatureFlags("true"), {});
    assert.deepEqual(parseFeatureFlags("null"), {});
  });

  it("non-boolean entries are dropped, not coerced", () => {
    assert.deepEqual(parseFeatureFlags('{"sample":"yes","ok":true}'), { ok: true });
    assert.deepEqual(parseFeatureFlags('{"n":1}'), {});
  });
});

describe("isEnabled", () => {
  it("absent is false; only true enables", () => {
    assert.equal(isEnabled({ sample: true }, "sample"), true);
    assert.equal(isEnabled({ sample: false }, "sample"), false);
    assert.equal(isEnabled({}, "sample"), false);
  });
});
