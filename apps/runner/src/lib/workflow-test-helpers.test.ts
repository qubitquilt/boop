// Fixture drift guard (PR #777 review F1). workflow_test_helpers.ts
// sits outside the production typecheck — the same boundary the
// `*.test.ts` files sit behind — so a `Deps` field rename would
// otherwise surface only as a silent `undefined` deep inside a suite.
// This test pins the seams the fixture promises: the fields the
// executor and stages read off deps, plus the override hooks the
// suites inject through. When types.ts grows or renames a field the
// fixture provides, this test is the reminder to move both.
import { test } from "node:test";
import assert from "node:assert/strict";

import { SKILL_NAMES } from "./experts/registry.ts";
import { recordingDeps, fakeCtx, fakeOctokit, fakeReview } from "./workflow_test_helpers.ts";

// The fields every suite relies on the fixture to provide. `paths`
// carries repoDir only — the suites that need configSrc and friends
// extend it per-stage (rulesDeps, tokenadeIndexDeps).
const REQUIRED_KEYS = [
  "fs",
  "execFile",
  "jwt",
  "fetchImpl",
  "env",
  "paths",
  "log",
  "errlog",
  "postStatus",
  "cloneRepo",
  "setOctokit",
  "getOctokit",
  "decide",
  "callOpenRouter",
  "generateWalkthrough",
  "expertOverrides",
  "runSteLint",
] as const;

// The seams the pipeline calls. A drifted name here would leave the
// stage reading `undefined` and either crashing or silently skipping.
const CALLABLE_KEYS = [
  "log",
  "errlog",
  "postStatus",
  "cloneRepo",
  "setOctokit",
  "getOctokit",
  "execFile",
  "decide",
  "callOpenRouter",
  "generateWalkthrough",
  "runSteLint",
] as const;

test("recordingDeps provides every seam the suites rely on", () => {
  const deps = recordingDeps() as unknown as Record<string, unknown>;
  for (const key of REQUIRED_KEYS) {
    assert.ok(deps[key] !== undefined, `recordingDeps is missing deps.${key}`);
  }
  for (const key of CALLABLE_KEYS) {
    assert.equal(typeof deps[key], "function", `deps.${key} must stay callable`);
  }
  // The default expert override map covers the whole skill menu, so a
  // stage dispatching an expert the fixture does not know about fails
  // here instead of silently running the real SDK path.
  assert.deepEqual(
    Object.keys(deps.expertOverrides as Record<string, unknown>).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [...SKILL_NAMES].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );
});

test("the shared ctx and review fixtures carry the fields suites spread", () => {
  for (const key of [
    "prOwner",
    "prRepo",
    "prNumber",
    "prHeadSha",
    "statusCommentId",
  ]) {
    assert.ok(
      (fakeCtx as unknown as Record<string, unknown>)[key] !== undefined,
      `fakeCtx is missing ctx.${key}`,
    );
  }
  const review = fakeReview() as unknown as Record<string, unknown>;
  for (const key of ["summary", "inlineComments", "confidence"]) {
    assert.ok(review[key] !== undefined, `fakeReview is missing review.${key}`);
  }
});

test("fakeOctokit records the comment calls the stages post", () => {
  const octokit = fakeOctokit() as unknown as {
    calls: Record<string, unknown[]>;
    rest: { issues: { createComment: (args: unknown) => Promise<unknown> } };
  };
  assert.deepEqual(Object.keys(octokit.calls).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["createComment", "createReviewComment"]);
  const payload = { body: "hello" };
  return octokit.rest.issues.createComment(payload).then(() => {
    assert.deepEqual(octokit.calls.createComment, [payload]);
  });
});
