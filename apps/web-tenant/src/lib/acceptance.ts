import { acceptanceOutcome, type AcceptanceCriterion } from "@boop/ui";
import type {
  AcceptanceResult,
  GoalState,
} from "@boop/api-client/tenant";

/**
 * Shared acceptance projections for the tenant console (BOOP-556, #1066).
 *
 * The PR hub, the run detail's Summary tab, and the goal pages all read
 * the same `AcceptanceResult` rows through `AcceptanceStrip` and the
 * same outcome helper, so the verdict and the goal's progress cannot
 * drift apart.
 */

export function acceptanceCriteriaFromResults(
  results: readonly AcceptanceResult[],
): AcceptanceCriterion[] {
  return results.map((r) => ({
    dimension: r.dimension,
    question: r.question,
    threshold: r.threshold,
    confidence: r.confidence ?? undefined,
    met: r.met,
    evidence: r.evidence,
  }));
}

/**
 * Derive a goal's criteria progress from recorded acceptance results.
 * An unmeasured criterion is not met and is not a failure; a measured
 * criterion under its threshold is a failure, which blocks the goal.
 */
export function goalAcceptanceProgress(
  results: readonly AcceptanceResult[],
): { met: number; total: number; blocked: boolean } {
  const criteria = acceptanceCriteriaFromResults(results);
  let met = 0;
  let blocked = false;
  for (const criterion of criteria) {
    const outcome = acceptanceOutcome(criterion);
    if (outcome === "met") met += 1;
    if (outcome === "not-met") blocked = true;
  }
  return { met, total: criteria.length, blocked };
}

/**
 * The goal's displayed state. A failed criterion reads "Blocked" while
 * the workspace's stored state stays authoritative: the console never
 * sets `met` or `abandoned` on its own, and never mutates stored state
 * to reflect a derived reading.
 */
export function displayGoalState(
  stored: GoalState,
  progress: { blocked: boolean },
): GoalState {
  if (progress.blocked && stored !== "met" && stored !== "abandoned") {
    return "blocked";
  }
  return stored;
}
