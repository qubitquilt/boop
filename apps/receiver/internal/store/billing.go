package store

import (
	"context"
	"fmt"
	"time"
)

// #464: the platform-token allowance gate. Platform-mode
// tenants draw on the plan's bundled monthly budget
// (PlanSpec.PlatformTokenBudgetUSD), metered in USD of token
// cost from the same telemetry aggregation the KPI strip
// reads (TenantSpendSince), so the dashboard and the gate
// can never disagree. Exhaustion is a hard stop: no metered
// or soft overage. BYOK mode has no allowance cap.

// TenantHasBYOK reports whether the tenant carries a BYOK
// substrate: a stored tenant secret (the BOOP-293 OpenRouter
// key store), the legacy tenants.openrouter_api_key_enc
// column, or any provider profile row. BYOK means any of
// these (#464 decision).
func (s *Store) TenantHasBYOK(ctx context.Context, tenantID string) (bool, error) {
	var has bool
	err := s.db.QueryRowContext(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM tenant_secrets
			WHERE tenant_id = $1 AND kind = 'openrouter'
		) OR EXISTS (
			SELECT 1 FROM tenants
			WHERE id = $1 AND openrouter_api_key_enc IS NOT NULL
		) OR EXISTS (
			SELECT 1 FROM tenant_provider_profiles WHERE tenant_id = $1
		)
	`, tenantID).Scan(&has)
	if err != nil {
		return false, fmt.Errorf("store: tenant has byok: %w", err)
	}
	return has, nil
}

// PlatformBudget is one tenant's allowance state for the
// current calendar month (UTC).
type PlatformBudget struct {
	// Mode is the tenant's effective billing mode.
	Mode BillingMode
	// BudgetUSD is the plan's bundled allowance. 0 means
	// per-contract on Enterprise (operator-set, never
	// exhausted by the ladder gate).
	BudgetUSD float64
	// SpentUSD is this month's platform-token spend in USD
	// of token cost, from per-run telemetry.
	SpentUSD float64
	// Exhausted is true when a platform-mode tenant's spend
	// has reached a positive budget: the hard stop.
	Exhausted bool
}

// PlatformBudgetFor resolves a tenant's allowance state as
// of now (the calendar month containing now, UTC).
func (s *Store) PlatformBudgetFor(ctx context.Context, t Tenant, now time.Time) (PlatformBudget, error) {
	budget := PlatformBudget{
		Mode:      t.EffectiveBillingMode(),
		BudgetUSD: float64(PlanSpecFor(t.Plan).PlatformTokenBudgetUSD),
	}
	if budget.Mode != BillingModePlatform || budget.BudgetUSD <= 0 {
		return budget, nil
	}
	monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	spent, err := s.TenantSpendSince(ctx, t.ID, monthStart, now)
	if err != nil {
		return PlatformBudget{}, err
	}
	budget.SpentUSD = spent
	budget.Exhausted = spent >= budget.BudgetUSD
	return budget, nil
}
