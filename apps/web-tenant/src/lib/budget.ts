import type { TenantConfig } from "@boop/api-client/tenant";

/**
 * The tenant's alert threshold, with the server default. Home and
 * billing both render the budget meter; the parsing lives here so the
 * two cannot disagree about what "unset" means.
 */
export function budgetAlertThreshold(config: TenantConfig): number {
  const budget =
    config.budget && typeof config.budget === "object" && !Array.isArray(config.budget)
      ? (config.budget as Record<string, unknown>)
      : {};
  const threshold = budget["alert_threshold_pct"];
  return typeof threshold === "number" && Number.isFinite(threshold)
    ? threshold
    : 80;
}
