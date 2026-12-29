package store

// BOOP-140: the system-health aggregation the /system page
// reads. One response assembled from the store's own columns —
// counts by status, heartbeat staleness, duration percentiles,
// failure-class split, run_stats analysis conditions, and the
// per-tenant fleet rollup.
//
// Everything is NULL-tolerant: run_stats is sparse until the
// runner reports (BOOP-135), and percentile windows with too
// few completed runs return nil rather than a number computed
// from three samples — the same anti-lie instinct as
// BOOP-103's population_claim_supported.

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// SystemHealthNow is the "Now" section: what is in flight this
// instant and how stale the oldest queued work is.
type SystemHealthNow struct {
	PendingRuns             int64   `json:"pending_runs"`
	RunningRuns             int64   `json:"running_runs"`
	OldestPendingAgeSeconds *int64  `json:"oldest_pending_age_seconds,omitempty"`
	RunsLastHour            int64   `json:"runs_last_hour"`
	StuckRuns               int64   `json:"stuck_runs"`
	// FailedProvisioningTenants counts distinct tenants with at
	// least one tenant_repos row in onboarding_state='failed'
	// (BOOP-114 / #1140). A provisioning failure is not a run,
	// so it cannot ride a run-status count; the operator sees
	// the count here and the per-repo detail + audit row on the
	// tenant detail page.
	FailedProvisioningTenants int64 `json:"failed_provisioning_tenants"`
	StuckRunRows              []Run `json:"-"`
}

// SystemHealthWindow is one performance window (7d or 30d).
// duration_p50_ms / duration_p95_ms are absent when the window
// saw fewer than percentileMinSamples completed runs.
type SystemHealthWindow struct {
	CompletedRuns  int64    `json:"completed_runs"`
	SucceededRuns  int64    `json:"succeeded_runs"`
	SuccessRate    float64  `json:"success_rate"`
	DurationP50MS  *float64 `json:"duration_p50_ms,omitempty"`
	DurationP95MS  *float64 `json:"duration_p95_ms,omitempty"`
}

// SystemHealthFailureClass is one row of the 30d failure-class
// split.
type SystemHealthFailureClass struct {
	FailureClass string `json:"failure_class"`
	Count        int64  `json:"count"`
}

// SystemHealthFleetRow is one tenant's last-24h activity plus
// its currently-stuck count (which ignores the window — a run
// that started 25h ago can still be stuck now).
type SystemHealthFleetRow struct {
	TenantID     string `json:"tenant_id"`
	Runs24h      int64  `json:"runs_24h"`
	Failures24h  int64  `json:"failures_24h"`
	Stuck        int64  `json:"stuck"`
}

// percentileMinSamples is the floor below which a percentile
// is withheld — a p95 over three samples is a lie the UI would
// render as a fact.
const percentileMinSamples = 10

