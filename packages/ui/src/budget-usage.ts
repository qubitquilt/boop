/**
 * Shared spend-vs-budget semantics for KPI values, budget meters, and
 * billing rows. The raw ratio drives state; only the displayed percent
 * is rounded. A value below the cap never displays as 100%, and the
 * alert threshold is distinct from the hard cap.
 */
export type BudgetUsageState = "no-budget" | "within" | "warning" | "over";

export type BudgetUsage = {
  /** Exact spend / cap ratio. Null when there is no positive cap. */
  ratio: number | null;
  /** Rounded for display; capped at 99 until spend reaches the cap. */
  displayPct: number | null;
  /** Hard-cap state: strictly over 100%, independent of alert threshold. */
  overBudget: boolean;
  /** Alert threshold state: threshold reached but not over the hard cap. */
  atAlertThreshold: boolean;
  state: BudgetUsageState;
};

export function budgetUsage(
  spend: number,
  budget: number,
  alertThresholdPct = 80,
): BudgetUsage {
  if (!Number.isFinite(budget) || budget <= 0) {
    return {
      ratio: null,
      displayPct: null,
      overBudget: false,
      atAlertThreshold: false,
      state: "no-budget",
    };
  }

  const safeSpend = Number.isFinite(spend) ? Math.max(0, spend) : 0;
  const ratio = safeSpend / budget;
  const overBudget = ratio > 1;
  const threshold = Number.isFinite(alertThresholdPct)
    ? Math.max(0, Math.min(100, alertThresholdPct)) / 100
    : 0.8;
  const atAlertThreshold = !overBudget && ratio >= threshold;
  const rounded = Math.round(ratio * 100);
  const displayPct = ratio < 1 ? Math.min(99, rounded) : rounded;

  return {
    ratio,
    displayPct,
    overBudget,
    atAlertThreshold,
    state: overBudget ? "over" : atAlertThreshold ? "warning" : "within",
  };
}
