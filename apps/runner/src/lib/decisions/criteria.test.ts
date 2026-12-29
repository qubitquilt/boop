// The criterion vocabulary's contract (BOOP-552).
//
// The dimension list is closed and the platform owns it. Two things
// have to agree with the list: the runner's own evaluation contracts
// (one per dimension) and the console-side mirror of the list, which
// is the styleguide's dimension table. The API's enum lands with the
// criterion's API shape (BOOP-551), and the same test checks it
// against this list when it does.
//
// The styleguide and the engine are in different files and different
// processes, so the agreement has to be measured somewhere, and this
// is where it is measured.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  CRITERION_DIMENSIONS,
  CRITERION_DIMENSION_CONTRACTS,
  criterionDimensionContract,
  isCriterionDimension,
} from "./criteria.ts";
import {
  CRITERION_THRESHOLD_CEILING,
  CRITERION_THRESHOLD_FLOOR,
  DEFAULT_CRITERION_THRESHOLD,
  clampCriterionThreshold,
} from "./policy.ts";
import { compareCodeUnit } from "../strings.ts";

/**
 * The styleguide's dimension table.
 *
 * The path is resolved from this file rather than from the working
 * directory, so the contract is checked the same way whether the suite
 * runs from `apps/runner` or from the repository root.
 *
 * The table is the console-side mirror of the engine's list. The
 * criterion's API shape lands with the goal endpoints that carry it
 * (BOOP-551); until then the table and the engine's list are the two
 * halves that have to agree, and this test is what says they do.
 */
const STYLEGUIDE_PATH = fileURLToPath(
  new URL("../../../../../docs/design/styleguide.md", import.meta.url),
);

/** The dimensions the styleguide's table declares. */
function styleguideDimensions(): string[] {
  const lines = readFileSync(STYLEGUIDE_PATH, "utf8").split("\n");
  const header = lines.findIndex((line) => line.startsWith("| Dimension"));
  assert.ok(header >= 0, "the styleguide has no dimension table");
  const dimensions: string[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith("|")) break;
    const cell = line.split("|")[1]?.trim() ?? "";
    if (!cell) break;
    dimensions.push(cell.replace(/`/g, ""));
  }
  return dimensions;
}

test("every dimension carries an evaluation contract", () => {
  const seen = new Set<string>();
  for (const dimension of CRITERION_DIMENSIONS) {
    assert.ok(!seen.has(dimension), `the list names ${dimension} twice`);
    seen.add(dimension);
    const contract = criterionDimensionContract(dimension);
    assert.ok(contract, `${dimension} has no evaluation contract`);
    assert.ok(contract.reads.length > 0, `${dimension} reads nothing`);
    assert.ok(contract.met.length > 0, `${dimension} says nothing a met answer means`);
  }
  assert.equal(
    CRITERION_DIMENSION_CONTRACTS.length,
    CRITERION_DIMENSIONS.length,
  );
});

test("the styleguide's dimension table is the engine's list", () => {
  assert.deepEqual(
    styleguideDimensions().sort(compareCodeUnit),
    [...CRITERION_DIMENSIONS].sort(compareCodeUnit),
  );
});

test("the threshold bounds are the documented ones", () => {
  // The policy is 0.5 to 0.95, with a default of 0.8 (BOOP-552, and
  // ADR-WORKFLOW-B-04 decision 5). These are the documented values,
  // not just values that agree with each other: changing all three
  // would still pass a test that only compared them.
  assert.equal(CRITERION_THRESHOLD_FLOOR, 0.5);
  assert.equal(CRITERION_THRESHOLD_CEILING, 0.95);
  assert.equal(DEFAULT_CRITERION_THRESHOLD, 0.8);
});

test("the threshold bounds hold the default", () => {
  assert.ok(
    CRITERION_THRESHOLD_FLOOR <= DEFAULT_CRITERION_THRESHOLD,
    "the floor is above the default",
  );
  assert.ok(
    DEFAULT_CRITERION_THRESHOLD <= CRITERION_THRESHOLD_CEILING,
    "the default is above the ceiling",
  );
  // A tenant's threshold is clamped into the bounds.
  assert.equal(clampCriterionThreshold(0.9), 0.9);
  assert.equal(clampCriterionThreshold(0.1), CRITERION_THRESHOLD_FLOOR);
  assert.equal(clampCriterionThreshold(0.99), CRITERION_THRESHOLD_CEILING);
  // A value that is not a number takes the default, not the floor.
  assert.equal(clampCriterionThreshold(Number.NaN), DEFAULT_CRITERION_THRESHOLD);
});

test("the dimension list is closed", () => {
  assert.ok(isCriterionDimension("ticket-completion"));
  assert.ok(!isCriterionDimension("not-a-dimension"));
});
