// run-stats: BOOP-135 — collect, once, the analysis-condition
// numbers BOOP-134 persists (repo size, file count, diff shape,
// structural index shape) and POST them to the receiver at
// end-of-run.
//
// No new measurements are invented: the repo shape is two cheap
// execs in the post-clone stage, the diff shape is one numstat
// exec over the range the run already reviews, and the index
// figures are read once, right after the index build. Everything is best-effort: a failed exec or
// a failed POST is a lost measurement for one run, never a
// failed review.

import { z } from "zod";
import type { TokenadeIndexStats } from "./tokenade_index.ts";
import type { ExecFileLike } from "../types.ts";

/** Figures collected during the run, threaded through State. */
export type RunStatsDraft = {
  repoSizeBytes?: number;
  fileCount?: number;
  diffFiles?: number;
  diffInsertions?: number;
  diffDeletions?: number;
  /**
   * The range the diff numbers describe, and the proof that they were
   * measured at all. The fetch stage measures the PR's full range; the
   * scope sub-stage re-measures when the scope names a different one,
   * so the numbers always describe the diff the review read.
   *
   * Absent means "not measured": a failed numstat read leaves no
   * range, which is how an empty delta (measured, and zero files) is
   * told from a read that never happened.
   */
  measuredRange?: string;
  tokenadeIndexError?: string;
  // BOOP-329: the depth tier the run was reviewed at.
  reviewDepth?: import("./review_depth.ts").ReviewDepth;
};

/** The wire shape POST /api/runs/{id}/stats accepts (BOOP-134). */
export type RunStatsReport = {
  repo_size_bytes?: number;
  file_count?: number;
  diff_files?: number;
  diff_insertions?: number;
  diff_deletions?: number;
  codegraph_initialized: boolean;
  codegraph_files?: number;
  codegraph_nodes?: number;
  codegraph_edges?: number;
  codegraph_db_bytes?: number;
  codegraph_index_ms?: number;
  codegraph_error?: string;
  review_depth?: import("./review_depth.ts").ReviewDepth;
};

/**
 * Mirrored zod schema of the receiver's runStatsRequest struct.
 * The flags zod-mirror pattern: the receiver's struct is the
 * contract, this schema pins the runner's side so a test can
 * prove the body the runner builds parses against it.
 */
export const runStatsWireSchema = z.object({
  repo_size_bytes: z.number().int().nonnegative().optional(),
  file_count: z.number().int().nonnegative().optional(),
  diff_files: z.number().int().nonnegative().optional(),
  diff_insertions: z.number().int().nonnegative().optional(),
  diff_deletions: z.number().int().nonnegative().optional(),
  codegraph_initialized: z.boolean(),
  codegraph_files: z.number().int().nonnegative().optional(),
  codegraph_nodes: z.number().int().nonnegative().optional(),
  codegraph_edges: z.number().int().nonnegative().optional(),
  codegraph_db_bytes: z.number().int().nonnegative().optional(),
  codegraph_index_ms: z.number().int().nonnegative().optional(),
  codegraph_error: z.string().optional(),
  review_depth: z.enum(["base", "plus", "apex"]).optional(),
});

type Counters = {
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  errlog?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
};

/**
 * collectRepoShape runs the two cheap execs the clone stage
 * already paid for: `git ls-files` (file count) and `du -sk`
 * (worktree size, KB -> bytes). Any failure leaves the field
 * unset — absence is information.
 */
