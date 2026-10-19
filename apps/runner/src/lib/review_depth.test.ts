// BOOP-329: the review-depth tests.
//
// The depth picker is a pure function, so these pin its contract:
// the size bands, the risk floor, the plan cap, and the budget
// each tier allows.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEPTH_EXPERT_BUDGET,
  LARGE_DIFF_FILES,
  SMALL_DIFF_FILES,
  capDepth,
  depthExpertBudget,
  isReviewDepth,
  isRiskyPath,
  selectReviewDepth,
} from "./review_depth.ts";

test("a small change set is reviewed at base", () => {
  const choice = selectReviewDepth({ files: 2, changedLines: 40, risky: false });
  assert.equal(choice.depth, "base");
  assert.match(choice.reason, /small-diff band/);
});

test("a change set past the small band is reviewed at plus", () => {
  const choice = selectReviewDepth({
    files: SMALL_DIFF_FILES + 1,
    changedLines: 10,
    risky: false,
  });
  assert.equal(choice.depth, "plus");
});

test("a change set past the large band is reviewed at apex", () => {
  const choice = selectReviewDepth({
    files: LARGE_DIFF_FILES + 1,
    changedLines: 10,
    risky: false,
  });
  assert.equal(choice.depth, "apex");
  assert.match(choice.reason, /large-diff band/);
});

test("a risky path raises the floor above base", () => {
  const choice = selectReviewDepth({ files: 1, changedLines: 5, risky: true });
  assert.equal(choice.depth, "plus");
  assert.match(choice.reason, /risky path/);
});

test("a large risky change set is still apex", () => {
  const choice = selectReviewDepth({
    files: LARGE_DIFF_FILES + 1,
    changedLines: 10,
    risky: true,
  });
  assert.equal(choice.depth, "apex");
});

test("the plan caps the chosen depth", () => {
  assert.equal(capDepth("apex", "base"), "base");
  assert.equal(capDepth("apex", "plus"), "plus");
  assert.equal(capDepth("base", "apex"), "base");
  assert.equal(capDepth("plus", "plus"), "plus");
  // No cap known: the choice stands.
  assert.equal(capDepth("apex", null), "apex");
  assert.equal(capDepth("apex", undefined), "apex");
});

test("the risk list names the paths that deserve a deeper review", () => {
  assert.equal(isRiskyPath("src/auth/session.ts"), true);
  assert.equal(isRiskyPath("internal/crypto/keys.go"), true);
  assert.equal(isRiskyPath("db/migrations/0042_add_users.sql"), true);
  assert.equal(isRiskyPath(".github/workflows/deploy.yml"), true);
  assert.equal(isRiskyPath("src/buttons.tsx"), false);
  assert.equal(isRiskyPath(""), false);
});

test("only the three tiers are depths", () => {
  assert.equal(isReviewDepth("base"), true);
  assert.equal(isReviewDepth("plus"), true);
  assert.equal(isReviewDepth("apex"), true);
  assert.equal(isReviewDepth("apocalypse"), false);
  assert.equal(isReviewDepth(""), false);
  assert.equal(isReviewDepth(undefined), false);
});

test("each tier has an expert budget, and a deeper tier allows more", () => {
  assert.equal(depthExpertBudget("base"), DEPTH_EXPERT_BUDGET.base);
  assert.equal(depthExpertBudget("plus"), DEPTH_EXPERT_BUDGET.plus);
  assert.equal(depthExpertBudget("apex"), DEPTH_EXPERT_BUDGET.apex);
  assert.ok(DEPTH_EXPERT_BUDGET.base < DEPTH_EXPERT_BUDGET.plus);
  assert.ok(DEPTH_EXPERT_BUDGET.plus < DEPTH_EXPERT_BUDGET.apex);
});
