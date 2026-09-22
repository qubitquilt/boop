package store

// BOOP-274: the tenant-scoped reports store.
//
// The four "by-dimension" rollups (by-model, by-skill,
// by-user, by-repo) the tenant reports endpoint surfaces
// each answer one question:
//
//   by-model — "which OpenRouter models did we use and
//               how much did each cost?" (Telemetry's
//               model column + cost_usd)
//   by-skill  — "which lenses were the noisiest / most
//               expensive?" (lens_telemetry's lens column)
//   by-user  — "who triggered the most reviews this
//               window?" (tracked_prs.triggered_by_user_id
//               + a join on runs to count distinct jobs)
//   by-repo  — "which repos are the busiest?" (runs.owner
//               + runs.repo, joined on telemetry for cost)
//
// All four share the (tenant_id, from, to, bucket) shape
// the dashboard already uses for /api/stats. The
// per-bucket rollup matches BOOP-285b's "Reports" page
// rendering contract: one row per dimension key, with
// (bucket_start, runs, cost) per row.

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// ReportBucket is the BOOP-274e granularity knob. Same
// shape as StatsBucket (hour/day/week) so the dashboard
// reuses its time-series component.
type ReportBucket = StatsBucket

// TenantReportByModel is one row of the by-model
// rollup. The time series is one entry per (bucket,
// model) pair; the dashboard renders stacked bars.
type TenantReportByModel struct {
	BucketStart time.Time `json:"bucket_start"`
	Model       string    `json:"model"`
	Runs        int64     `json:"runs"`
	CostUSD     float64   `json:"cost_usd"`
}

// TenantReportBySkill is the skill-side rollup. The bucket
// key is the lens_telemetry.lens column (the row grain the
// runner has always written); the wire name is "skill" so the
// member-facing reports surface speaks the renamed vocabulary
// (BOOP-285b's Reports page reads it).
type TenantReportBySkill struct {
	BucketStart time.Time `json:"bucket_start"`
	Skill       string    `json:"skill"`
	Runs        int64     `json:"runs"`
	CostUSD     float64   `json:"cost_usd"`
}

// TenantReportByUser counts runs the tenant's members
// triggered. Joins tracked_prs (for triggered_by_user_id)
// with runs on (tenant_id, owner, repo, pr_number) —
// every triggered review of a PR is counted toward the
// user who triggered it.
type TenantReportByUser struct {
	BucketStart time.Time `json:"bucket_start"`
	UserID      int64     `json:"user_id"`
	Login       string    `json:"login,omitempty"`
	Runs        int64     `json:"runs"`
}

// TenantReportByRepo is the repo-side mirror — same
// shape as store.RepoRollup but bucketed by time. The
// "last_run_at" column is folded into the bucket_start
// (the bucket itself is the temporal grain).
type TenantReportByRepo struct {
	BucketStart time.Time `json:"bucket_start"`
	Owner       string    `json:"owner"`
	Repo        string    `json:"repo"`
	Runs        int64     `json:"runs"`
	CostUSD     float64   `json:"cost_usd"`
}

// TenantReportByModelSeries returns the per-bucket
// per-model time series for the tenant. The default
// window is the last 30 days, day-bucketed.
func (s *Store) TenantReportByModelSeries(ctx context.Context, tenantID string, from, to time.Time, bucket ReportBucket) ([]TenantReportByModel, error) {
	if tenantID == "" {
		return nil, fmt.Errorf("store: TenantReportByModelSeries: empty tenant_id")
	}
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
			COALESCE(t.model, '(unknown)') AS model,
			COUNT(DISTINCT r.id) AS runs,
			COALESCE(SUM(t.cost_usd), 0) AS cost_usd
		FROM runs r
		LEFT JOIN telemetry t ON t.run_id = r.id
		WHERE r.tenant_id = $2
		  AND r.started_at >= $3 AND r.started_at <= $4
		GROUP BY bucket, model
		ORDER BY bucket ASC, model ASC
	`, format, tenantID,
		from.UTC().Format(time.RFC3339Nano),
		to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: tenant report by model: %w", err)
	}
	defer rows.Close()
	var out []TenantReportByModel
	for rows.Next() {
		var (
			r       TenantReportByModel
			bucketS string
		)
		if err := rows.Scan(&bucketS, &r.Model, &r.Runs, &r.CostUSD); err != nil {
			return nil, fmt.Errorf("store: scan tenant report by model: %w", err)
		}
		t, err := time.Parse(bucketFormatForParse(bucket), bucketS)
		if err != nil {
			return nil, fmt.Errorf("store: parse tenant report bucket %q: %w", bucketS, err)
		}
		r.BucketStart = t
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: tenant report by model rows: %w", err)
	}
	return out, nil
}

// TenantReportBySkillSeries returns the per-bucket
// per-skill time series. Joins lens_telemetry on runs
// via (tenant_id, run_id).
func (s *Store) TenantReportBySkillSeries(ctx context.Context, tenantID string, from, to time.Time, bucket ReportBucket) ([]TenantReportBySkill, error) {
	if tenantID == "" {
		return nil, fmt.Errorf("store: TenantReportBySkillSeries: empty tenant_id")
	}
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
			COALESCE(lt.lens, '(unknown)') AS skill,
			COUNT(DISTINCT lt.run_id) AS runs,
			COALESCE(SUM(lt.cost_usd), 0) AS cost_usd
		FROM runs r
		JOIN lens_telemetry lt ON lt.run_id = r.id
		WHERE r.tenant_id = $2
		  AND r.started_at >= $3 AND r.started_at <= $4
		GROUP BY bucket, lens
		ORDER BY bucket ASC, lens ASC
	`, format, tenantID,
		from.UTC().Format(time.RFC3339Nano),
		to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: tenant report by skill: %w", err)
	}
	defer rows.Close()
	var out []TenantReportBySkill
	for rows.Next() {
		var (
			r       TenantReportBySkill
			bucketS string
		)
		if err := rows.Scan(&bucketS, &r.Skill, &r.Runs, &r.CostUSD); err != nil {
			return nil, fmt.Errorf("store: scan tenant report by skill: %w", err)
		}
		t, err := time.Parse(bucketFormatForParse(bucket), bucketS)
		if err != nil {
			return nil, fmt.Errorf("store: parse tenant report bucket %q: %w", bucketS, err)
		}
		r.BucketStart = t
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: tenant report by skill rows: %w", err)
	}
	return out, nil
}

