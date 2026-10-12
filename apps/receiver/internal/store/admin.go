package store

// BOOP-275: the platform-admin store surface — the
// aggregations the /api/admin/* endpoints read. Read-only
// plus the config-override PATCH (which delegates to the
// tenant_config PATCH with a distinct audit action).

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strconv"
	"time"
)

// PlatformKPIBlock is the GET /api/admin/metrics response
// body (BOOP-275a). Every number is platform-wide:
//
//   - active_tenants   : tenants whose paused column is 0
//   - runs_today       : runs created today (UTC midnight
//     to now), same window as the
//     tenant KPI block
//   - success_rate     : succeeded / total over the last
//     30 days (0 on an empty window)
//   - cost_today       : sum of telemetry.cost_usd for
//     runs started today
//   - mrr              : the plan ladder's list price
//     summed over non-paused tenants
//     (Enterprise counts 0 — custom
//     pricing is not a number the
//     receiver can know). The real
//     Stripe integration lands in a
//     follow-up; the ladder is what
//     the receiver itself publishes.
//   - error_budget_pct : remaining error budget against
//     a 95% success SLO, computed over
//     the same 30-day window as
//     success_rate, on the same 0-100
//     scale as byok_pct (2026 wave
//     review FU-1: one `_pct`
//     convention per response block).
//     100 on an empty window (nothing
//     burned); clamped to 0 (over
//     budget).
type PlatformKPIBlock struct {
	ActiveTenants  int       `json:"active_tenants"`
	RunsToday      int64     `json:"runs_today"`
	SuccessRate    float64   `json:"success_rate"`
	CostToday      float64   `json:"cost_today"`
	MRR            int       `json:"mrr"`
	ErrorBudgetPct float64   `json:"error_budget_pct"`
	GeneratedAt    time.Time `json:"generated_at"`
}

// platformAdminSLO is the success-rate the error budget is
// measured against. 95% matches the review-run SLO the
// runner's failure-class reporting assumes; not
// configurable because the KPI block's consumer (the
// admin UI) renders against one number.
const platformAdminSLO = 0.95

// PlatformKPIs computes the six-number platform summary.
// The function issues the smallest set of queries that can
// produce them: one tenants read (with plan prices resolved
// in Go from the ladder), one runs-today count, one
// 30-day succeeded/total pair, one cost-today sum.
func (s *Store) PlatformKPIs(ctx context.Context) (PlatformKPIBlock, error) {
	now := time.Now().UTC()
	midnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)

	// Tenants + MRR. One pass over the tenant rows; the
	// price comes from the ladder table, not SQL, so the
	// billing page and the pricing docs can never drift.
	tenants, err := s.ListTenants(ctx)
	if err != nil {
		return PlatformKPIBlock{}, fmt.Errorf("store: platform kpis tenants: %w", err)
	}
	var mrr int
	active := 0
	for _, t := range tenants {
		if t.Paused {
			continue
		}
		active++
		mrr += PlanSpecFor(t.Plan).MonthlyPriceUSD
	}

	var runsToday int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM runs WHERE started_at >= $1
	`, midnight.UTC().Format(time.RFC3339Nano)).Scan(&runsToday); err != nil {
		return PlatformKPIBlock{}, fmt.Errorf("store: platform kpis runs today: %w", err)
	}

	from30 := now.Add(-30 * 24 * time.Hour)
	var succeeded, total int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT
			COUNT(*),
			COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0)
		FROM runs
		WHERE started_at >= $1 AND started_at <= $2
		  -- BOOP-394: a canceled run is not an outcome —
		  -- counting it as a failure would lie in every
		  -- success-rate metric forever (the reason the
		  -- status exists at all).
		  AND status != 'canceled'
	`, from30.UTC().Format(time.RFC3339Nano), now.UTC().Format(time.RFC3339Nano)).Scan(&total, &succeeded); err != nil {
		return PlatformKPIBlock{}, fmt.Errorf("store: platform kpis success rate: %w", err)
	}

	costToday, err := s.PlatformSpendSince(ctx, midnight, now)
	if err != nil {
		return PlatformKPIBlock{}, fmt.Errorf("store: platform kpis cost today: %w", err)
	}

	var successRate float64
	if total > 0 {
		successRate = float64(succeeded) / float64(total)
	}
	errorBudget := 1.0
	if total > 0 {
		errorBudget = (successRate - platformAdminSLO) / (1 - platformAdminSLO)
	}
	if errorBudget > 1 {
		errorBudget = 1
	}
	if errorBudget < 0 {
		errorBudget = 0
	}

	return PlatformKPIBlock{
		ActiveTenants: active,
		RunsToday:     runsToday,
		SuccessRate:   successRate,
		CostToday:     costToday,
		MRR:           mrr,
		// 0-100 scale, matching byok_pct (FU-1).
		ErrorBudgetPct: errorBudget * 100,
		GeneratedAt:    now,
	}, nil
}

