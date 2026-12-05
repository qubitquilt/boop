// The repository context's loss must reach the local final summary.
//
// review.ts assembles the summary input inside main(), so nothing
// compile-time pins which context it hands over: a wrong field (say
// `omitted`, the files dropped by a cap on purpose) would make a
// lost repo skill file print "Coverage: complete" again, the symptom
// #1405 was filed for, while every test stayed green.
//
// The leg itself — the context to loss mapping, and the loss to the
// coverage claim — is executed by src/local-cli/summary.test.ts
// against a real context. What is left here is the call site: which
// context review.ts hands over, and that its result reaches the
// summary input.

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
    /resolveRunCoverage\(\{/,
    "the coverage and the loss must come from the shared resolver",
  );
  assert.match(
    review,
    /repoContext:\s*finalState\?\.repoContext,/,
    "the resolver must receive the runner's repo context",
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
  assert.doesNotMatch(
    review,
    /repoContext\?\.(omitted|skills|agentsMd)\b/,
    "the loss is the discovery failure and the unreadable count; no other field carries it",
  );
});
