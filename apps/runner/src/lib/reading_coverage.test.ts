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
  markPathReadRange,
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

// --- the paged read: coverage follows the pages, not the flag ----------

test("the pages that cover a file grant coverage for it", () => {
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 0, to: 100, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], []);
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 100, to: 250, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("the pages of a file grant coverage in any order", () => {
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 200, to: 250, totalChars: 250 });
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 0, to: 200, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("a page that starts past the first byte grants no coverage", () => {
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 150, to: 250, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], []);
  assert.deepEqual(unreadReviewedPaths(coverage, ["src/a.ts"]), ["src/a.ts"]);
});

test("a page that stops short of the end grants no coverage", () => {
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 0, to: 100, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], []);
});

test("a gapped read grants no coverage", () => {
  // The model saw the first page and the last character, and
  // nothing between them. The endpoints are covered, so a check on
  // the endpoints alone would call this a read — and the narrator's
  // nudge would stop naming a file the model saw 41% of.
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 0, to: 40, totalChars: 100 });
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 99, to: 100, totalChars: 100 });
  assert.deepEqual([...coverage.readFiles], []);
  assert.deepEqual(unreadReviewedPaths(coverage, ["src/a.ts"]), ["src/a.ts"]);
});

test("the page that closes a gapped read grants coverage", () => {
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 0, to: 40, totalChars: 100 });
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 99, to: 100, totalChars: 100 });
  // The middle page closes the hole, and the file is covered.
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 40, to: 99, totalChars: 100 });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("an empty page grants no coverage", () => {
  // A read past the end of the file saw nothing at all.
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 250, to: 250, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], []);
});