// PlatformSpendSince sums telemetry.cost_usd platform-wide
// in the window (runs without telemetry contribute 0). The
// platform mirror of TenantSpendSince.
func (s *Store) PlatformSpendSince(ctx context.Context, from, to time.Time) (float64, error) {
	var cost float64
	err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(SUM(t.cost_usd), 0)
		FROM telemetry t
		JOIN runs r ON r.id = t.run_id
		WHERE r.started_at >= $1 AND r.started_at <= $2
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano)).Scan(&cost)
	if err != nil {
		return 0, fmt.Errorf("store: platform spend since: %w", err)
	}
	return cost, nil
}

// PlatformSeriesPoint is one row of the
// /api/admin/metrics/series response (BOOP-275b):
//
//   - ts         the bucket start (UTC)
//   - runs       run count in the bucket
//   - cost       telemetry cost in the bucket
//   - errors     failed-run count in the bucket
//   - byok_pct   share of runs whose telemetry was BYOK,
//     as a percentage (0..100; 0 when the
//     bucket has no runs — "no data" and
//     "no BYOK" render the same 0 there).
type PlatformSeriesPoint struct {
	TS      time.Time `json:"ts"`
	Runs    int64     `json:"runs"`
	Cost    float64   `json:"cost"`
	Errors  int64     `json:"errors"`
	ByokPct float64   `json:"byok_pct"`
}

