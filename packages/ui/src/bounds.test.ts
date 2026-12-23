import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  CRITERION_THRESHOLD_BOUNDS,
  TENANT_ROUTING_BOUNDS_SUMMARY,
  formatCriterionThresholdRange,
  validateCriterionThreshold,
} from "./bounds";

const RUNNER_POLICY_PATH = fileURLToPath(
  new URL("../../../apps/runner/src/lib/decisions/policy.ts", import.meta.url),
);

function parseNumberConstant(source: string, name: string): number {
  const match = new RegExp(`export\\s+const\\s+${name}\\s*=\\s*([0-9.]+)`).exec(
    source,
  );
  if (!match?.[1]) {
    throw new Error(`Could not find numeric constant ${name} in policy.ts`);
  }
  return Number(match[1]);
}

describe("CRITERION_THRESHOLD_BOUNDS", () => {
  test("matches the settled platform floor, ceiling, and default", () => {
    expect(CRITERION_THRESHOLD_BOUNDS.floor).toBe(0.5);
    expect(CRITERION_THRESHOLD_BOUNDS.ceiling).toBe(0.95);
    expect(CRITERION_THRESHOLD_BOUNDS.default).toBe(0.8);
    expect(Object.isFrozen(CRITERION_THRESHOLD_BOUNDS)).toBe(true);
  });

  test("stays in sync with apps/runner/src/lib/decisions/policy.ts", () => {
    if (!existsSync(RUNNER_POLICY_PATH)) {
      return;
    }
    const source = readFileSync(RUNNER_POLICY_PATH, "utf8");
    expect(CRITERION_THRESHOLD_BOUNDS.floor).toBe(
      parseNumberConstant(source, "CRITERION_THRESHOLD_FLOOR"),
    );
    expect(CRITERION_THRESHOLD_BOUNDS.ceiling).toBe(
      parseNumberConstant(source, "CRITERION_THRESHOLD_CEILING"),
    );
    expect(CRITERION_THRESHOLD_BOUNDS.default).toBe(
      parseNumberConstant(source, "DEFAULT_CRITERION_THRESHOLD"),
    );
  });

  test("formats the inclusive range", () => {
    expect(formatCriterionThresholdRange()).toBe("[0.5, 0.95]");
  });

  test("summarizes all six tenant routing override rules", () => {
    expect(TENANT_ROUTING_BOUNDS_SUMMARY).toMatch(
      /disable a platform-enabled routing row/i,
    );
    expect(TENANT_ROUTING_BOUNDS_SUMMARY).toMatch(/may not repoint/i);
    expect(TENANT_ROUTING_BOUNDS_SUMMARY).toMatch(
      /enable a platform-disabled row/i,
    );
    expect(TENANT_ROUTING_BOUNDS_SUMMARY).toMatch(
      /platform-owned events with no profile/i,
    );
    expect(TENANT_ROUTING_BOUNDS_SUMMARY).toMatch(/unknown event routes/i);
    expect(TENANT_ROUTING_BOUNDS_SUMMARY).toMatch(/add a stage/i);
  });
});

describe("validateCriterionThreshold", () => {
  test("accepts the floor, default, and ceiling", () => {
    expect(validateCriterionThreshold(0.5)).toBeNull();
    expect(validateCriterionThreshold(0.8)).toBeNull();
    expect(validateCriterionThreshold(0.95)).toBeNull();
  });

  test("rejects values below the floor and names floor and range", () => {
    const err = validateCriterionThreshold(0.49);
    expect(err).not.toBeNull();
    expect(err).toMatch(/floor/i);
    expect(err).toMatch(/\[0\.5, 0\.95\]/);
  });

  test("rejects values above the ceiling and names ceiling and range", () => {
    const err = validateCriterionThreshold(0.96);
    expect(err).not.toBeNull();
    expect(err).toMatch(/ceiling/i);
    expect(err).toMatch(/\[0\.5, 0\.95\]/);
  });

  test("rejects non-finite numbers and names the range", () => {
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const err = validateCriterionThreshold(value);
      expect(err).not.toBeNull();
      expect(err).toMatch(/finite/i);
      expect(err).toMatch(/\[0\.5, 0\.95\]/);
    }
  });
});
