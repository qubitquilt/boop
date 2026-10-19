// BOOP-300: the chunk planner's tests.
//
// The planner is pure, so these pin its contract rather than its
// implementation: the packing order, the budgets, the two rules
// that keep a chunked review honest (a file is never split, and
// what the budget cannot cover is reported rather than dropped),
// and the coverage block the summary carries.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHUNK_COVERAGE_MARKER,
  DEFAULT_CHUNK_OPTIONS,
  hasChunkCoverage,
  needsChunking,
  planChunks,
  renderChunkCoverage,
  type ChunkableFile,
  type ChunkCoverage,
} from "./chunking.ts";

const files = (...specs: Array<[string, number]>): ChunkableFile[] =>
  specs.map(([path, changedLines]) => ({ path, changedLines }));

test("a change set that fits one chunk is one chunk", () => {
  const plan = planChunks(files(["a.ts", 10], ["b.ts", 20]), {
    maxFilesPerChunk: 20,
    maxChangedLinesPerChunk: 800,
    maxChunks: 6,
  });
  assert.equal(plan.chunks.length, 1);
  assert.deepEqual(plan.chunks[0]!.paths, ["a.ts", "b.ts"]);
  assert.equal(plan.chunks[0]!.changedLines, 30);
  assert.deepEqual(plan.uncovered, []);
  assert.equal(plan.totalFiles, 2);
  assert.equal(plan.totalChangedLines, 30);
});

test("the file budget splits a wide change set", () => {
  const plan = planChunks(files(["a.ts", 1], ["b.ts", 1], ["c.ts", 1]), {
    maxFilesPerChunk: 2,
    maxChangedLinesPerChunk: 800,
    maxChunks: 6,
  });
  assert.equal(plan.chunks.length, 2);
  assert.deepEqual(plan.chunks[0]!.paths, ["a.ts", "b.ts"]);
  assert.deepEqual(plan.chunks[1]!.paths, ["c.ts"]);
});

test("the line budget splits a heavy change set", () => {
  // The packing is sequential: a file joins the current chunk while
  // the chunk still fits, and starts the next one when it does not.
  // So 500 + 500 does not fit in 800, and the third file joins the
  // second chunk instead.
  const plan = planChunks(files(["a.ts", 500], ["b.ts", 500], ["c.ts", 10]), {
    maxFilesPerChunk: 20,
    maxChangedLinesPerChunk: 800,
    maxChunks: 6,
  });
  assert.equal(plan.chunks.length, 2);
  assert.deepEqual(plan.chunks[0]!.paths, ["a.ts"]);
  assert.deepEqual(plan.chunks[1]!.paths, ["b.ts", "c.ts"]);
  assert.equal(plan.chunks[1]!.changedLines, 510);
});

test("a file bigger than the line budget gets a chunk to itself", () => {
  // The file is never split and never dropped: it is exactly the
  // file whose hunks must not be truncated away.
  const plan = planChunks(files(["big.ts", 5000], ["small.ts", 10]), {
    maxFilesPerChunk: 20,
    maxChangedLinesPerChunk: 800,
    maxChunks: 6,
  });
  assert.equal(plan.chunks.length, 2);
  assert.deepEqual(plan.chunks[0]!.paths, ["big.ts"]);
  assert.deepEqual(plan.chunks[1]!.paths, ["small.ts"]);
  assert.deepEqual(plan.uncovered, []);
});

test("the chunk budget caps the plan and reports what it could not cover", () => {
  const plan = planChunks(
    files(["a.ts", 1], ["b.ts", 1], ["c.ts", 1], ["d.ts", 1], ["e.ts", 1]),
    { maxFilesPerChunk: 1, maxChangedLinesPerChunk: 800, maxChunks: 2 },
  );
  assert.equal(plan.chunks.length, 2);
  assert.deepEqual(plan.uncovered, ["c.ts", "d.ts", "e.ts"]);
  assert.equal(plan.totalFiles, 5);
});

test("the plan is deterministic: the same files give the same chunks", () => {
  const input = files(["a.ts", 5], ["b.ts", 500], ["c.ts", 5], ["d.ts", 500]);
  const first = planChunks(input, { maxFilesPerChunk: 2, maxChangedLinesPerChunk: 600 });
  const second = planChunks(input, { maxFilesPerChunk: 2, maxChangedLinesPerChunk: 600 });
  assert.deepEqual(first, second);
  assert.deepEqual(
    first.chunks.map((c) => c.paths),
    [["a.ts", "b.ts"], ["c.ts", "d.ts"]],
  );
});

test("nonsensical options fall back to the defaults", () => {
  const plan = planChunks(files(["a.ts", 1]), {
    maxFilesPerChunk: 0,
    maxChangedLinesPerChunk: -5,
    maxChunks: Number.NaN,
  });
  assert.equal(plan.chunks.length, 1);
  assert.equal(plan.chunks[0]!.paths.length, 1);
  assert.ok(DEFAULT_CHUNK_OPTIONS.maxFilesPerChunk > 0);
});

test("an empty change set plans nothing", () => {
  const plan = planChunks([]);
  assert.deepEqual(plan.chunks, []);
  assert.deepEqual(plan.uncovered, []);
  assert.equal(plan.totalFiles, 0);
  assert.equal(needsChunking([]), false);
});

test("needsChunking is true only past the first chunk", () => {
  assert.equal(needsChunking(files(["a.ts", 1])), false);
  assert.equal(
    needsChunking(files(["a.ts", 1], ["b.ts", 1]), { maxFilesPerChunk: 1 }),
    true,
  );
});

test("the coverage block states what the chunking did and did not cover", () => {
  const coverage: ChunkCoverage = {
    chunkCount: 3,
    chunksRun: 2,
    chunksFailed: 1,
    filesInScope: 40,
    filesCovered: 24,
    uncoveredPaths: ["x.ts"],
    failedChunks: [{ index: 1, error: "expert panel failed" }],
  };
  const block = renderChunkCoverage(coverage);
  assert.ok(block.includes(CHUNK_COVERAGE_MARKER));
  assert.ok(block.includes("3 chunks"));
  assert.ok(block.includes("2 were reviewed, 1 failed"));
  assert.ok(block.includes("24 of 40 changed files were covered"));
  assert.ok(block.includes("chunk 2 failed: expert panel failed"));
  assert.ok(block.includes("`x.ts`"));
  assert.equal(hasChunkCoverage(block), true);
  assert.equal(hasChunkCoverage("a summary with no coverage block"), false);
});

test("an unchunked review carries no chunk coverage block", () => {
  const coverage: ChunkCoverage = {
    chunkCount: 1,
    chunksRun: 1,
    chunksFailed: 0,
    filesInScope: 3,
    filesCovered: 3,
    uncoveredPaths: [],
    failedChunks: [],
  };
  assert.equal(renderChunkCoverage(coverage), "");
});
