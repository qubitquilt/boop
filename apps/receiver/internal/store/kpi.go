package store

// BOOP-31: the tenant KPI block store.
//
// The home-page summary the tenant UI's KPI strip renders
// is five numbers:
//
//   - reviews_today        : the count of reviews the
//                            tenant has run today (UTC
//                            midnight to now). Reuses
//                            CountTenantReviewsToday.
//   - success_rate         : succeeded / total over the
//                            last 30 days. Defaults to 0
//                            when the window is empty.
//   - cost_this_month      : sum of telemetry.cost_usd
//                            for the tenant's runs in the
//                            calendar month (UTC).
//   - monthly_budget_usd   : the tenant's openrouter_monthly_budget_usd
//                            column (the BOOP-26 soft cap
//                            the runner enforces). The
//                            dashboard renders "spent / cap"
//                            as a progress bar.
//   - active_members       : the count of distinct
//                            user_ids in the tenant's
//                            membership rows.
//
// All five are computed from existing tables; this file
// only adds the wiring for the second half (success_rate,
// cost_this_month, monthly_budget_usd,
// active_members). CountTenantReviewsToday was added in
// BOOP-21.

import (
	"context"
	"fmt"
	"time"
)

// TenantKPI is the BOOP-31 response shape. Every field
// is a JSON-serialisable number the dashboard renders in
// the KPI strip; zero values are deliberate (a tenant
// without a budget shows 0 / 0, not "—" — the dashboard
// formats it as "no cap").
type TenantKPI struct {
	ReviewsToday     int64   `json:"reviews_today"`
	SuccessRate      float64 `json:"success_rate"`
	CostThisMonth    float64 `json:"cost_this_month"`
	MonthlyBudgetUSD float64 `json:"monthly_budget_usd"`
	ActiveMembers    int     `json:"active_members"`
}

// TenantKPIBlock computes the five-number summary the
// BOOP-31 endpoint returns. All five numbers come from
// one tenant_id; the function issues the smallest set of
// queries that can produce them (4 SELECTs: count
// reviews today, succeeded/total over the last 30 days,
// sum cost over the calendar month, count members).
//
// A transient store error on any single query is logged
// at the caller — the dashboard renders partial results
// rather than 500. Today every error is fatal so the
// handler can surface it; a future ticket that wants
// best-effort fallbacks can split this into smaller
// helpers.
func (s *Store) TenantKPIBlock(ctx context.Context, tenantID string) (TenantKPI, error) {
	if tenantID == "" {
		return TenantKPI{}, fmt.Errorf("store: TenantKPIBlock: empty tenant_id")
	}
	var out TenantKPI

	// Reviews today: the tenant usage count from UTC midnight.
	now := time.Now().UTC()
	midnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	count, err := s.CountTenantReviewsToday(ctx, tenantID, midnight)
	if err != nil {
		return TenantKPI{}, fmt.Errorf("store: kpi reviews today: %w", err)
	}
	out.ReviewsToday = count

	// Monthly budget comes from the tenant row.
	tenant, err := s.GetTenant(ctx, tenantID)
	if err != nil {
		return TenantKPI{}, fmt.Errorf("store: kpi tenant: %w", err)
	}
	if tenant.OpenRouterMonthlyBudget != nil {
		out.MonthlyBudgetUSD = *tenant.OpenRouterMonthlyBudget
	}

	// Success rate over the last 30 days. Joined on
	// telemetry so cost is computed alongside; we
	// discard the cost field here (the next query
	// re-aggregates for cost_this_month, this window).
	from30 := now.Add(-30 * 24 * time.Hour)
	summary, err := s.tenantSummarySince(ctx, tenantID, from30, now)
	if err != nil {
		return TenantKPI{}, fmt.Errorf("store: kpi success rate: %w", err)
	}
	if summary.TotalRuns > 0 {
		out.SuccessRate = float64(summary.SucceededRuns) / float64(summary.TotalRuns)
	}

	// Cost over the calendar month. The window is
	// (start of month, now) in UTC.
	monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	cost, err := s.TenantSpendSince(ctx, tenantID, monthStart, now)
	if err != nil {
		return TenantKPI{}, fmt.Errorf("store: kpi cost month: %w", err)
	}
	out.CostThisMonth = cost

	// Active members: distinct user_id count on the
	// tenant's membership rows.
	memberIDs, err := s.ListTenantMemberIDs(ctx, tenantID)
	if err != nil {
		return TenantKPI{}, fmt.Errorf("store: kpi members: %w", err)
	}
	out.ActiveMembers = len(memberIDs)

	return out, nil
}

