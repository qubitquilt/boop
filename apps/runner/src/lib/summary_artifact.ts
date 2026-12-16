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
import { scopeDepsFrom, scopeForRun } from "./diff_scope.ts";
import { lensContributed } from "./lens_telemetry.ts";
import type { SummaryLintReport } from "./summary_lint.ts";

export type SummaryArtifact = {
  head_sha: string;
  // The narrate stage's expressed confidence — the closest fact
  // the run computed for "verdict". No policy is invented here:
  // an absent review (a failed narrate) leaves it absent.
  verdict: string;
  // degraded rides the round-trip (BOOP-456): a classification the
  // classifier marked degraded must come back degraded, or the
  // next run's classifierDegraded flag reads healthy off a lost
  // signal. Absent when healthy — presence is the signal.
  classification?: { type: string; confidence: string; degraded?: boolean } | null;
  narrative?: string;
  lenses: { run: string[]; failed: string[]; skipped: string[] };
  findings_by_severity: Record<string, number>;
  /**
   * The scope's changed-file set. Absent when the scope could not be
   * resolved: "we could not read the diff" and "the diff changed
   * nothing" are different facts, and the next review reads this as
   * prior context.
   */
  files_touched?: string[];
  coverage_gaps: string[];
  /**
   * BOOP-1379: the coverage the review published — the units that ran,
   * the question each one answered, the changed ranges no unit read,
   * and the concerns no unit could settle. Absent when the run
   * produced no report (a run that never reached the narrate stage).
   */
  coverage_report?: import("./reading_coverage.ts").CoverageReport;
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
  // BOOP-83: pre-post summary lint findings (hit count, samples).
  summary_lint?: SummaryLintReport;
  recorded_at: string;
};

// buildSummaryArtifact assembles the payload from state. The
// files_touched read goes through the run's scope resolver, so it
// runs at end-of-run, off the hot path. A scope that cannot be
// resolved leaves the field ABSENT, never an empty list: an empty
// list is the fact "this diff changed no files", and the next review
// reads the artifact as prior context. A failure never throws — the
// artifact must not fail a review that already happened.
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
    // A failed attempt's spend row is not a lens that ran; the
    // failed list carries it.
    if (!lensContributed(row)) continue;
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

  // BOOP-358: the scope owns the changed-file set, resolved through
  // the same resolver every other consumer uses. A pod that resumes
  // without one resolves it here; when even that fails the field stays
  // absent rather than claiming the PR touched nothing.
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));

  const classification = state.prNarrative?.classification || state.classification || null;

  return {
    head_sha: ctx.prHeadSha || "",
    verdict: state.review?.confidence || "",
    classification: classification
      ? {
          type: classification.type,
          confidence: classification.confidence,
          ...(classification.degraded === true ? { degraded: true } : {}),
        }
      : null,
    narrative: state.review?.summary || "",
    lenses: { run, failed, skipped },
    findings_by_severity: bySeverity,
    ...(scope ? { files_touched: scope.changedFiles } : {}),
    coverage_gaps: state.review?.coverageGaps || state.coverageGaps || [],
    ...(state.coverageReport ? { coverage_report: state.coverageReport } : {}),
    failed_experts: (state.failedExperts || []).map((f) => ({
      name: f.name,
      err: String(f.err instanceof Error ? f.err.message : f.err ?? ""),
    })),
    ...(state.retryBudgetDegraded ? { retry_budget_degraded: true } : {}),
    ...(state.retryBudgetWriteFailed ? { retry_budget_write_failed: true } : {}),
    ...(state.summaryLint ? { summary_lint: state.summaryLint } : {}),
    recorded_at: new Date().toISOString(),
  };
}