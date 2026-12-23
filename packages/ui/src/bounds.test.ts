import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CRITERION_THRESHOLD_BOUNDS,
  TENANT_ROUTING_BOUNDS_SUMMARY,
  formatCriterionThresholdRange,
  validateCriterionThreshold,
} from "./bounds.ts";

describe("CRITERION_THRESHOLD_BOUNDS", () => {
  it("matches the settled platform floor, ceiling, and default", () => {
    assert.equal(CRITERION_THRESHOLD_BOUNDS.floor, 0.5);
    assert.equal(CRITERION_THRESHOLD_BOUNDS.ceiling, 0.95);
    assert.equal(CRITERION_THRESHOLD_BOUNDS.default, 0.8);
    assert.equal(Object.isFrozen(CRITERION_THRESHOLD_BOUNDS), true);
  });

  it("formats the inclusive range", () => {
    assert.equal(formatCriterionThresholdRange(), "[0.5, 0.95]");
  });

  it("summarizes the tenant routing override rules", () => {
    assert.match(TENANT_ROUTING_BOUNDS_SUMMARY, /disable a platform-enabled routing row/i);
    assert.match(TENANT_ROUTING_BOUNDS_SUMMARY, /may not repoint/i);
    assert.match(TENANT_ROUTING_BOUNDS_SUMMARY, /enable a platform-disabled row/i);
    assert.match(TENANT_ROUTING_BOUNDS_SUMMARY, /add a stage/i);
  });
});

describe("validateCriterionThreshold", () => {
  it("accepts the floor, default, and ceiling", () => {
    assert.equal(validateCriterionThreshold(0.5), null);
    assert.equal(validateCriterionThreshold(0.8), null);
    assert.equal(validateCriterionThreshold(0.95), null);
  });

  it("rejects values below the floor and names floor and range", () => {
    const err = validateCriterionThreshold(0.49);
    assert.ok(err !== null);
    assert.match(err, /floor/i);
    assert.match(err, /\[0\.5, 0\.95\]/);
  });

  it("rejects values above the ceiling and names ceiling and range", () => {
    const err = validateCriterionThreshold(0.96);
    assert.ok(err !== null);
    assert.match(err, /ceiling/i);
    assert.match(err, /\[0\.5, 0\.95\]/);
  });

  it("rejects non-finite numbers and names the range", () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const err = validateCriterionThreshold(value);
      assert.ok(err !== null);
      assert.match(err, /finite/i);
      assert.match(err, /\[0\.5, 0\.95\]/);
    }
  });
});
