// BOOP-455: the run's wall-clock budget.
//
// A re-review of a PR with prior findings can outlive the Job's
// `activeDeadlineSeconds` and get killed before it posts the review
// summary — the pipeline's work is lost even when it ran to
// completion. The runner therefore receives the Job's deadline
// (BOOP_JOB_DEADLINE_SECS, stamped by the receiver from the same
// value it puts on the Job spec) and budgets its own wall time:
// optional polish stages — adversary-traps generation, the STE
// polisher loop — skip when the remaining budget runs low and the
// pipeline goes straight to narrate + the summary POST.
//
// This module is the shared low-level half: the stage modules
// (workflow_findings_stages.ts, workflow_end_stages.ts) cannot
// import workflow.ts (the orchestrator imports them), so the
// constants and the helpers live here. workflow.ts owns the
// compute-once-at-boot step (state.runBudget) and the log line.

import type { RunBudget } from "../types.ts";

// The end-of-run work that must never be skipped: the summary POST,
// the inlines POST, the status-comment PATCH, and the telemetry
// flush. A stage that would eat this reserve is skipped rather than
// risk the Job's deadline killing the pod mid-POST — the two runs on
// 2026-10-29 (boop-qubitquilt-boop-776-9ade309, 777-8dda045) died
// with a completed pipeline and one POST to go.
export const REVIEW_BUDGET_RESERVE_MS = 150_000;

// The ceiling on the computed budget. The receiver-side deadline is
// the hard kill, but a tenant override of 3600s must not let a run
// sprawl for an hour — the reserve bounds what "room for the
// pipeline" means; above the ceiling the extra time rides through
// as slack, not as permission for optional stages to run long.
export const REVIEW_BUDGET_MAX_MS = 1_800_000;

// The floor for a budget-tightened per-call SDK ceiling. A remaining
// budget smaller than this cannot fit a useful call; the floor just
// keeps the ceiling from collapsing to milliseconds and aborting a
// call before its request was even sent.
export const MIN_CALL_CEILING_MS = 10_000;

/**
 * computeRunBudget turns the Job's activeDeadlineSeconds (the
 * receiver forwards it as ctx.jobDeadlineSecs) into the budget the
 * stage pipeline can spend. Null when the deadline was not
 * forwarded (local runs, an older receiver) — stages then always
 * run. The reserve is already subtracted: a stage compares
 * remainingBudgetMs against its own worst case, not against the
 * full deadline.
 */
export function computeRunBudget(
  deadlineSecs: number,
  now: number = Date.now(),
): RunBudget | null {
  if (!Number.isFinite(deadlineSecs) || deadlineSecs <= 0) return null;
  const budgetMs = Math.min(
    deadlineSecs * 1000 - REVIEW_BUDGET_RESERVE_MS,
    REVIEW_BUDGET_MAX_MS,
  );
  if (budgetMs <= 0) {
    // A deadline inside the reserve leaves nothing to review with —
    // no budget is a more honest signal than a negative one, and
    // the stages run their normal path (a deadline that short fails
    // loudly at the Job level, which is the observable truth).
    return null;
  }
  return { startedAt: now, budgetMs };
}

/**
 * remainingBudgetMs is how much wall time the pipeline still has
 * before the reserve. Negative means the reserve itself is already
 * spent — every budget-gated stage must skip.
 */
export function remainingBudgetMs(
  budget: RunBudget,
  now: number = Date.now(),
): number {
  return budget.budgetMs - (now - budget.startedAt);
}
