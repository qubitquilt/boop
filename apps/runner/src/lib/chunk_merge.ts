// BOOP-300: the conservative merge for a chunked review.
//
// A chunked run produces N review results where an unchunked run
// produces one. Merging them is where a chunked review can go
// wrong: a merge that averages the chunks is less alarming than
// the worst chunk, and a merge that drops a failed chunk reports
// coverage the run never had.
//
// The reducer is therefore conservative in the direction of "say
// more, not less": findings are unioned and deduped, the score is
// the minimum, the risk is the worst, the effort is the maximum,
// and the time is the sum — PR-Agent's rule, which this module
// follows. A chunk that failed is carried in the result, never
// dropped, so the caller can report it.
//
// Like the planner, this module is pure: it reads no state, calls
// no model, and returns a new value.

import { SEVERITY_ORDER, type Finding, type LensTelemetry } from "../types.ts";
import type { ReviewChunk } from "./chunking.ts";

/** The confidence vocabulary a review carries. */
export type ReviewConfidence = "high" | "medium" | "low";

/** How a chunk's review ended. */
export type ChunkOutcome =
  | {
      ok: true;
      chunk: ReviewChunk;
      findings: Finding[];
      confidence: ReviewConfidence;
      /** The chunk's own severity, if the chunk reported one. */
      severity?: Finding["severity"];
      /** The chunk's own effort estimate, if it reported one. */
      effort?: number;
      /** Wall time the chunk took, in milliseconds. */
      durationMs?: number;
      /** The chunk's lens telemetry rows. */
      telemetry: LensTelemetry[];
      /** Experts that failed inside this chunk. */
      failedExperts: string[];
    }
  | {
      ok: false;
      chunk: ReviewChunk;
      /** Why the chunk failed. */
      error: string;
      /** Experts that failed inside this chunk. */
      failedExperts?: string[];
    };

/** The merged result of a chunked review. */
export type MergedChunkReview = {
  /** The union of the chunks' findings, deduped. */
  findings: Finding[];
  /** The lowest confidence any chunk reported. */
  confidence: ReviewConfidence;
  /** The worst severity any chunk reported. */
  severity: Finding["severity"];
  /** The largest effort any chunk estimated. */
  effort: number;
  /** The sum of the chunks' wall time, in milliseconds. */
  durationMs: number;
  /** One row per lens, with the chunks' usage summed. */
  telemetry: LensTelemetry[];
  /** Chunks that were reviewed. */
  chunksRun: number;
  /** Chunks that failed. */
  chunksFailed: number;
  /** The failed chunks and why they failed. */
  failedChunks: Array<{ index: number; paths: string[]; error: string }>;
  /** Files the reviewed chunks covered. */
  coveredPaths: string[];
  /** Files whose chunk failed — they were not covered. */
  failedChunkPaths: string[];
  /** Experts that failed, across every chunk, with the reason. */
  failedExperts: Array<{ name: string; error: string }>;
};

const CONFIDENCE_ORDER: readonly ReviewConfidence[] = ["low", "medium", "high"];

function worseConfidence(a: ReviewConfidence, b: ReviewConfidence): ReviewConfidence {
  return CONFIDENCE_ORDER.indexOf(a) <= CONFIDENCE_ORDER.indexOf(b) ? a : b;
}

function worseSeverity(a: Finding["severity"], b: Finding["severity"]): Finding["severity"] {
  // SEVERITY_ORDER is most-severe-first, so the lower index is
  // the worse severity. An unknown severity ranks last: it must
  // not outrank a real one.
  const ia = SEVERITY_ORDER.indexOf(a);
  const ib = SEVERITY_ORDER.indexOf(b);
  if (ia === -1) return b;
  if (ib === -1) return a;
  return ia <= ib ? a : b;
}

/**
 * findingKey is the dedupe key for a finding.
 *
 * The key is namespaced by the chunk the finding came from. The
 * expert parser mints a synthetic id per response
 * (`<expert>-<index>`), so two chunks produce the same id for two
 * different findings — and the merge is exactly where that would
 * collapse. The chunk is the namespace, and the reducer owns it:
 * a caller cannot forget to apply it.
 *
 * The anchor is part of the key as well, so a repeated id at two
 * different places never collapses into one. A finding with no id
 * (a third-party expert that does not mint one) falls back to the
 * expert + anchor + title, which is the same key the kill filter
 * uses to drop duplicate candidates.
 */
