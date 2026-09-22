// BOOP-287 D1: lib/flags.ts accessor tests. The env stamp
// contract: BOOP_FEATURE_FLAGS_JSON carries the receiver's
// RESOLVED map (key → true); absent / empty / malformed
// resolve to an empty set and never fail a review.

import { describe, expect, test } from "bun:test";
import { isEnabled, parseFeatureFlags } from "./flags.ts";

describe("parseFeatureFlags", () => {
  test("absent / empty resolve to an empty set", () => {
    expect(parseFeatureFlags(undefined)).toEqual({});
    expect(parseFeatureFlags("")).toEqual({});
    expect(parseFeatureFlags("   ")).toEqual({});
    expect(parseFeatureFlags(null)).toEqual({});
  });

  test("the receiver's resolution shape parses", () => {
    expect(parseFeatureFlags('{"sample":true}')).toEqual({ sample: true });
    expect(parseFeatureFlags('{"sample":false}')).toEqual({ sample: false });
    expect(parseFeatureFlags('{"a":true,"b":true,"c":false}')).toEqual({
      a: true,
      b: true,
      c: false,
    });
  });

  test("malformed JSON resolves to an empty set", () => {
    expect(parseFeatureFlags("{not json")).toEqual({});
    expect(parseFeatureFlags("[1,2,3]")).toEqual({});
    expect(parseFeatureFlags("true")).toEqual({});
    expect(parseFeatureFlags("null")).toEqual({});
  });

  test("non-boolean entries are dropped, not coerced", () => {
    expect(parseFeatureFlags('{"sample":"yes","ok":true}')).toEqual({ ok: true });
    expect(parseFeatureFlags('{"n":1}')).toEqual({});
  });
});

describe("isEnabled", () => {
  test("absent is false; only true enables", () => {
    expect(isEnabled({ sample: true }, "sample")).toBe(true);
    expect(isEnabled({ sample: false }, "sample")).toBe(false);
    expect(isEnabled({}, "sample")).toBe(false);
  });
});