// tenantSummarySince is the tenant-scoped mirror of
// store.Summary. The summary struct's JSON tags match
// the global /api/stats response, but we only need the
// (total, succeeded) pair here so we re-use the shape.
func (s *Store) tenantSummarySince(ctx context.Context, tenantID string, from, to time.Time) (SummaryStats, error) {
	var out SummaryStats
	err := s.db.QueryRowContext(ctx, `
		SELECT
			COUNT(*),
			COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN status = 'failed'    THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN status = 'running'   THEN 1 ELSE 0 END), 0)
		FROM runs
		WHERE tenant_id = $1
		  AND started_at >= $2 AND started_at <= $3
		  -- BOOP-143: canceled runs are not outcomes; they
		  -- stay out of every success-rate denominator.
		  AND status != 'canceled'
	`, tenantID, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano)).Scan(
		&out.TotalRuns, &out.SucceededRuns, &out.FailedRuns, &out.RunningRuns,
	)
	if err != nil {
		return SummaryStats{}, fmt.Errorf("store: tenant summary since: %w", err)
	}
	return out, nil
}

// TenantSpendSince sums telemetry.cost_usd for the tenant's
// runs in the window (runs without telemetry contribute 0).
// The BOOP-30 monthly-budget gate (webhook submit path) and
// the KPI strip's cost_this_month share this aggregation, so
// "spent / cap" on the dashboard and the pre-submit gate can
// never disagree. This is total spend across both payers:
// the tenant's own budget cap meters what the tenant pays
// either way, so BYOK rows count here. The platform
// allowance gate reads TenantPlatformSpendSince instead.
func (s *Store) TenantSpendSince(ctx context.Context, tenantID string, from, to time.Time) (float64, error) {
	var cost float64
	err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(SUM(t.cost_usd), 0)
		FROM telemetry t
		JOIN runs r ON r.id = t.run_id
		WHERE r.tenant_id = $1
		  AND r.started_at >= $2 AND r.started_at <= $3
	`, tenantID, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano)).Scan(&cost)
	if err != nil {
		return 0, fmt.Errorf("store: tenant spend since: %w", err)
	}
	return cost, nil
}

// TenantPlatformSpendSince is TenantSpendSince restricted to
// platform-token runs (telemetry.is_byok = 0), the same
// filter MeasuredPerReviewCost applies to its platform
// figures. BYOK spend never drew on the platform allowance,
// so the #464 gate and the admin billing spend read this:
// a tenant that ran BYOK mid-month and then switched to
// platform is not refused for spend that never touched the
// allowance.
func (s *Store) TenantPlatformSpendSince(ctx context.Context, tenantID string, from, to time.Time) (float64, error) {
	var cost float64
	err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(SUM(t.cost_usd), 0)
		FROM telemetry t
		JOIN runs r ON r.id = t.run_id
		WHERE r.tenant_id = $1
		  AND r.started_at >= $2 AND r.started_at <= $3
		  AND t.is_byok = 0
	`, tenantID, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano)).Scan(&cost)
	if err != nil {
		return 0, fmt.Errorf("store: tenant platform spend since: %w", err)
	}
	return cost, nil
}
