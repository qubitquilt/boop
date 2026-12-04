// The repository context's loss must reach the local final summary.
//
// review.ts assembles the summary input inside main(), so nothing
// compile-time pins which fields it reads. A wrong field (`omitted` is
// the trap: those files were found and dropped by a cap on purpose)
// would make a lost repo skill file print "Coverage: complete" again,
// the symptom #1405 was filed for, while every test stayed green.
//
// The mapping from the repo context to the two summary fields is
// pinned by src/local-cli/summary.test.ts. This pins the wiring that
// feeds it.

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("review.ts carries the repository context's loss into the final summary", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const review = readFileSync(path.join(here, "review.ts"), "utf8");
  assert.match(
    review,
    /repoSkillLossFromContext\(\s*finalState\?\.repoContext\s*\)/,
    "the loss must be read from the runner's repo context through the shared mapping",
  );
  assert.match(
    review,
    /repoSkillDiscoveryFailed:\s*repoSkillLoss\.repoSkillDiscoveryFailed,/,
    "the discovery failure must reach the final summary input",
  );
  assert.match(
    review,
    /repoSkillFilesUnreadable:\s*repoSkillLoss\.repoSkillFilesUnreadable,/,
    "the unreadable file count must reach the final summary input",
  );
  assert.match(
    review,
    /repoSkillsLost:\s*hasRepoSkillLoss\(repoSkillLoss\),/,
    "the loss must reach the coverage resolution, or the coverage still reads complete",
  );
});
