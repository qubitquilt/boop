package store

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// defaultRunsPerHour is the per-installation rate cap a freshly
// installed row carries after the v7 migration. The webhook
// handler reads this value on every PR-bearing webhook and
// drops the delivery if the cap is exceeded. The default is
// 50 — well above a normal cadence (one PR every 72 seconds
// sustained, which is the worst case for a force-push-heavy
// monorepo day) and well below the worst-case damage from a
// drive-by install (uncapped).
const defaultRunsPerHour = 50

// RateLimitWindow is the rolling window for the H2 rate cap.
// One hour. Named so a future migration to a different window
// (15m, 1d) is a constant rename, not a refactor.
const RateLimitWindow = 1 * time.Hour

// CountRunsSince returns the number of runs for an
// installation whose started_at is after `since`. Used by the
// handler's H2 rate check. Includes runs of any status — a
// rate-limited install counts both running and completed runs
// against its quota, because both consume cluster compute and
// OpenRouter spend.
//
// The query rides idx_runs_installation from the v1 schema.
// A future index on (installation_id, started_at) would make
// this an index-only seek; the existing index is good enough
// for the volume (a single org's runs in an hour is at most a
// few hundred rows).
func (s *Store) CountRunsSince(ctx context.Context, installationID int64, since time.Time) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM runs WHERE installation_id = ? AND started_at >= ?`,
		installationID, since.UTC().Format(time.RFC3339Nano),
	).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("store: count runs since: %w", err)
	}
	return n, nil
}

// GetInstallationRateLimit returns the operator-set
// runs_per_hour cap for an installation. A missing row (poll
// hasn't run yet) returns defaultRunsPerHour so a
// newly-installed repo is never silently uncapped.
//
// Returns the sentinel (0, nil) if the operator has
// explicitly disabled the cap.
func (s *Store) GetInstallationRateLimit(ctx context.Context, installationID int64) (int, error) {
	var cap int
	err := s.db.QueryRowContext(ctx,
		`SELECT runs_per_hour FROM installations WHERE id = ?`,
		installationID,
	).Scan(&cap)
	if err == sql.ErrNoRows {
		return defaultRunsPerHour, nil
	}
	if err != nil {
		return 0, fmt.Errorf("store: get install rate limit: %w", err)
	}
	return cap, nil
}

// SetInstallationRateLimit writes the operator-controlled
// runs_per_hour for a single installation. 0 is the
// "disable cap" sentinel; any value > 0 is the per-hour cap.
// Negative values are rejected at this boundary so a bad
// dashboard POST never persists an "every webhook rejected"
// row.
//
// Used by the dashboard's installations-controls POST. The
// GitHub background poller does not call this — the operator's
// choice survives the next poll (see readPriorInstallationControls
// in installations.go).
func (s *Store) SetInstallationRateLimit(ctx context.Context, installationID int64, cap int) error {
	if cap < 0 {
		return fmt.Errorf("store: rate limit must be >= 0, got %d", cap)
	}
	res, err := s.db.ExecContext(ctx,
		`UPDATE installations SET runs_per_hour = ? WHERE id = ?`,
		cap, installationID,
	)
	if err != nil {
		return fmt.Errorf("store: set install rate limit: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: set install rate limit rows: %w", err)
	}
	if n == 0 {
		// The install might not be in the table yet (poll
		// hasn't caught up). Treat as a non-fatal no-op so
		// the dashboard doesn't have to retry on a 5-min
		// poll cadence.
		return nil
	}
	return nil
}
