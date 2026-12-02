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

// mergedId is the id a merged finding carries: the chunk, then
// the finding's identity (its id and its anchor).
const mergedId = (chunkIndex: number, id: string, path = "a.ts", line = 3): string =>
  `${chunkIndex}:${id}@${path}:${line}`;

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
  // The merged ids carry the chunk and the anchor, so two chunks
  // can never mint the same id.
  assert.deepEqual(merged.findings.map((f) => f.id), [mergedId(0, "f1"), mergedId(1, "f2")]);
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
  assert.deepEqual(merged.findings.map((f) => f.id), [
    mergedId(0, "correctness-0"),
    mergedId(1, "correctness-0"),
  ]);
});

test("the same id at two different anchors keeps both findings", () => {
  // Both in one chunk: the chunk is the same, so the anchor is the
  // only thing that tells them apart. Across two chunks the chunk
  // would do it, and the test would pass with the anchor dropped
  // from the key.
  const merged = mergeChunkOutcomes([
    ok({
      findings: [
        finding("f1", { path: "a.ts", line: 3 }),
        finding("f1", { path: "a.ts", line: 9 }),
        finding("f1", { path: "b.ts", line: 3 }),
      ],
    }),
  ]);
  assert.equal(merged.findings.length, 3);
  // Three findings, three ids: the validator, the ledger and the
  // fix all key on the id, so a shared one loses one of them.
  const ids = new Set(merged.findings.map((f) => f.id));
  assert.equal(ids.size, 3, "the three findings must not share an id");
});

test("a finding repeated inside one chunk is kept once", () => {
  const merged = mergeChunkOutcomes([
    ok({ findings: [finding("f1"), finding("f1"), finding("f2")] }),
  ]);
  // The chunk is part of the key, so the same id in two chunks is
  // two findings. Inside one chunk, the same id at the same place
  // is one.
  assert.equal(merged.findings.length, 2);
  assert.deepEqual(merged.findings.map((f) => f.id), [mergedId(0, "f1"), mergedId(0, "f2")]);
});

test("a finding with no id is deduped on its shape", () => {
  const anonymous = { expert: "correctness", severity: "blocking", title: "T", body: "b" } as Finding;
  // The same shape inside one chunk is one finding.
  const same = mergeChunkOutcomes([
    ok({ findings: [anonymous, { ...anonymous }] }),
  ]);
  assert.equal(same.findings.length, 1);
  // Across two chunks it is two: the chunk is part of the key.
  const merged = mergeChunkOutcomes([
    ok({ findings: [anonymous] }),
    ok({ chunk: chunk(1, "b.ts"), findings: [{ ...anonymous }] }),
  ]);
  assert.equal(merged.findings.length, 2);
});

test("two id-less findings at one anchor get different ids (BOOP-300)", () => {
  // The dedupe key folds in the title, so two id-less findings at
  // one anchor survive the merge. They must not share an id: the
  // validator, the ledger and the fix all key on it.
  const merged = mergeChunkOutcomes([
    ok({
      findings: [
        { expert: "correctness", severity: "blocking", title: "First", body: "b", path: "a.ts", line: 3 },
        { expert: "correctness", severity: "blocking", title: "Second", body: "b", path: "a.ts", line: 3 },
      ],
    }),
  ]);
  assert.equal(merged.findings.length, 2);
  const ids = new Set(merged.findings.map((f) => f.id));
  assert.equal(ids.size, 2, "two findings must not share an id");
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
  // The receiver's lens_telemetry table is UNIQUE(run_id, lens,
  // stage): two rows for the same lens at the same stage break the
  // POST, so the chunks' usage has to arrive as one row.
  const merged = mergeChunkOutcomes([
    ok({ telemetry: [telemetry("correctness", 0.5, 100)] }),
    ok({ chunk: chunk(1, "b.ts"), telemetry: [telemetry("correctness", 0.25, 50)] }),
  ]);
  assert.equal(merged.telemetry.length, 1);
  assert.equal(merged.telemetry[0]!.inputTokens, 150);
  assert.equal(merged.telemetry[0]!.costUsd, 0.75);
  assert.equal(merged.telemetry[0]!.stepCount, 2);
});

test("a failed chunk's spend row unmarks itself when another chunk ran the lens", () => {
  // A lens that failed in one chunk and ran in another contributed
  // to the review: the merged row must not stay marked failed, or
  // the summary's "lenses that ran" list would drop it.
  const failedRow = { ...telemetry("correctness", 0.1, 20), failed: true };
  const merged = mergeChunkOutcomes([
    ok({ telemetry: [failedRow] }),
    ok({ chunk: chunk(1, "b.ts"), telemetry: [telemetry("correctness", 0.25, 50)] }),
  ]);
  assert.equal(merged.telemetry.length, 1);
  assert.notEqual(merged.telemetry[0]!.failed, true);
  assert.equal(merged.telemetry[0]!.costUsd, 0.35);
  // Both chunks failing keeps the mark: nothing ran.
  const bothFailed = mergeChunkOutcomes([
    ok({ telemetry: [{ ...telemetry("correctness", 0.1, 20), failed: true }] }),
    ok({ chunk: chunk(1, "b.ts"), telemetry: [{ ...telemetry("correctness", 0.2, 30), failed: true }] }),
  ]);
  assert.equal(bothFailed.telemetry[0]!.failed, true);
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
  assert.deepEqual(merged.findings.map((f) => f.id), [mergedId(0, "f1")]);
});

test("an empty outcome list is an empty review, not a crash", () => {
  const merged = mergeChunkOutcomes([]);
  assert.deepEqual(merged.findings, []);
  assert.equal(merged.chunksRun, 0);
  assert.equal(merged.chunksFailed, 0);
  assert.equal(merged.confidence, "high");
  assert.equal(merged.severity, "info");
});