function findingKey(f: Finding, chunkIndex: number): string {
  const anchor = `${f.path || ""}|${f.line ?? ""}`;
  if (f.id) return `c${chunkIndex}:id:${f.id}|${anchor}`;
  const title = (f.title || "").trim().toLowerCase();
  return `c${chunkIndex}:shape:${f.expert || ""}|${anchor}|${title}`;
}

/**
 * namespacedId is the id a merged finding carries. The findings
 * that reach the narrator, the validator and the ledger must be
 * distinguishable, and two chunks can mint the same id — so the
 * merged id carries the chunk it came from.
 *
 * A finding with no id gets one from the same parts the dedupe
 * key uses (expert, anchor, title). A shorter id would give two
 * id-less findings at one anchor the same id, and every
 * downstream consumer treats the id as a primary key: one of them
 * would lose its verdict, its ledger row, or its fix.
 */
function namespacedId(f: Finding, chunkIndex: number): string {
  if (f.id) return `${chunkIndex}:${f.id}`;
  const title = (f.title || "").trim().toLowerCase();
  return `${chunkIndex}:${f.expert || "finding"}:${f.path || ""}:${f.line ?? ""}:${title}`;
}

/**
 * mergeChunkOutcomes folds the chunks' results into one review.
 *
 * The reducer never throws and never drops a chunk: an empty input
 * is an empty review, and a failed chunk is reported in
 * `failedChunks` with its paths in `failedChunkPaths`.
 */
export function mergeChunkOutcomes(outcomes: readonly ChunkOutcome[]): MergedChunkReview {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const telemetry = new Map<string, LensTelemetry>();
  const failedExperts: MergedChunkReview["failedExperts"] = [];
  const failedChunks: MergedChunkReview["failedChunks"] = [];
  const coveredPaths: string[] = [];
  const failedChunkPaths: string[] = [];

  let confidence: ReviewConfidence = "high";
  let severity: Finding["severity"] = "info";
  let effort = 0;
  let durationMs = 0;
  let chunksRun = 0;
  let chunksFailed = 0;

  for (const outcome of outcomes || []) {
    if (!outcome || !outcome.chunk) continue;
    const paths = outcome.chunk.paths || [];
    if (!outcome.ok) {
      chunksFailed++;
      failedChunks.push({
        index: outcome.chunk.index,
        paths: [...paths],
        error: outcome.error || "chunk failed",
      });
      failedChunkPaths.push(...paths);
      for (const name of outcome.failedExperts || []) {
        if (!failedExperts.some((f) => f.name === name)) {
          failedExperts.push({ name, error: outcome.error || "chunk failed" });
        }
      }
      continue;
    }
    chunksRun++;
    coveredPaths.push(...paths);
    confidence = worseConfidence(confidence, outcome.confidence);
    if (outcome.severity) severity = worseSeverity(severity, outcome.severity);
    if (typeof outcome.effort === "number" && Number.isFinite(outcome.effort)) {
      effort = Math.max(effort, outcome.effort);
    }
    if (typeof outcome.durationMs === "number" && Number.isFinite(outcome.durationMs)) {
      durationMs += Math.max(0, outcome.durationMs);
    }
    for (const f of outcome.findings || []) {
      if (!f) continue;
      const key = findingKey(f, outcome.chunk.index);
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ ...f, id: namespacedId(f, outcome.chunk.index) });
      if (f.severity) severity = worseSeverity(severity, f.severity);
    }
    for (const row of outcome.telemetry || []) {
      if (!row || !row.lens) continue;
      const existing = telemetry.get(row.lens);
      if (!existing) {
        telemetry.set(row.lens, { ...row });
        continue;
      }
      // The receiver's lens_telemetry table is UNIQUE(run_id,
      // lens): two rows for one lens break the POST. The chunks
      // ran the same lens, so their usage is summed into one row.
      existing.inputTokens += row.inputTokens || 0;
      existing.outputTokens += row.outputTokens || 0;
      existing.reasoningTokens += row.reasoningTokens || 0;
      existing.cacheReadTokens += row.cacheReadTokens || 0;
      existing.cacheWriteTokens += row.cacheWriteTokens || 0;
      existing.costUsd += row.costUsd || 0;
      existing.stepCount += row.stepCount || 0;
    }
    for (const name of outcome.failedExperts || []) {
      if (!failedExperts.some((f) => f.name === name)) {
        failedExperts.push({ name, error: "expert failed during the chunk review" });
      }
    }
  }

  return {
    findings,
    confidence,
    severity,
    effort,
    durationMs,
    telemetry: [...telemetry.values()],
    chunksRun,
    chunksFailed,
    failedChunks,
    coveredPaths,
    failedChunkPaths,
    failedExperts,
  };
}
