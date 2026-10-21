// BOOP-124: the end-of-run structured summary artifact.
//
// Assembled from data the run already computed — verdict,
// lenses run / failed / skipped, findings by severity, files
// touched, coverage gaps, failed experts, PR classification,
// and the narrative markdown. No LLM generation step: that
// would be a new cost and a new failure mode, and the GitHub
// thread stays the canonical copy — this artifact mirrors it.
//
// The receiver parses the payload off the artifact-index POST
// and upserts pr_summaries, so the next review of the same PR
// reads it back as prior context (the production replacement
// for the local prMetaDir narrative loop, which never ran in
// production).

import type { Ctx, Deps, State } from "../types.ts";
import { changedFilesInRange } from "./codegraph.ts";
import { scopeRange } from "./diff_scope.ts";

export type SummaryArtifact = {
  head_sha: string;
  // The narrate stage's expressed confidence — the closest fact
  // the run computed for "verdict". No policy is invented here:
  // an absent review (a failed narrate) leaves it absent.
  verdict: string;
  classification?: { type: string; confidence: string } | null;
  narrative?: string;
  lenses: { run: string[]; failed: string[]; skipped: string[] };
  findings_by_severity: Record<string, number>;
  files_touched: string[];
  coverage_gaps: string[];
  failed_experts: Array<{ name: string; err: string }>;
  // BOOP-373: the retry budget could not be read, so the stages of
  // this run started with a fresh budget. The operator reads it
  // here: the run's summary is what survives the pod.
  //
  // A write that did not land is a different fact: this pod still
  // holds the count, and the budget only resets if the pod dies.
  // That case is `retry_budget_write_failed`.
  retry_budget_degraded?: boolean;
  retry_budget_write_failed?: boolean;
  recorded_at: string;
};

// buildSummaryArtifact assembles the payload from state. The
// files_touched read is the one new subprocess (a
// `git diff --name-only` over the diff range) and it runs at
// end-of-run, off the hot path; a failure degrades to an empty
// list, never a throw — the artifact must not fail a review
// that already happened.
export async function buildSummaryArtifact(
  state: State,
  ctx: Ctx,
  deps: Deps,
): Promise<SummaryArtifact> {
  const run: string[] = [];
  for (const row of state.lensTelemetry || []) {
    // `decisions:<name>` rows ride the same telemetry endpoint
    // (BOOP-90) but are not lenses.
    if (row.lens.startsWith("decisions:")) continue;
    if (!run.includes(row.lens)) run.push(row.lens);
  }
  const failed = (state.failedExperts || []).map((f) => f.name);
  const dispatched = state.dispatchedExperts || [];
  const skipped = dispatched.filter((l) => !run.includes(l) && !failed.includes(l));

  const bySeverity: Record<string, number> = {};
  for (const f of state.findings || []) {
    const key = f.severity || "info";
    bySeverity[key] = (bySeverity[key] || 0) + 1;
  }

  // BOOP-358: the scope owns the changed-file set, so the artifact
  // reports the scope's files. The git read is the fallback for a pod
  // without a scope.
  let filesTouched: string[] = ctx.scope?.changedFiles ?? [];
  const repoDir = ctx.repoDir || deps.paths?.repoDir;
  const range = scopeRange(ctx);
  // The scope's presence is what separates "no scope" from "a scope
  // that named no files". Only the first is a reason to re-read.
  if (!ctx.scope && repoDir && range && deps.execFile) {
    try {
      filesTouched = await changedFilesInRange(deps.execFile, repoDir, range);
    } catch (err) {
      deps.log?.("summary-artifact", "files-touched read failed", {
        err: String(err instanceof Error ? err.message : err),
      });
    }
  }

  const classification = state.prNarrative?.classification || state.classification || null;

  return {
    head_sha: ctx.prHeadSha || "",
    verdict: state.review?.confidence || "",
    classification: classification
      ? { type: classification.type, confidence: classification.confidence }
      : null,
    narrative: state.review?.summary || "",
    lenses: { run, failed, skipped },
    findings_by_severity: bySeverity,
    files_touched: filesTouched,
    coverage_gaps: state.review?.coverageGaps || state.coverageGaps || [],
    failed_experts: (state.failedExperts || []).map((f) => ({
      name: f.name,
      err: String(f.err instanceof Error ? f.err.message : f.err ?? ""),
    })),
    ...(state.retryBudgetDegraded ? { retry_budget_degraded: true } : {}),
    ...(state.retryBudgetWriteFailed ? { retry_budget_write_failed: true } : {}),
    recorded_at: new Date().toISOString(),
  };
}