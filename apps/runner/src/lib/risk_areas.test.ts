// BOOP-326: the risk-area domain rules.
//
// These are the parts of the risk-area feature that are NOT about
// the wire: the OVERLAP rule that decides whether a recorded bug
// location is touched by this change, the cap that keeps the
// prompt block bounded, and the changed-range collector that
// feeds the overlap.
//
// The wire contract (the reader against the receiver's literal
// response shape) lives in wave4_memory.test.ts.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  areasTouchingPath,
  buildRiskAreaBlock,
  capRiskAreas,
  RISK_AREAS_MAX_BLOCK,
} from "./risk_areas.ts";
import { changedDiffRegions, changedLineRanges, normalizeRepoPath, parseChangedDiffRegions } from "./git.ts";

test("normalizeRepoPath strips a leading ./ and a trailing slash", () => {
  assert.equal(normalizeRepoPath("./src/a.ts"), "src/a.ts");
  assert.equal(normalizeRepoPath("src/a.ts/"), "src/a.ts");
  assert.equal(normalizeRepoPath("  ./src/a.ts  "), "src/a.ts");
  assert.equal(normalizeRepoPath("/src/a.ts"), "src/a.ts");
});

test("areasTouchingPath matches on OVERLAP, not the whole file", () => {
  const areas = [
    { path: "src/a.ts", line_start: 10, line_end: 14 } as any,
  ];
  // An edit inside the recorded range fires.
  assert.equal(areasTouchingPath(areas, "src/a.ts", 12, 13).length, 1);
  // An edit just below it fires (the ranges touch).
  assert.equal(areasTouchingPath(areas, "src/a.ts", 14, 20).length, 1);
  // An edit far away in the same file does NOT fire — a whole-file
  // comparison would fire here, which is the signal becoming noise.
  assert.equal(areasTouchingPath(areas, "src/a.ts", 200, 205).length, 0);
  // A different file does not fire.
  assert.equal(areasTouchingPath(areas, "src/b.ts", 12, 13).length, 0);
  // The path spelling does not decide it.
  assert.equal(areasTouchingPath(areas, "./src/a.ts", 12, 13).length, 1);
});

test("the risk-area block is capped at RISK_AREAS_MAX_BLOCK", () => {
  // The cap is what stops the block growing with the repo's bug
  // history — it is prepended to every expert prompt. A test that
  // only asserted the constant's value would not notice the cap
  // being removed from the code that uses it.
  //
  // The assertion is on the RENDERER with the UNCAPPED list, which
  // is the production path: a test that fed the renderer an
  // already-capped list would only re-confirm the length of the
  // array it was handed, and would not notice the cap being
  // dropped from the stage.
  const many = Array.from({ length: RISK_AREAS_MAX_BLOCK + 5 }, (_, i) => ({
    path: "src/a.ts",
    line_start: i + 1,
    line_end: i + 1,
    fixing_pr: "a/b#1",
    bug_kind: "logic" as const,
    severity_at_fix: "info" as const,
  }));
  const entries = buildRiskAreaBlock(many)
    .split("\n")
    .filter((l) => l.startsWith("- **"));
  assert.equal(entries.length, RISK_AREAS_MAX_BLOCK);
  // The cap helper agrees with the renderer.
  assert.equal(capRiskAreas(many).length, RISK_AREAS_MAX_BLOCK);
});

test("RISK_AREAS_MAX_BLOCK bounds what the prompt block carries", () => {
  // The cap is prepended to every expert prompt, so it stays small
  // enough for a prompt.
  assert.ok(RISK_AREAS_MAX_BLOCK > 0);
  assert.ok(RISK_AREAS_MAX_BLOCK <= 50, "the cap stays small enough for a prompt");
});

test("changedLineRanges reads the touched ranges per path from the diff", async () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,0 +11,3 @@",
    "+added one",
    "+added two",
    "+added three",
    "@@ -100,0 +104,1 @@",
    "+added later",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -5,0 +6,1 @@",
    "+added",
  ].join("\n");
  const ranges = await changedLineRanges(
    (async () => ({ stdout: diff, exitCode: 0 })) as any,
    "/work/repo",
    "main...head",
  );
  assert.equal(ranges.size, 2);
  assert.deepEqual(ranges.get("src/a.ts"), [
    { start: 11, end: 13 },
    { start: 104, end: 104 },
  ]);
  assert.deepEqual(ranges.get("src/b.ts"), [{ start: 6, end: 6 }]);
});

test("changedLineRanges is empty on a git failure", async () => {
  const ranges = await changedLineRanges(
    (async () => {
      throw new Error("git failed");
    }) as any,
    "/work/repo",
    "main...head",
  );
  assert.equal(ranges.size, 0);
});

test("BOOP-1396: parseChangedDiffRegions and changedDiffRegions track deleted files and pure deletions separately", async () => {
  const diff = [
    "diff --git a/src/mod.ts b/src/mod.ts",
    "--- a/src/mod.ts",
    "+++ b/src/mod.ts",
    "@@ -4,0 +5,2 @@",
    "+added one",
    "+added two",
    "@@ -20,3 +22,0 @@",
    "-removed a",
    "-removed b",
    "-removed c",
    "diff --git a/src/gone.ts b/src/gone.ts",
    "deleted file mode 100644",
    "--- a/src/gone.ts",
    "+++ /dev/null",
    "@@ -1,4 +0,0 @@",
    "-line 1",
    "-line 2",
    "-line 3",
    "-line 4",
  ].join("\n");

  const parsed = parseChangedDiffRegions(diff);
  assert.deepEqual(parsed.ranges.get("src/mod.ts"), [{ start: 5, end: 6 }]);
  assert.equal(parsed.ranges.has("src/gone.ts"), false);
  assert.deepEqual(parsed.deletions.get("src/mod.ts"), [
    { oldStart: 20, oldEnd: 22, deletedFile: false },
  ]);
  assert.deepEqual(parsed.deletions.get("src/gone.ts"), [
    { oldStart: 1, oldEnd: 4, deletedFile: true },
  ]);

  const viaExec = await changedDiffRegions(
    (async () => ({ stdout: diff, exitCode: 0 })) as any,
    "/work/repo",
    "main...head",
  );
  assert.deepEqual(viaExec, parsed);
});
