package store

// Tenant override bounds for criterion thresholds and routing rules
// (BOOP-563, #1073).
//
// Threshold bounds and default mirror the runner's canonical calibration
// table (`apps/runner/src/lib/decisions/policy.ts`:
// CRITERION_THRESHOLD_FLOOR, CRITERION_THRESHOLD_CEILING,
// DEFAULT_CRITERION_THRESHOLD, BOOP-552). Keep in step with that file;
// calibration changes originate there.
//
// Routing bounds define what a tenant may override in routing_rules:
//   - A tenant may disable a platform-enabled routing row.
//   - A tenant may not repoint a routing row at a different profile.
//   - A tenant may not enable a platform-disabled routing row.
//   - A tenant may not add unknown event rows or stages.

import (
	"errors"
	"fmt"
	"math"
)

// Criterion threshold bounds and default mirrored from the runner's
// canonical calibration table (`apps/runner/src/lib/decisions/policy.ts`:
// CRITERION_THRESHOLD_FLOOR, CRITERION_THRESHOLD_CEILING,
// DEFAULT_CRITERION_THRESHOLD, BOOP-552). Keep in step with that file;
// calibration changes originate there.
const (
	CriterionThresholdFloor   = 0.5
	CriterionThresholdCeiling = 0.95
	CriterionThresholdDefault = 0.8
)

// ErrThresholdOutOfBounds is returned when a criterion threshold is not
// finite or falls outside [CriterionThresholdFloor, CriterionThresholdCeiling].
var ErrThresholdOutOfBounds = errors.New("store: criterion threshold out of bounds")

// ErrRoutingBoundViolation is returned when a tenant-scoped routing rule
// write exceeds the platform's routing bounds.
var ErrRoutingBoundViolation = errors.New("store: tenant routing bound violation")

// ThresholdBounds describes the platform-enforced range and default for a
// criterion's threshold.
type ThresholdBounds struct {
	Floor   float64 `json:"floor"`
	Ceiling float64 `json:"ceiling"`
	Default float64 `json:"default"`
	Source  string  `json:"source"`
}

// RoutingBounds describes the routing_rules mutations allowed for a tenant.
type RoutingBounds struct {
	TenantMayDisableEnabledRows  bool `json:"tenant_may_disable_enabled_rows"`
	TenantMayRepointProfile      bool `json:"tenant_may_repoint_profile"`
	TenantMayEnableDisabledRows  bool `json:"tenant_may_enable_disabled_rows"`
	TenantMayAddUnknownEventRows bool `json:"tenant_may_add_unknown_event_rows"`
	TenantMayAddStages           bool `json:"tenant_may_add_stages"`
}

// TenantThresholdBounds returns the criterion threshold floor, ceiling,
// default, and canonical runner source table.
func TenantThresholdBounds() ThresholdBounds {
	return ThresholdBounds{
		Floor:   CriterionThresholdFloor,
		Ceiling: CriterionThresholdCeiling,
		Default: CriterionThresholdDefault,
		Source:  "apps/runner/src/lib/decisions/policy.ts",
	}
}

// TenantRoutingBounds returns the platform routing override policy for
// tenant-scoped routing_rules writes.
func TenantRoutingBounds() RoutingBounds {
	return RoutingBounds{
		TenantMayDisableEnabledRows:  true,
		TenantMayRepointProfile:      false,
		TenantMayEnableDisabledRows:  false,
		TenantMayAddUnknownEventRows: false,
		TenantMayAddStages:           false,
	}
}

// ValidateCriterionThreshold verifies that v is finite and within
// [CriterionThresholdFloor, CriterionThresholdCeiling]. Errors wrap
// ErrThresholdOutOfBounds and name the allowed range plus which bound
// was violated.
func ValidateCriterionThreshold(v float64) error {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return fmt.Errorf("%w: value %v is not finite; allowed range is [%.1f, %.2f]",
			ErrThresholdOutOfBounds, v, CriterionThresholdFloor, CriterionThresholdCeiling)
	}
	if v < CriterionThresholdFloor {
		return fmt.Errorf("%w: value %g is below floor %.1f; allowed range is [%.1f, %.2f]",
			ErrThresholdOutOfBounds, v, CriterionThresholdFloor, CriterionThresholdFloor, CriterionThresholdCeiling)
	}
	if v > CriterionThresholdCeiling {
		return fmt.Errorf("%w: value %g is above ceiling %.2f; allowed range is [%.1f, %.2f]",
			ErrThresholdOutOfBounds, v, CriterionThresholdCeiling, CriterionThresholdFloor, CriterionThresholdCeiling)
	}
	return nil
}
