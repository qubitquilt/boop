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
// compute-once-at-runStages step (state.runBudget) and the log line.

import type { RunBudget } from "../types.ts";

// The end-of-run work that must never be skipped: the summary POST,
// the inlines POST, the status-comment PATCH, and the telemetry
// flush. A stage that would eat this reserve is skipped rather than
// risk the Job's deadline killing the pod mid-POST — the two runs on
// 2026-10-29 (boop-qubitquilt-boop-776-9ade309, 777-8dda045) died
// with a completed pipeline and one POST to go.
export const REVIEW_BUDGET_RESERVE_MS = 150_000;

// The floor for a budget-tightened per-call SDK ceiling. A remaining
// budget smaller than this cannot fit a useful call; the floor just
// keeps the ceiling from collapsing to milliseconds and aborting a
// call before its request was even sent.
export const MIN_CALL_CEILING_MS = 10_000;

// The budget clock's origin. The Job's activeDeadlineSeconds counts
// from the Job's start — pod scheduling, image pull, token minting,
// and the repo clone all sit ahead of runStages — so a budget
// anchored at runStages entry would start counting after the boot
// work had already spent real wall time, and a slow boot would eat
// the reserve that narrate + the summary POST need. Module load is
// the first instant the runner process controls, so it is the
// closest anchor to the Job's own origin the runner can observe.
//
// The name says what the value is: the instant this module was
// evaluated. It is not the process's own start — the runtime boots
// first, then loads the runner's module graph — and calling it
// BOOT claimed a precision the value never had.
export const MODULE_LOAD_AT_MS = Date.now();

/**
 * computeRunBudget turns the Job's activeDeadlineSeconds (the
 * receiver forwards it as ctx.jobDeadlineSecs) into the budget the
 * stage pipeline can spend. Null when the deadline was not
 * forwarded (local runs, an older receiver) — stages then always
 * run. The reserve is already subtracted: a stage compares
 * remainingBudgetMs against its own worst case, not against the
 * full deadline. The clock anchors at module load, not at the call
 * site — the Job's deadline counts from pod start, and the boot work
 * between the two must spend the same budget the stages do. There is
 * no runner-side cap: the receiver's resolveJobDeadlineSecs is the
 * one deadline decision (review kind, tenant override) and the
 * runner budgets what the receiver granted — capping here would
 * re-impose the 30-min first-review default on the 45-min re-review
 * Jobs the fix created and starve narrate of time the Job still
 * had.
 */
export function computeRunBudget(
  deadlineSecs: number,
  now: number = MODULE_LOAD_AT_MS,
): RunBudget | null {
  if (!Number.isFinite(deadlineSecs) || deadlineSecs <= 0) return null;
  const budgetMs = deadlineSecs * 1000 - REVIEW_BUDGET_RESERVE_MS;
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