// PlatformSeries is the bucketed platform time series
// (BOOP-275b). The bucket vocabulary is the store's usual
// hour/day/week (StatsBucket), the same granularity the
// dashboard's time-series component reuses.
func (s *Store) PlatformSeries(ctx context.Context, from, to time.Time, bucket StatsBucket) ([]PlatformSeriesPoint, error) {
	if bucket == "" {
		bucket = BucketDay
	}
	format, err := bucketFormat(bucket)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT
			to_char(r.started_at AT TIME ZONE 'UTC', $1::text) AS bucket,
			COUNT(r.id),
			COALESCE(SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(t.cost_usd), 0),
			COALESCE(SUM(CASE WHEN t.is_byok = 1 THEN 1 ELSE 0 END), 0)
		FROM runs r
		LEFT JOIN telemetry t ON t.run_id = r.id
		WHERE r.started_at >= $2 AND r.started_at <= $3
		GROUP BY bucket
		ORDER BY bucket
	`, format, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: platform series: %w", err)
	}
	defer rows.Close()
	var out []PlatformSeriesPoint
	for rows.Next() {
		var (
			bucketStr string
			p         PlatformSeriesPoint
			byok      int64
		)
		if err := rows.Scan(&bucketStr, &p.Runs, &p.Errors, &p.Cost, &byok); err != nil {
			return nil, fmt.Errorf("store: platform series scan: %w", err)
		}
		t, err := time.Parse(bucketFormatForParse(bucket), bucketStr)
		if err != nil {
			return nil, fmt.Errorf("store: platform series parse %q: %w", bucketStr, err)
		}
		p.TS = t
		if p.Runs > 0 {
			p.ByokPct = float64(byok) / float64(p.Runs) * 100
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: platform series rows: %w", err)
	}
	return out, nil
}

// PlatformTenantRollup is one row of the
// /api/admin/metrics/by-tenant leaderboard (BOOP-275c).
// SortKey picks the leaderboard ordering at the store so
// the handler cannot re-order half-way.
type PlatformTenantRollup struct {
	TenantID    string  `json:"tenant_id"`
	DisplayName string  `json:"display_name"`
	Plan        string  `json:"plan"`
	Paused      bool    `json:"paused"`
	Runs        int64   `json:"runs"`
	Cost        float64 `json:"cost"`
	Errors      int64   `json:"errors"`
	ByokPct     float64 `json:"byok_pct"`
}

// PlatformByTenantSort is the leaderboard's sort key.
type PlatformByTenantSort string

const (
	ByTenantSortRuns   PlatformByTenantSort = "runs"
	ByTenantSortCost   PlatformByTenantSort = "cost"
	ByTenantSortErrors PlatformByTenantSort = "errors"
)

// PlatformByTenant returns the per-tenant leaderboard in
// [from, to] (BOOP-275c), descending on the chosen key.
// The tenants LEFT JOIN keeps paused and idle tenants on
// the board (a paused tenant's zero row is the reason the
// operator paused it — dropping the row hides the pause).
func (s *Store) PlatformByTenant(ctx context.Context, from, to time.Time, sort PlatformByTenantSort) ([]PlatformTenantRollup, error) {
	switch sort {
	case ByTenantSortRuns, ByTenantSortCost, ByTenantSortErrors:
	default:
		return nil, fmt.Errorf("store: PlatformByTenant: invalid sort %q", sort)
	}
	// Aggregates come from the joined runs/telemetry table;
	// the tenant attrs from the tenants row read after, so
	// the rollup query stays one statement.
	type agg struct {
		runs, failed, byok int64
		cost               float64
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT
			r.tenant_id,
			COUNT(r.id),
			COALESCE(SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(t.cost_usd), 0),
			COALESCE(SUM(CASE WHEN t.is_byok = 1 THEN 1 ELSE 0 END), 0)
		FROM runs r
		LEFT JOIN telemetry t ON t.run_id = r.id
		WHERE r.tenant_id != ''
		  AND r.started_at >= $1 AND r.started_at <= $2
		GROUP BY r.tenant_id
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: platform by-tenant: %w", err)
	}
	defer rows.Close()
	aggs := make(map[string]agg)
	for rows.Next() {
		var id string
		var a agg
		if err := rows.Scan(&id, &a.runs, &a.failed, &a.cost, &a.byok); err != nil {
			return nil, fmt.Errorf("store: platform by-tenant scan: %w", err)
		}
		aggs[id] = a
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: platform by-tenant rows: %w", err)
	}

	tenants, err := s.ListTenants(ctx)
	if err != nil {
		return nil, fmt.Errorf("store: platform by-tenant tenants: %w", err)
	}
	out := make([]PlatformTenantRollup, 0, len(tenants))
	for _, t := range tenants {
		a := aggs[t.ID]
		row := PlatformTenantRollup{
			TenantID:    t.ID,
			DisplayName: t.DisplayName,
			Plan:        string(t.Plan),
			Paused:      t.Paused,
			Runs:        a.runs,
			Cost:        a.cost,
			Errors:      a.failed,
		}
		if a.runs > 0 {
			row.ByokPct = float64(a.byok) / float64(a.runs) * 100
		}
		out = append(out, row)
	}
	sortRows(out, sort)
	return out, nil
}

// sortOrders maps the sort key onto a comparator. Descending
// everywhere: a leaderboard's top row is the leader.
func sortRows(rows []PlatformTenantRollup, sort PlatformByTenantSort) {
	less := func(i, j int) bool { return rows[i].Runs > rows[j].Runs }
	switch sort {
	case ByTenantSortCost:
		less = func(i, j int) bool { return rows[i].Cost > rows[j].Cost }
	case ByTenantSortErrors:
		less = func(i, j int) bool { return rows[i].Errors > rows[j].Errors }
	}
	// Insertion sort is O(n²) but the row count is the
	// tenant count (tens to a few hundred), so the
	// comparator swap loop is allocation-free and fast
	// at this scale.
	for i := 1; i < len(rows); i++ {
		for j := i; j > 0 && less(j, j-1); j-- {
			rows[j], rows[j-1] = rows[j-1], rows[j]
		}
	}
}

// PlatformBillingRow is one tenant's row of GET
// /api/admin/billing (BOOP-275e). The Stripe fields are the
// stubbed shape the real integration will populate; today
// they flow through empty (the stub is the contract — the
// admin UI renders the plan whose ladder price the receiver
// enforces until the follow-up ticket replaces it).
type PlatformBillingRow struct {
	TenantID           string  `json:"tenant_id"`
	DisplayName        string  `json:"display_name"`
	Plan               string  `json:"plan"`
	PlanDisplayName    string  `json:"plan_display_name"`
	MonthlyPriceUSD    int     `json:"monthly_price_usd"`
	Paused             bool    `json:"paused"`
	ReviewsToday       int64   `json:"reviews_today"`
	DailyReviewLimit   int     `json:"daily_review_limit"`
	MonthlyReviewLimit int     `json:"monthly_review_limit"`
	SpendThisMonthUSD  float64 `json:"spend_this_month_usd"`
	MonthlyBudgetUSD   float64 `json:"monthly_budget_usd"`
	StripeCustomerID   string  `json:"stripe_customer_id"`
	StripeSubscription string  `json:"stripe_subscription_id"`
	StripeStatus       string  `json:"stripe_status"`
}

// PlatformBilling returns the per-tenant billing overview
// (BOOP-275e). Reviews.today reuses the cap-check counter;
// spend rides the TenantSpendSince aggregation so the
// admin billing page and the tenant billing page can never
// disagree.
func (s *Store) PlatformBilling(ctx context.Context) ([]PlatformBillingRow, error) {
	tenants, err := s.ListTenants(ctx)
	if err != nil {
		return nil, fmt.Errorf("store: platform billing tenants: %w", err)
	}
	now := time.Now().UTC()
	midnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	out := make([]PlatformBillingRow, 0, len(tenants))
	for _, t := range tenants {
		spec := PlanSpecFor(t.Plan)
		reviewsToday, err := s.CountTenantReviewsToday(ctx, t.ID, midnight)
		if err != nil {
			return nil, fmt.Errorf("store: platform billing reviews today: %w", err)
		}
		spend, err := s.TenantSpendSince(ctx, t.ID, monthStart, now)
		if err != nil {
			return nil, fmt.Errorf("store: platform billing spend: %w", err)
		}
		var budget float64
		if t.OpenRouterMonthlyBudget != nil {
			budget = *t.OpenRouterMonthlyBudget
		}
		out = append(out, PlatformBillingRow{
			TenantID:           t.ID,
			DisplayName:        t.DisplayName,
			Plan:               string(t.Plan),
			PlanDisplayName:    spec.DisplayName,
			MonthlyPriceUSD:    spec.MonthlyPriceUSD,
			Paused:             t.Paused,
			ReviewsToday:       reviewsToday,
			DailyReviewLimit:   t.DailyReviewLimit,
			MonthlyReviewLimit: t.MonthlyReviewLimit,
			SpendThisMonthUSD:  spend,
			MonthlyBudgetUSD:   budget,
			// Stripe stub: the real integration fills
			// these from the tenants row once the
			// follow-up ticket lands the columns.
			StripeCustomerID:   "",
			StripeSubscription: "",
			StripeStatus:       "stubbed",
		})
	}
	return out, nil
}

// PlatformTenantPage is one page of GET /api/admin/tenants
// (BOOP-275g). The cursor is the same keyset token the runs
// list returns, on the tenants table's created_at.
type PlatformTenantPage struct {
	Tenants    []PlatformTenantEntry `json:"tenants"`
	NextCursor string                `json:"next_cursor,omitempty"`
}

// PlatformTenantEntry is the admin list's projected row:
// identity, plan, pause state, repo count. The encrypted
// webhook secret blob and the OAuth client secret never
// ride the admin list.
type PlatformTenantEntry struct {
	ID          string    `json:"id"`
	DisplayName string    `json:"display_name"`
	Plan        string    `json:"plan"`
	Paused      bool      `json:"paused"`
	RepoCount   int       `json:"repo_count"`
	CreatedAt   time.Time `json:"created_at"`
}

// PlatformListTenants returns the admin tenant list,
// filterable by display-name substring (the admin UI's
// search box), keyset-paginated on created_at ascending.
func (s *Store) PlatformListTenants(ctx context.Context, nameFilter string, cursor string, limit int) (PlatformTenantPage, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	cb := newCondBuilder()
	if nameFilter != "" {
		cb.add("(display_name LIKE ? OR id LIKE ?)", "%"+nameFilter+"%", "%"+nameFilter+"%")
	}
	if cursor != "" {
		at, id, ok := decodeCursor(cursor)
		if !ok {
			return PlatformTenantPage{}, fmt.Errorf("store: PlatformListTenants: malformed cursor")
		}
		cb.add("(created_at > ? OR (created_at = ? AND id > ?))", at.UTC(), at.UTC(), id)
	}
	limitPh := cb.arg(limit + 1)
	// created_at is stored as RFC3339Nano text, so the
	// keyset comparison is string-safe.
	query := `
		SELECT id, display_name, created_at
		FROM tenants
		WHERE ` + cb.where() + `
		ORDER BY created_at ASC, id ASC
		LIMIT ` + limitPh + `
	`
	rows, err := s.db.QueryContext(ctx, query, cb.argsSnapshot()...)
	if err != nil {
		return PlatformTenantPage{}, fmt.Errorf("store: platform list tenants: %w", err)
	}
	defer rows.Close()
	type rowID struct {
		id        string
		name      string
		createdAt time.Time
	}
	var rows2 []rowID
	for rows.Next() {
		var (
			r       rowID
			created string
		)
		if err := rows.Scan(&r.id, &r.name, &created); err != nil {
			return PlatformTenantPage{}, fmt.Errorf("store: platform list tenants scan: %w", err)
		}
		if t, err := time.Parse(time.RFC3339Nano, created); err == nil {
			r.createdAt = t
		}
		rows2 = append(rows2, r)
	}
	if err := rows.Err(); err != nil {
		return PlatformTenantPage{}, fmt.Errorf("store: platform list tenants rows: %w", err)
	}
	next := ""
	if len(rows2) > limit {
		last := rows2[limit-1]
		next = encodeCursor(last.createdAt, last.id)
		rows2 = rows2[:limit]
	}
	out := make([]PlatformTenantEntry, 0, len(rows2))
	for _, r := range rows2 {
		t, err := s.GetTenant(ctx, r.id)
		if err != nil {
			return PlatformTenantPage{}, fmt.Errorf("store: platform list tenants read %s: %w", r.id, err)
		}
		repos, err := s.ListTenantRepos(ctx, t.ID)
		if err != nil {
			return PlatformTenantPage{}, fmt.Errorf("store: platform list tenants repos %s: %w", t.ID, err)
		}
		out = append(out, PlatformTenantEntry{
			ID:          t.ID,
			DisplayName: t.DisplayName,
			Plan:        string(t.Plan),
			Paused:      t.Paused,
			RepoCount:   len(repos),
			CreatedAt:   t.CreatedAt,
		})
	}
	return PlatformTenantPage{Tenants: out, NextCursor: next}, nil
}

// joinConds joins the WHERE fragments with AND.
// Precondition: conds is non-empty — seed the list with
// "1=1" when every filter is optional (OPT-2: one join
// helper whose precondition is documented beats two
// helpers).
func joinConds(conds []string) string {
	out := ""
	for i, c := range conds {
		if i > 0 {
			out += " AND "
		}
		out += c
	}
	return out
}

// AuditTargetTypeFilter is the BOOP-275d target_type filter
// vocabulary: config, feedback, rerun, install, tenant,
// platform. The audit_events table carries no target_type
// column (BOOP-261's split never landed); the type is the
// action's first dotted segment, so the filter compiled
// against real data is an action-prefix match.
type AuditTargetType string

// ValidAuditTargetType reports whether t is one of the
// target types the admin audit endpoint accepts. Any
// free-form value would silently filter everything out, so
// the handler rejects unknown types with a 400 instead.
func ValidAuditTargetType(t AuditTargetType) bool {
	switch t {
	case "config", "feedback", "rerun", "install", "tenant", "platform":
		return true
	}
	return false
}

// PlatformAuditEvent is the wire projection of one audit
// row for GET /api/admin/audit (BOOP-275d). TargetType is
// the action's first dotted segment (see
// AuditTargetTypeFilter); TargetID is the touched entity.
type PlatformAuditEvent struct {
	ID         int64           `json:"id"`
	Action     string          `json:"action"`
	Actor      string          `json:"actor"`
	TargetType string          `json:"target_type"`
	TargetID   string          `json:"target_id"`
	OccurredAt time.Time       `json:"occurred_at"`
	Details    json.RawMessage `json:"details,omitempty"`
}

// PlatformAuditPage is one page of the admin audit list.
type PlatformAuditPage struct {
	Events     []PlatformAuditEvent `json:"events"`
	NextCursor string               `json:"next_cursor,omitempty"`
}

// PlatformListAuditEvents is the global audit read with the
// BOOP-275d filter set: actor substring, action exact,
// target_type (the action prefix; see ValidAuditTargetType),
// target_id exact, from/to bounds. Ordered occurred_at
// desc, keyset cursor. Limit default 50, max 500.
func (s *Store) PlatformListAuditEvents(ctx context.Context, f ListAuditEventsFilter, targetType string, cursor string, limit int) (PlatformAuditPage, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}
	// Seed the cond list with a tautology so joinConds'
	// non-empty precondition is structural, not
	// conventional (OPT-2).
	cb := newCondBuilder()
	if targetType != "" {
		if !ValidAuditTargetType(AuditTargetType(targetType)) {
			return PlatformAuditPage{}, fmt.Errorf("store: PlatformListAuditEvents: unknown target_type %q", targetType)
		}
		cb.add("action LIKE ?", targetType+".%")
	}
	if f.Actor != "" {
		cb.add("actor LIKE ?", "%"+f.Actor+"%")
	}
	if f.Action != "" {
		cb.add("action = ?", f.Action)
	}
	if f.TargetID != "" {
		cb.add("target_id = ?", f.TargetID)
	}
	if !f.From.IsZero() {
		cb.add("occurred_at >= ?", f.From.UTC().Format(time.RFC3339Nano))
	}
	if !f.To.IsZero() {
		cb.add("occurred_at <= ?", f.To.UTC().Format(time.RFC3339Nano))
	}
	if cursor != "" {
		at, id, ok := decodeCursor(cursor)
		if !ok {
			return PlatformAuditPage{}, fmt.Errorf("store: PlatformListAuditEvents: malformed cursor")
		}
		cb.add("(occurred_at < ? OR (occurred_at = ? AND id < ?))", at.UTC(), at.UTC(), id)
	}
	limitPh := cb.arg(limit + 1)

	query := `
		SELECT id, action, actor, COALESCE(target_id, ''),
			occurred_at, COALESCE(details, '')
		FROM audit_events
		WHERE ` + cb.where() + `
		ORDER BY occurred_at DESC, id DESC
		LIMIT ` + limitPh + `
	`
	rows, err := s.db.QueryContext(ctx, query, cb.argsSnapshot()...)
	if err != nil {
		return PlatformAuditPage{}, fmt.Errorf("store: platform list audit events: %w", err)
	}
	defer rows.Close()
	var out []PlatformAuditEvent
	for rows.Next() {
		var (
			ev PlatformAuditEvent
			t  string
			d  string
		)
		if err := rows.Scan(&ev.ID, &ev.Action, &ev.Actor, &ev.TargetID, &t, &d); err != nil {
			return PlatformAuditPage{}, fmt.Errorf("store: platform list audit events scan: %w", err)
		}
		if tt, err := time.Parse(time.RFC3339Nano, t); err == nil {
			ev.OccurredAt = tt
		}
		ev.TargetType = actionTargetType(ev.Action)
		if d != "" && json.Valid([]byte(d)) {
			ev.Details = json.RawMessage(d)
		}
		out = append(out, ev)
	}
	if err := rows.Err(); err != nil {
		return PlatformAuditPage{}, fmt.Errorf("store: platform audit rows: %w", err)
	}
	next := ""
	if len(out) > limit {
		last := out[limit-1]
		next = encodeCursor(last.OccurredAt, strconv.FormatInt(last.ID, 10))
		out = out[:limit]
	}
	if out == nil {
		out = []PlatformAuditEvent{}
	}
	return PlatformAuditPage{Events: out, NextCursor: next}, nil
}

// actionTargetType derives the wire target_type from the
// action name: the first dotted segment, or the bare word
// when the action has no dots.
func actionTargetType(action string) string {
	for i := 0; i < len(action); i++ {
		if action[i] == '.' {
			return action[:i]
		}
	}
	return action
}

// PlatformModelMixRow is one row of the model-mix
// aggregation (BOOP-287 D3): runs + cost per model.
type PlatformModelMixRow struct {
	Model string  `json:"model"`
	Runs  int64   `json:"runs"`
	Cost  float64 `json:"cost_usd"`
}

// PlatformModelMix returns the per-model aggregation over
// [from, to], runs-descending (the DonutChart's /
// model-mix bar's input). Aggregation rides the same
// runs/telemetry join as PlatformByTenant; models with no
// telemetry rows (queued runs) contribute nothing. The
// window is caller-bounded — the handler caps the default
// to 30d like the reports do.
func (s *Store) PlatformModelMix(ctx context.Context, from, to time.Time) ([]PlatformModelMixRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT
			COALESCE(t.model, 'unknown'),
			COUNT(r.id),
			COALESCE(SUM(t.cost_usd), 0)
		FROM runs r
		JOIN telemetry t ON t.run_id = r.id
		WHERE r.tenant_id != ''
		  AND r.started_at >= $1 AND r.started_at <= $2
		GROUP BY COALESCE(t.model, 'unknown')
		ORDER BY COUNT(r.id) DESC, COALESCE(t.model, 'unknown') ASC
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: platform model mix: %w", err)
	}
	defer rows.Close()
	out := []PlatformModelMixRow{}
	for rows.Next() {
		var row PlatformModelMixRow
		if err := rows.Scan(&row.Model, &row.Runs, &row.Cost); err != nil {
			return nil, fmt.Errorf("store: platform model mix scan: %w", err)
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: platform model mix rows: %w", err)
	}
	return out, nil
}

// RunStatsRollups is the BOOP-385 aggregation the system
// page's analysis-conditions panel (BOOP-391) consumes:
// over a window, how many runs reported stats, how often
// the codegraph index was live, and the median index time
// / repo size. One query — no per-tenant loop.
//
// Medians ride percentile_cont (Postgres is universal since
// BOOP-290). A NULL figure drops out of its own aggregate
// only: a run that reported repo size but no index time
// still contributes to the other median. A window with no
// non-NULL values for a figure yields nil, not zero.
type RunStatsRollups struct {
	SampledRuns         int64    `json:"sampled_runs"`
	CodeGraphInitRate   float64  `json:"codegraph_initialized_rate"`
	MedianIndexMS       *float64 `json:"median_codegraph_index_ms,omitempty"`
	MedianRepoSizeBytes *float64 `json:"median_repo_size_bytes,omitempty"`
}

// RunStatsRollups returns the analysis-conditions rollup over
// [from, to] on run started_at. SampledRuns counts stats rows
// in the window (runs without one never report, so the rate's
// denominator is the reporting population, not all runs).
func (s *Store) RunStatsRollups(ctx context.Context, from, to time.Time) (RunStatsRollups, error) {
	var (
		out      RunStatsRollups
		cgInit   int64
		medianMS sql.NullFloat64
		medianSz sql.NullFloat64
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT
			COUNT(*),
			COALESCE(SUM(CASE WHEN rs.codegraph_initialized THEN 1 ELSE 0 END), 0),
			percentile_cont(0.5) WITHIN GROUP (ORDER BY rs.codegraph_index_ms),
			percentile_cont(0.5) WITHIN GROUP (ORDER BY rs.repo_size_bytes)
		FROM run_stats rs
		JOIN runs r ON r.id = rs.run_id
		WHERE r.started_at >= $1 AND r.started_at <= $2
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano)).Scan(
		&out.SampledRuns, &cgInit, &medianMS, &medianSz,
	)
	if err != nil {
		return RunStatsRollups{}, fmt.Errorf("store: run stats rollups: %w", err)
	}
	if out.SampledRuns > 0 {
		out.CodeGraphInitRate = float64(cgInit) / float64(out.SampledRuns)
	}
	if medianMS.Valid {
		out.MedianIndexMS = &medianMS.Float64
	}
	if medianSz.Valid {
		out.MedianRepoSizeBytes = &medianSz.Float64
	}
	return out, nil
}