export async function collectRepoShape(
  execFile: ExecFileLike,
  repoDir: string,
  counters: Counters = {},
): Promise<RunStatsDraft> {
  const draft: RunStatsDraft = {};
  try {
    const out = await execFile("git", ["ls-files"], {
      cwd: repoDir,
      timeout: 20_000,
      // `git ls-files` prints one line per tracked file, and a
      // monorepo can carry well over 10,000 of them. Node's default
      // 1 MB buffer overflows on those repos, and the overflow
      // arrives as "stdout maxBuffer length exceeded" — the file
      // count is then simply absent, with no hint that the repo
      // was too big rather than the count broken.
      maxBuffer: 8 << 20,
    });
    if (out && typeof out.exitCode === "number" && out.exitCode !== 0) {
      counters.errlog?.("run-stats", "git ls-files failed", { exitCode: out.exitCode });
    } else {
      const lines = String(out?.stdout ?? "").split("\n").filter(Boolean);
      draft.fileCount = lines.length;
    }
  } catch (err) {
    counters.errlog?.("run-stats", "git ls-files failed", { err: String(err instanceof Error ? err.message : err) });
  }
  try {
    const out = await execFile("du", ["-sk", repoDir], {
      timeout: 20_000,
    });
    if (out && typeof out.exitCode === "number" && out.exitCode !== 0) {
      counters.errlog?.("run-stats", "du failed", { exitCode: out.exitCode });
    } else {
      const kb = Number.parseInt(String(out?.stdout ?? "").split(/\s+/)[0] ?? "", 10);
      if (Number.isFinite(kb)) draft.repoSizeBytes = kb * 1024;
    }
  } catch (err) {
    counters.errlog?.("run-stats", "du failed", { err: String(err instanceof Error ? err.message : err) });
  }
  return draft;
}

/**
 * collectDiffShape parses `git diff --numstat <range>`. Binary
 * files report "-	-	<path>" and contribute a file to the count
 * but no insertions/deletions.
 */
export async function collectDiffShape(
  execFile: ExecFileLike,
  repoDir: string,
  range: string,
  counters: Counters = {},
): Promise<RunStatsDraft> {
  const draft: RunStatsDraft = {};
  try {
    const out = await execFile("git", ["diff", "--numstat", range], {
      cwd: repoDir,
      timeout: 20_000,
    });
    if (out && typeof out.exitCode === "number" && out.exitCode !== 0) {
      counters.errlog?.("run-stats", "numstat failed", { exitCode: out.exitCode });
      return draft;
    }
    let files = 0;
    let insertions = 0;
    let deletions = 0;
    for (const line of String(out?.stdout ?? "").split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      files += 1;
      const adds = Number.parseInt(parts[0] ?? "", 10);
      const dels = Number.parseInt(parts[1] ?? "", 10);
      if (Number.isFinite(adds)) insertions += adds;
      if (Number.isFinite(dels)) deletions += dels;
    }
    // The read worked, so the numbers are reported even when the range
    // touched no files: an empty delta is a measured zero, not a
    // missing measurement. This is the rule's one home — every caller
    // that merges this draft inherits it.
    draft.diffFiles = files;
    draft.diffInsertions = insertions;
    draft.diffDeletions = deletions;
    draft.measuredRange = range;
  } catch (err) {
    counters.errlog?.("run-stats", "numstat failed", { err: String(err instanceof Error ? err.message : err) });
  }
  return draft;
}

/**
 * buildRunStatsBody maps the collected draft + index stats onto the
 * wire shape, field by field. The `codegraph_*` wire names predate the
 * Tokenade index and are kept until the receiver migration lands; the
 * values are the Tokenade index's. No `any`: the mapping is explicit
 * and the result parses against runStatsWireSchema.
 *
 * `codegraph_initialized` means "the structural index was built for
 * this run". The index reports no edge count, so `codegraph_edges` is
 * never sent: absence is information, and a made-up 0 would not be.
 */
export function buildRunStatsBody(
  draft: RunStatsDraft | null | undefined,
  index: TokenadeIndexStats | null | undefined,
): RunStatsReport {
  const body: RunStatsReport = { codegraph_initialized: index != null };
  if (draft?.repoSizeBytes !== undefined) body.repo_size_bytes = draft.repoSizeBytes;
  if (draft?.fileCount !== undefined) body.file_count = draft.fileCount;
  if (draft?.diffFiles !== undefined) body.diff_files = draft.diffFiles;
  if (draft?.diffInsertions !== undefined) body.diff_insertions = draft.diffInsertions;
  if (draft?.diffDeletions !== undefined) body.diff_deletions = draft.diffDeletions;
  if (draft?.tokenadeIndexError !== undefined && draft.tokenadeIndexError !== "") {
    body.codegraph_error = draft.tokenadeIndexError;
  }
  if (draft?.reviewDepth !== undefined) body.review_depth = draft.reviewDepth;
  if (index) {
    body.codegraph_files = index.fileCount;
    body.codegraph_nodes = index.symbolCount;
    if (index.dbSizeBytes !== null) body.codegraph_db_bytes = index.dbSizeBytes;
    body.codegraph_index_ms = index.indexMs;
  }
  return body;
}
