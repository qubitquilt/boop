/**
 * Tenant override bounds for criterion thresholds and routing rows
 * (BOOP-552, BOOP-563).
 *
 * Threshold values mirror `apps/runner/src/lib/decisions/policy.ts`
 * (`CRITERION_THRESHOLD_FLOOR`, `CRITERION_THRESHOLD_CEILING`,
 * `DEFAULT_CRITERION_THRESHOLD`) and `apps/receiver/internal/store/bounds.go`.
 * Calibration changes originate in the runner's threshold table.
 */

export const CRITERION_THRESHOLD_BOUNDS = Object.freeze({
  floor: 0.5,
  ceiling: 0.95,
  default: 0.8,
} as const);

/**
 * Plain-language summary of what a tenant may override in the routing table.
 * Mirrors the store bounds in `apps/receiver/internal/store/routing.go` and
 * the `RoutingBounds` schema description in `apps/api/openapi.yaml`.
 */
export const TENANT_ROUTING_BOUNDS_SUMMARY =
  "A tenant may disable a platform-enabled routing row; a tenant may not repoint a routing row at a different profile, enable a platform-disabled row, override platform-owned events with no profile, add unknown event routes, or add a stage.";

/**
 * Format the inclusive criterion threshold range (for example, "[0.5, 0.95]").
 */
export function formatCriterionThresholdRange(): string {
  return `[${CRITERION_THRESHOLD_BOUNDS.floor}, ${CRITERION_THRESHOLD_BOUNDS.ceiling}]`;
}

/**
 * Validate a criterion threshold against the platform bounds.
 * Returns null when valid, or a plain-language error naming the bound
 * that broke and the allowed range.
 */
export function validateCriterionThreshold(value: number): string | null {
  const range = formatCriterionThresholdRange();
  if (!Number.isFinite(value)) {
    return `Criterion threshold must be a finite number within ${range}.`;
  }
  if (value < CRITERION_THRESHOLD_BOUNDS.floor) {
    return `Criterion threshold ${value} is below the floor (${CRITERION_THRESHOLD_BOUNDS.floor}); allowed range is ${range}.`;
  }
  if (value > CRITERION_THRESHOLD_BOUNDS.ceiling) {
    return `Criterion threshold ${value} is above the ceiling (${CRITERION_THRESHOLD_BOUNDS.ceiling}); allowed range is ${range}.`;
  }
  return null;
}
