// BOOP-471: the pre-existing section's presentation tests — the
// sibling of preexisting-section.ts (split from preexisting.test.ts on
// PR #835 review round 7, F1, so the section copy's tests live beside
// the module that owns it).

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  hasPreExistingSection,
  PREEXISTING_HEADING,
  renderPreExistingSection,
} from "./preexisting-section.ts";
import type { Finding } from "../types.ts";

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "B-1",
    expert: "security",
    severity: "blocking",
    title: "path traversal via symlink",
    body: "The extraction does not canonicalize the target path; a symlink escapes the destination.",
    path: "src/extract.go",
    line: 40,
    ...over,
  };
}

// --- renderPreExistingSection ------------------------------------------------

test("the pre-existing section renders the labeled note list (BOOP-471)", () => {
  const block = renderPreExistingSection([
    finding({ id: "sec-1", path: "src/extract.go", line: 40 }),
    finding({ id: "sec-2", path: "src/re.go", title: "", body: "first line of body\nsecond" }),
  ]);
  const headingRe = new RegExp(
    `^## ${PREEXISTING_HEADING.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
    "m",
  );
  assert.match(block, headingRe);
  assert.match(block, /- `sec-1` \(src\/extract\.go\) path traversal via symlink/);
  assert.match(block, /- `sec-2` \(src\/re\.go\) first line of body/);
  // The label states only what the mechanism knows: the code is
  // unchanged at base and the PR may still worsen it — never who
  // introduced the defect.
  assert.match(block, /text comparison, not a semantic proof/);
  assert.match(block, /may still worsen/);
  assert.doesNotMatch(block, /did not introduce|not introduced|was not introduced/);
  // No `path:line` token: postReview's placement check strips those.
  assert.doesNotMatch(block, /\.go:\d/);
});

test("the section never renders empty (BOOP-471)", () => {
  assert.equal(renderPreExistingSection([]), "");
  assert.equal(renderPreExistingSection(undefined as unknown as Finding[]), "");
});

test("hasPreExistingSection matches the exact heading line (BOOP-471)", () => {
  const block = renderPreExistingSection([finding()]);
  assert.equal(hasPreExistingSection(`## TL;DR\n\n${block}`), true);
  // Narrator prose that merely mentions the phrase does not count —
  // the same anchored-marker rule the coverage footer applies.
  assert.equal(hasPreExistingSection(`prose about ${PREEXISTING_HEADING.toLowerCase()}`), false);
  assert.equal(hasPreExistingSection(""), false);
});
