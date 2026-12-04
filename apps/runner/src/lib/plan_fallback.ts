// The plan fallback (BOOP-1377).
//
// The review's plan is a packet per concern, and every changed range
// belongs to exactly one packet. That is the coverage the whole effort
// is aimed at, and it is a mechanical property of the plan.
//
// A plan is not always producible. The survey can name no contracts, the
// assignment can name no concern bundle, and the partition can leave a
// changed range unassigned. None of those is a reason to fail a review:
// the run falls back to the chunk partition and today's skill dispatch,
// and the summary says the fallback ran.
//
// The fallback is NOT a second pipeline. It is the path the review took
// before the plan existed, reached through one branch, and the summary
// states it so a reader never mistakes a fallback review for a planned
// one.
//
// This module owns the record and the note. The record is the run's
// memory of the branch; the note is what the summary carries.

/**
 * PlanFallback is why the plan could not be produced.
 *
 * The stage names the step that failed, and the reason says what it
 * failed on. Both are read by the summary, so a reader learns which
 * step degraded the review rather than only that it did.
 */
export type PlanFallback = {
  /**
   * The step that could not produce a plan.
   *
   * - "survey": the survey named no contract card.
   * - "assignment": the concern bundle assignment could not be made.
   * - "plan": the partition produced no plan, or rejected the one it
   *   produced.
   */
  stage: "survey" | "assignment" | "plan";
  /** Why, in one clause. Never empty. */
  reason: string;
};

/**
 * PLAN_FALLBACK_MARKER is the summary block's marker.
 *
 * It is distinct from the chunk-coverage marker and from the selection
 * footer: those two answer "which files were not reviewed", and this one
 * answers "which review shape ran". All three can appear.
 */
export const PLAN_FALLBACK_MARKER = "**Review plan fallback:**";

/**
 * renderPlanFallbackNote builds the summary's fallback block.
 *
 * Empty when there is no fallback: a planned review states nothing
 * about a path it did not take.
 */
export function renderPlanFallbackNote(fallback: PlanFallback | undefined): string {
  if (!fallback) return "";
  const reason = fallback.reason.trim() || "the plan could not be produced";
  return [
    "---",
    "",
    `> ${PLAN_FALLBACK_MARKER} the review plan could not be produced (${reason}), ` +
      "so the review ran the chunk partition and the skill dispatch instead.",
  ].join("\n");
}

/** hasPlanFallback reports whether a summary already carries the block. */
export function hasPlanFallback(summary: string): boolean {
  const marker = PLAN_FALLBACK_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*>\\s*${marker}`, "m").test(summary);
}