// SystemHealthSnapshot assembles the full response. The
// orphanGrace parameter is the reconciler's own grace constant
// (the handler passes it; the store never restates a webhook
// constant). RunsLastHour/Stuck counts read the same runs
// table the reconciler reconciles, so the page and the loop
// agree by construction.
func (s *Store) SystemHealthSnapshot(ctx context.Context, orphanGrace time.Duration) (SystemHealthNow, SystemHealthWindow, SystemHealthWindow, []SystemHealthFailureClass, []SystemHealthFleetRow, []Run, error) {
	now := time.Now().UTC()
	graceCutoff := now.Add(-orphanGrace).Format(time.RFC3339Nano)
	hourAgo := now.Add(-time.Hour).Format(time.RFC3339Nano)
	dayAgo := now.Add(-24 * time.Hour).Format(time.RFC3339Nano)

	var nh SystemHealthNow
	var oldestPending sql.NullString
	if err := s.db.QueryRowContext(ctx, `
		SELECT
			COUNT(*) FILTER (WHERE status = 'pending'),
			COUNT(*) FILTER (WHERE status = 'running'),
			MIN(started_at) FILTER (WHERE status = 'pending'),
			COUNT(*) FILTER (WHERE started_at >= $1)
		FROM runs
	`, hourAgo).Scan(&nh.PendingRuns, &nh.RunningRuns, &oldestPending, &nh.RunsLastHour); err != nil {
		return nh, SystemHealthWindow{}, SystemHealthWindow{}, nil, nil, nil, fmt.Errorf("store: health now: %w", err)
	}
	if oldestPending.Valid {
		if t, err := time.Parse(time.RFC3339Nano, oldestPending.String); err == nil {
			age := int64(now.Sub(t).Seconds())
			nh.OldestPendingAgeSeconds = &age
		}
	}
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(DISTINCT tenant_id)
		FROM tenant_repos
		WHERE onboarding_state = $1
	`, string(OnboardingFailed)).Scan(&nh.FailedProvisioningTenants); err != nil {
		return nh, SystemHealthWindow{}, SystemHealthWindow{}, nil, nil, nil, fmt.Errorf("store: health failed provisioning tenants: %w", err)
	}

	perf7, err := s.healthWindow(ctx, now.Add(-7*24*time.Hour), now)
	if err != nil {
		return nh, SystemHealthWindow{}, SystemHealthWindow{}, nil, nil, nil, err
	}
	perf30, err := s.healthWindow(ctx, now.Add(-30*24*time.Hour), now)
	if err != nil {
		return nh, SystemHealthWindow{}, SystemHealthWindow{}, nil, nil, nil, err
	}

	classes, err := s.healthFailureClasses(ctx, now.Add(-30*24*time.Hour), now)
	if err != nil {
		return nh, SystemHealthWindow{}, SystemHealthWindow{}, nil, nil, nil, err
	}

	fleet, err := s.healthFleet(ctx, dayAgo, graceCutoff)
	if err != nil {
		return nh, SystemHealthWindow{}, SystemHealthWindow{}, nil, nil, nil, err
	}

	// The stuck-run rows reuse the reconciler's grace: the
	// same definition of "orphaned" the loop acts on is what
	// the page shows, so the operator never reconciles two
	// vocabularies.
	stuck, err := s.ListStuckRuns(ctx, orphanGrace, 200)
	if err != nil {
		return nh, SystemHealthWindow{}, SystemHealthWindow{}, nil, nil, nil, err
	}
	nh.StuckRuns = int64(len(stuck))
	if stuck == nil {
		stuck = []Run{}
	}

	return nh, perf7, perf30, classes, fleet, stuck, nil
}

// healthWindow computes one performance window. Completed runs
// (succeeded|failed) are the denominator — pending/running are
// not outcomes and would dilute the rate.
func (s *Store) healthWindow(ctx context.Context, from, to time.Time) (SystemHealthWindow, error) {
	var (
		out      SystemHealthWindow
		p50, p95 sql.NullFloat64
	)
	// Duration comes from the run's own clock, not duration_ms: the
	// receiver deliberately never stamps duration_ms on the runner
	// path (QUB-113 / EH-003), so a percentile over that column was
	// always NULL — the page's "insufficient data" was really "the
	// column is empty". ended_at - started_at is the duration the UI
	// already renders.
	err := s.db.QueryRowContext(ctx, `
		SELECT
			COUNT(*),
			COUNT(*) FILTER (WHERE status = 'succeeded'),
			percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (ended_at - started_at)) * 1000),
			percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (ended_at - started_at)) * 1000)
		FROM runs
		WHERE started_at >= $1 AND started_at <= $2
		  AND status IN ('succeeded', 'failed')
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano)).Scan(
		&out.CompletedRuns, &out.SucceededRuns, &p50, &p95,
	)
	if err != nil {
		return SystemHealthWindow{}, fmt.Errorf("store: health window: %w", err)
	}
	if out.CompletedRuns > 0 {
		out.SuccessRate = float64(out.SucceededRuns) / float64(out.CompletedRuns)
	}
	if out.CompletedRuns >= percentileMinSamples {
		if p50.Valid {
			out.DurationP50MS = &p50.Float64
		}
		if p95.Valid {
			out.DurationP95MS = &p95.Float64
		}
	}
	return out, nil
}

// healthFailureClasses splits the window's failed runs by
// failure_class (NULL class collapses to the empty string — the
// reconciler's unclassified tail).
func (s *Store) healthFailureClasses(ctx context.Context, from, to time.Time) ([]SystemHealthFailureClass, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT COALESCE(failure_class, ''), COUNT(*)
		FROM runs
		WHERE started_at >= $1 AND started_at <= $2 AND status = 'failed'
		GROUP BY COALESCE(failure_class, '')
		ORDER BY COUNT(*) DESC
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: health failure classes: %w", err)
	}
	defer rows.Close()
	out := []SystemHealthFailureClass{}
	for rows.Next() {
		var fc SystemHealthFailureClass
		if err := rows.Scan(&fc.FailureClass, &fc.Count); err != nil {
			return nil, fmt.Errorf("store: health failure class scan: %w", err)
		}
		out = append(out, fc)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: health failure class rows: %w", err)
	}
	return out, nil
}

// healthFleet is the one grouped per-tenant query — runs and
// failures over the last 24h, stuck regardless of window (a
// run that started 25h ago can still be stuck now).
func (s *Store) healthFleet(ctx context.Context, dayAgo, graceCutoff string) ([]SystemHealthFleetRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT
			COALESCE(tenant_id, ''),
			COUNT(*) FILTER (WHERE started_at >= $1),
			COUNT(*) FILTER (WHERE started_at >= $1 AND status = 'failed'),
			COUNT(*) FILTER (WHERE status = 'running' AND (last_heartbeat_at IS NULL OR last_heartbeat_at < $2))
		FROM runs
		WHERE tenant_id IS NOT NULL AND tenant_id != ''
		GROUP BY tenant_id
		ORDER BY COUNT(*) FILTER (WHERE started_at >= $1) DESC
	`, dayAgo, graceCutoff)
	if err != nil {
		return nil, fmt.Errorf("store: health fleet: %w", err)
	}
	defer rows.Close()
	out := []SystemHealthFleetRow{}
	for rows.Next() {
		var f SystemHealthFleetRow
		if err := rows.Scan(&f.TenantID, &f.Runs24h, &f.Failures24h, &f.Stuck); err != nil {
			return nil, fmt.Errorf("store: health fleet scan: %w", err)
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: health fleet rows: %w", err)
	}
	return out, nil
}
