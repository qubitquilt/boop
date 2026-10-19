// BOOP-300: the conservative merge reducer's tests.
//
// The reducer is the piece that can quietly lie: a merge that
// averages the chunks is less alarming than the worst chunk, and a
// merge that drops a failed chunk reports coverage the run never
// had. These pin both directions — the worst-wins arithmetic and
// the failure accounting.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Finding, LensTelemetry } from "../types.ts";
import { mergeChunkOutcomes, type ChunkOutcome } from "./chunk_merge.ts";
import type { ReviewChunk } from "./chunking.ts";

const chunk = (index: number, ...paths: string[]): ReviewChunk => ({
  index,
  paths,
  changedLines: 10,
});

const finding = (id: string, extra: Partial<Finding> = {}): Finding => ({
  id,
  expert: "correctness",
  severity: "follow-up",
  title: `finding ${id}`,
  body: "body",
  path: "a.ts",
  line: 3,
  ...extra,
});

const telemetry = (lens: string, costUsd: number, inputTokens: number): LensTelemetry => ({
  lens,
  model: "model-a",
  provider: "openrouter",
  inputTokens,
  outputTokens: 0,
  reasoningTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd,
  stepCount: 1,
});

const ok = (over: Partial<Extract<ChunkOutcome, { ok: true }>> = {}): ChunkOutcome => ({
  ok: true,
  chunk: chunk(0, "a.ts"),
  findings: [],
  confidence: "high",
  telemetry: [],
  failedExperts: [],
  ...over,
});

test("findings from every chunk are unioned", () => {
  const merged = mergeChunkOutcomes([
    ok({ chunk: chunk(0, "a.ts"), findings: [finding("f1")] }),
    ok({ chunk: chunk(1, "b.ts"), findings: [finding("f2")] }),
  ]);
  // The merged ids carry the chunk they came from, so two chunks
  // can never mint the same id.
  assert.deepEqual(merged.findings.map((f) => f.id), ["0:f1", "1:f2"]);
});

test("the same finding id in two chunks keeps both findings", () => {
  // The expert parser mints a synthetic id per response
  // (`<expert>-<index>`), so two chunks produce the same id for
  // two different findings. The merge must not collapse them.
  const merged = mergeChunkOutcomes([
    ok({ chunk: chunk(0, "a.ts"), findings: [finding("correctness-0")] }),
    ok({ chunk: chunk(1, "b.ts"), findings: [finding("correctness-0")] }),
  ]);
  assert.equal(merged.findings.length, 2);
  assert.deepEqual(merged.findings.map((f) => f.id), ["0:correctness-0", "1:correctness-0"]);
});

test("the same id at two different anchors keeps both findings", () => {
  const merged = mergeChunkOutcomes([
    ok({ findings: [finding("f1", { path: "a.ts", line: 3 })] }),
    ok({ chunk: chunk(1, "b.ts"), findings: [finding("f1", { path: "b.ts", line: 9 })] }),
  ]);
  assert.equal(merged.findings.length, 2);
});

test("a finding repeated inside one chunk is kept once", () => {
  const merged = mergeChunkOutcomes([
    ok({ findings: [finding("f1"), finding("f1"), finding("f2")] }),
  ]);
  // The chunk is part of the key, so the same id in two chunks is
  // two findings. Inside one chunk, the same id at the same place
  // is one.
  assert.equal(merged.findings.length, 2);
  assert.deepEqual(merged.findings.map((f) => f.id), ["0:f1", "0:f2"]);
});

test("a finding with no id is deduped on its shape", () => {
  const anonymous = { expert: "correctness", severity: "blocking", title: "T", body: "b" } as Finding;
  const merged = mergeChunkOutcomes([
    ok({ findings: [anonymous] }),
    ok({ chunk: chunk(1, "b.ts"), findings: [{ ...anonymous }] }),
  ]);
  assert.equal(merged.findings.length, 2);
});

test("the confidence is the worst any chunk reported", () => {
  const merged = mergeChunkOutcomes([
    ok({ confidence: "high" }),
    ok({ chunk: chunk(1, "b.ts"), confidence: "medium" }),
    ok({ chunk: chunk(2, "c.ts"), confidence: "low" }),
  ]);
  assert.equal(merged.confidence, "low");
});

test("the severity is the worst any chunk reported", () => {
  const merged = mergeChunkOutcomes([
    ok({ findings: [finding("f1", { severity: "optional" })] }),
    ok({ chunk: chunk(1, "b.ts"), findings: [finding("f2", { severity: "blocking" })] }),
    ok({ chunk: chunk(2, "c.ts"), findings: [finding("f3", { severity: "info" })] }),
  ]);
  assert.equal(merged.severity, "blocking");
});

test("the effort is the largest any chunk estimated and the time is the sum", () => {
  const merged = mergeChunkOutcomes([
    ok({ effort: 2, durationMs: 1000 }),
    ok({ chunk: chunk(1, "b.ts"), effort: 5, durationMs: 2500 }),
  ]);
  assert.equal(merged.effort, 5);
  assert.equal(merged.durationMs, 3500);
});

test("the lens telemetry of one lens is summed into one row", () => {
  // The receiver's lens_telemetry table is UNIQUE(run_id, lens):
  // two rows for the same lens break the POST, so the chunks'
  // usage has to arrive as one row.
  const merged = mergeChunkOutcomes([
    ok({ telemetry: [telemetry("correctness", 0.5, 100)] }),
    ok({ chunk: chunk(1, "b.ts"), telemetry: [telemetry("correctness", 0.25, 50)] }),
  ]);
  assert.equal(merged.telemetry.length, 1);
  assert.equal(merged.telemetry[0]!.inputTokens, 150);
  assert.equal(merged.telemetry[0]!.costUsd, 0.75);
  assert.equal(merged.telemetry[0]!.stepCount, 2);
});

test("a failed chunk is reported, never dropped", () => {
  const merged = mergeChunkOutcomes([
    ok({ chunk: chunk(0, "a.ts"), findings: [finding("f1")] }),
    {
      ok: false,
      chunk: chunk(1, "b.ts", "c.ts"),
      error: "expert panel failed",
      failedExperts: ["correctness"],
    },
  ]);
  assert.equal(merged.chunksRun, 1);
  assert.equal(merged.chunksFailed, 1);
  assert.equal(merged.failedChunks.length, 1);
  assert.equal(merged.failedChunks[0]!.error, "expert panel failed");
  assert.deepEqual(merged.failedChunks[0]!.paths, ["b.ts", "c.ts"]);
  assert.deepEqual(merged.failedChunkPaths, ["b.ts", "c.ts"]);
  assert.deepEqual(merged.coveredPaths, ["a.ts"]);
  assert.deepEqual(merged.failedExperts.map((f) => f.name), ["correctness"]);
  // The findings that did arrive are kept — a failed chunk does
  // not erase the rest of the review.
  assert.deepEqual(merged.findings.map((f) => f.id), ["0:f1"]);
});

test("an empty outcome list is an empty review, not a crash", () => {
  const merged = mergeChunkOutcomes([]);
  assert.deepEqual(merged.findings, []);
  assert.equal(merged.chunksRun, 0);
  assert.equal(merged.chunksFailed, 0);
  assert.equal(merged.confidence, "high");
  assert.equal(merged.severity, "info");
});
