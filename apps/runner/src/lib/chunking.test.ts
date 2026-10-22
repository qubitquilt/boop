// BOOP-300: the chunk planner's tests.
//
// The planner is pure, so these pin its contract rather than its
// implementation: the packing order, the budgets, the two rules
// that keep a chunked review honest (a file is never split, and
// what the budget cannot cover is reported rather than dropped),
// and the coverage block the summary carries.

import assert from "node:assert/strict";
import { test } from "node:test";
import { selectFiles, type SelectionInput } from "./selection.ts";
import {
  CHUNK_COVERAGE_MARKER,
  DEFAULT_CHUNK_OPTIONS,
  DEFAULT_CHUNK_TIME_BUDGET_MS,
  chunkOptionsFromEnv,
  chunkTimeBudgetMs,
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

// --- BOOP-300 review round 1: the env reader and the unsized file ---

test("the chunk budgets come from the environment (BOOP-300)", () => {
  assert.deepEqual(
    chunkOptionsFromEnv({
      BOOP_CHUNK_MAX_FILES: "5",
      BOOP_CHUNK_MAX_LINES: "500",
      BOOP_CHUNK_MAX_CHUNKS: "2",
    }),
    { maxFilesPerChunk: 5, maxChangedLinesPerChunk: 500, maxChunks: 2 },
  );
});

test("an unusable budget falls back to the default (BOOP-300)", () => {
  // A typo in the deployment must not make every change set one
  // enormous chunk — the default is the safe answer.
  const cases: Array<Record<string, string | undefined>> = [
    {},
    { BOOP_CHUNK_MAX_FILES: "" },
    { BOOP_CHUNK_MAX_FILES: "many" },
    { BOOP_CHUNK_MAX_FILES: "0" },
    { BOOP_CHUNK_MAX_FILES: "-3" },
  ];
  for (const env of cases) {
    assert.deepEqual(
      chunkOptionsFromEnv(env),
      {
        maxFilesPerChunk: DEFAULT_CHUNK_OPTIONS.maxFilesPerChunk,
        maxChangedLinesPerChunk: DEFAULT_CHUNK_OPTIONS.maxChangedLinesPerChunk,
        maxChunks: DEFAULT_CHUNK_OPTIONS.maxChunks,
      },
      `env ${JSON.stringify(env)} must fall back to the defaults`,
    );
  }
});

test("the default budgets split a wide change set (BOOP-300)", () => {
  // The default split is the claim the fallback makes, so it is
  // asserted on a real input rather than on the constant.
  const wide = Array.from({ length: 40 }, (_, i) => ({
    path: `src/file-${i}.ts`,
    changedLines: 10,
  }));
  const plan = planChunks(wide, chunkOptionsFromEnv({}));
  assert.ok(plan.chunks.length > 1, "the default budgets must split 40 files");
  for (const chunk of plan.chunks) {
    assert.ok(
      chunk.paths.length <= DEFAULT_CHUNK_OPTIONS.maxFilesPerChunk,
      "no chunk may hold more files than the file budget",
    );
    assert.ok(
      chunk.changedLines <= DEFAULT_CHUNK_OPTIONS.maxChangedLinesPerChunk,
      "no chunk may hold more changed lines than the line budget",
    );
  }
});

test("an unsized file is reviewed on its own (BOOP-300)", () => {
  // A file the planner could not measure must not be packed in
  // with others: the line budget would not bind on it.
  const plan = planChunks(
    [
      { path: "unsized.ts" },
      { path: "small.ts", changedLines: 10 },
      { path: "other.ts", changedLines: 10 },
    ],
    { maxFilesPerChunk: 20, maxChangedLinesPerChunk: 800, maxChunks: 6 },
  );
  assert.deepEqual(plan.chunks[0]!.paths, ["unsized.ts"]);
  assert.deepEqual(plan.chunks[1]!.paths, ["small.ts", "other.ts"]);
});

test("the selection's decisions feed the planner without a gap (BOOP-300)", () => {
  // The seam: the selection measures the file sizes, the planner
  // packs by them. A decision that lost its size would pack as a
  // zero-line file, so the planner must see the real number.
  const inputs: SelectionInput[] = [
    { path: "src/a.ts", size: { added: 40, deleted: 10, binary: false }, status: "M" },
    { path: "src/b.ts", size: { added: 30, deleted: 5, binary: false }, status: "M" },
    { path: "src/c.ts", size: { added: 900, deleted: 100, binary: false }, status: "M" },
  ];
  const decisions = selectFiles(inputs, { include: [], exclude: [] });
  const plan = planChunks(
    decisions
      .filter((d) => d.willReview)
      .map((d) => ({ path: d.path, changedLines: d.changedLines })),
    { maxFilesPerChunk: 20, maxChangedLinesPerChunk: 800, maxChunks: 6 },
  );
  // 50 + 35 lines fit one chunk; the 1000-line file does not fit
  // beside them and gets its own.
  assert.equal(plan.chunks.length, 2);
  assert.deepEqual(plan.chunks[0]!.paths, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(plan.chunks[1]!.paths, ["src/c.ts"]);
  assert.equal(plan.chunks[0]!.changedLines, 85);
});

// --- BOOP-300 review round 2: the time budget -----------------------

test("the chunk time budget comes from the environment (BOOP-300)", () => {
  assert.equal(chunkTimeBudgetMs({ BOOP_CHUNK_TIME_BUDGET_MS: "5000" }), 5000);
});

test("an unusable time budget falls back to the default (BOOP-300)", () => {
  const cases: Array<Record<string, string | undefined>> = [
    {},
    { BOOP_CHUNK_TIME_BUDGET_MS: "" },
    { BOOP_CHUNK_TIME_BUDGET_MS: "ages" },
    { BOOP_CHUNK_TIME_BUDGET_MS: "0" },
    { BOOP_CHUNK_TIME_BUDGET_MS: "-1" },
  ];
  for (const env of cases) {
    assert.equal(
      chunkTimeBudgetMs(env),
      DEFAULT_CHUNK_TIME_BUDGET_MS,
      `env ${JSON.stringify(env)} must fall back to the default budget`,
    );
  }
});