// TenantReportByUserSeries returns the per-bucket
// per-triggering-user time series. Joins tracked_prs on
// runs on (tenant_id, owner, repo, pr_number). A user
// with no runs in the window does not appear; the
// dashboard's "0 users" cell is a derived count from
// the member list, not the rollup.
func (s *Store) TenantReportByUserSeries(ctx context.Context, tenantID string, from, to time.Time, bucket ReportBucket) ([]TenantReportByUser, error) {
	if tenantID == "" {
		return nil, fmt.Errorf("store: TenantReportByUserSeries: empty tenant_id")
	}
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
			tp.triggered_by_user_id,
			COALESCE(tp.triggered_by_login, ''),
			COUNT(DISTINCT r.id) AS runs
		FROM runs r
		JOIN tracked_prs tp
		  ON tp.tenant_id = r.tenant_id
		 AND tp.owner = r.owner
		 AND tp.repo = r.repo
		 AND tp.pr_number = r.pr_number
		WHERE r.tenant_id = $2
		  AND r.started_at >= $3 AND r.started_at <= $4
		  AND tp.triggered_by_user_id IS NOT NULL
		GROUP BY bucket, tp.triggered_by_user_id, tp.triggered_by_login
		ORDER BY bucket ASC, tp.triggered_by_user_id ASC
	`, format, tenantID,
		from.UTC().Format(time.RFC3339Nano),
		to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: tenant report by user: %w", err)
	}
	defer rows.Close()
	var out []TenantReportByUser
	for rows.Next() {
		var (
			r       TenantReportByUser
			bucketS string
			login   sql.NullString
		)
		if err := rows.Scan(&bucketS, &r.UserID, &login, &r.Runs); err != nil {
			return nil, fmt.Errorf("store: scan tenant report by user: %w", err)
		}
		if login.Valid {
			r.Login = login.String
		}
		t, err := time.Parse(bucketFormatForParse(bucket), bucketS)
		if err != nil {
			return nil, fmt.Errorf("store: parse tenant report bucket %q: %w", bucketS, err)
		}
		r.BucketStart = t
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: tenant report by user rows: %w", err)
	}
	return out, nil
}

// TenantReportByRepoSeries returns the per-bucket
// per-repo time series. Joins telemetry on runs for the
// cost_usd aggregation; a run without telemetry
// contributes runs but not cost.
func (s *Store) TenantReportByRepoSeries(ctx context.Context, tenantID string, from, to time.Time, bucket ReportBucket) ([]TenantReportByRepo, error) {
	if tenantID == "" {
		return nil, fmt.Errorf("store: TenantReportByRepoSeries: empty tenant_id")
	}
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
			r.owner,
			r.repo,
			COUNT(DISTINCT r.id) AS runs,
			COALESCE(SUM(t.cost_usd), 0) AS cost_usd
		FROM runs r
		LEFT JOIN telemetry t ON t.run_id = r.id
		WHERE r.tenant_id = $2
		  AND r.started_at >= $3 AND r.started_at <= $4
		GROUP BY bucket, r.owner, r.repo
		ORDER BY bucket ASC, runs DESC
	`, format, tenantID,
		from.UTC().Format(time.RFC3339Nano),
		to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: tenant report by repo: %w", err)
	}
	defer rows.Close()
	var out []TenantReportByRepo
	for rows.Next() {
		var (
			r       TenantReportByRepo
			bucketS string
		)
		if err := rows.Scan(&bucketS, &r.Owner, &r.Repo, &r.Runs, &r.CostUSD); err != nil {
			return nil, fmt.Errorf("store: scan tenant report by repo: %w", err)
		}
		t, err := time.Parse(bucketFormatForParse(bucket), bucketS)
		if err != nil {
			return nil, fmt.Errorf("store: parse tenant report bucket %q: %w", bucketS, err)
		}
		r.BucketStart = t
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: tenant report by repo rows: %w", err)
	}
	return out, nil
}
