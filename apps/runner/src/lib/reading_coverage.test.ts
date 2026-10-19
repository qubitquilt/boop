// BOOP-308: reading-coverage pre-flight.
//
// The module is pure; the tool wiring is covered by tools.test.ts.
// These cases pin the three exit-criterion behaviors:
//   - coverage is computed over the selected paths,
//   - generated files are exempt,
//   - the nudge is a single deterministic line.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  NUDGE_MAX_PATHS,
  createReadCoverage,
  isGeneratedPath,
  markAllRead,
  markPathRead,
  renderReadingCoverageNudge,
  unreadReviewedPaths,
} from "./reading_coverage.ts";

test("a fresh tracker reports every selected path unread", () => {
  const coverage = createReadCoverage();
  assert.deepEqual(
    unreadReviewedPaths(coverage, ["src/a.ts", "src/b.ts"]),
    ["src/a.ts", "src/b.ts"],
  );
});

test("read_file and path-scoped git_diff mark coverage", () => {
  const coverage = createReadCoverage();
  markPathRead(coverage, "./src/a.ts", "/work/repo");
  markPathRead(coverage, "src/b.ts", "/work/repo");
  assert.deepEqual(
    unreadReviewedPaths(coverage, ["src/a.ts", "src/b.ts", "src/c.ts"]),
    ["src/c.ts"],
  );
});

test("a whole-diff read covers every path", () => {
  const coverage = createReadCoverage();
  markAllRead(coverage);
  assert.deepEqual(unreadReviewedPaths(coverage, ["src/a.ts"]), []);
});

test("generated files are exempt from the nudge", () => {
  const coverage = createReadCoverage();
  const unread = unreadReviewedPaths(coverage, [
    "src/a.ts",
    "src/types.gen.ts",
    "web/app.min.js",
    "api/service.pb.go",
  ]);
  assert.deepEqual(unread, ["src/a.ts"]);
});

test("isGeneratedPath matches generated shapes but not hand-written sources", () => {
  assert.equal(isGeneratedPath("src/types.gen.ts"), true);
  assert.equal(isGeneratedPath("api/service.pb.go"), true);
  assert.equal(isGeneratedPath("src/client.generated.ts"), true);
  assert.equal(isGeneratedPath("src/a.ts"), false);
  assert.equal(isGeneratedPath("out/handwritten.ts"), false);
});

test("an absent tracker never nudges", () => {
  assert.deepEqual(unreadReviewedPaths(undefined, ["src/a.ts"]), []);
});

test("the nudge is deterministic, bounded, and names the gap", () => {
  const paths = Array.from({ length: NUDGE_MAX_PATHS + 3 }, (_, i) => `src/f${i}.ts`);
  const text = renderReadingCoverageNudge(paths);
  assert.match(text, /reading coverage:/);
  assert.match(text, new RegExp(`and 3 more`));
  assert.match(text, /src\/f0\.ts/);
  assert.equal(text, renderReadingCoverageNudge(paths));
  assert.equal(renderReadingCoverageNudge([]), "");
});

test("an absolute path returned by read_file still matches selection", () => {
  const coverage = createReadCoverage();
  markPathRead(coverage, "/work/repo/src/a.ts", "/work/repo");
  markPathRead(coverage, "./src/b.ts", "/work/repo");
  markPathRead(coverage, "../secrets/key.ts", "/work/repo");
  assert.deepEqual([...coverage.readFiles].sort(), ["src/a.ts", "src/b.ts"]);
});
