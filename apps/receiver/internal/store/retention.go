package store

import (
	"context"
	"fmt"
	"log/slog"
	"time"
)

// Retention knobs. The receiver's webhook handler treats 0 as
// "use the default"; the store package is the source of truth
// for the defaults so a future change does not have to touch
// every call site. The values match the issue spec: 365 days
// retention, 5 min cleanup tick, 7 day vacuum interval.
const (
	// DefaultRetention is how far back PruneRuns keeps a run
	// before deleting it. 365 days is a year; long enough that
	// a slow repo's "oldest review" still shows up, short
	// enough that the dashboard's "this year" view does not
	// grow unbounded. Tunable per-deployment via env
	// (DB_RETENTION).
	DefaultRetention = 365 * 24 * time.Hour

	// DefaultCleanupEvery is the cadence at which the
	// receiver's retention loop calls RunRetention. The loop
	// is best-effort: a transient error is logged and the
	// next tick retries.
	DefaultCleanupEvery = 5 * time.Minute

	// DefaultVacuumInterval is the minimum time between
	// PRAGMA incremental_vacuum calls. The cleanup tick
	// runs every 5 min but only fires the vacuum when this
	// interval has elapsed since the last one. The 7-day
	// default is conservative — incremental_vacuum is
	// non-blocking but does add I/O on the data path.
	DefaultVacuumInterval = 7 * 24 * time.Hour
)

// RetentionResult is the outcome of a single RunRetention
// pass. Returned to the caller (and logged) so an operator can
// see the shape of a tick without grepping the log for the
// individual statements.
type RetentionResult struct {
	Pruned     int64 // rows deleted by PruneRuns
	Analyzed   bool  // true if ANALYZE runs ran this tick
	DurationMS int64 // wall-clock time for the whole tick
}

// PruneRuns deletes runs whose started_at is older than
// retention-before-now. Telemetry rows are removed via the
// ON DELETE CASCADE on telemetry.run_id (Postgres enforces
// FK cascades unconditionally — the old foreign_keys-pragma
// caveat is gone with SQLite).
//
// Returns the number of runs deleted. The caller (the
// retention loop) does not need to act on the count, but it is
// logged so a quiet PruneRuns is visible in the receiver log.
//
// A retention of 0 or negative deletes every run. The
// retention loop is responsible for clamping to a sane value
// (see StartRetentionLoop in the webhook package); PruneRuns
// itself honors the input verbatim so a unit test can pass 0
// and verify "delete everything."
func (s *Store) PruneRuns(ctx context.Context, retention time.Duration) (int64, error) {
	if s == nil || s.db == nil {
		return 0, fmt.Errorf("store: nil")
	}
	cutoff := time.Now().UTC().Add(-retention).Format(time.RFC3339Nano)
	res, err := s.db.ExecContext(ctx, `DELETE FROM runs WHERE started_at < $1`, cutoff)
	if err != nil {
		return 0, fmt.Errorf("store: prune runs: %w", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// RunRetention is the periodic tick called by the receiver's
// retention loop (BOOP-290g). Two steps:
//
//  1. PruneRuns: delete runs older than `retention`. The
//     ON DELETE CASCADE takes care of the child rows.
//  2. ANALYZE runs: refresh the planner's statistics after
//     the prune so the dashboard's range scans pick the
//     right plans. Postgres' autovacuum reaps the dead
//     tuples on its own schedule — the manual WAL
//     checkpoint + incremental_vacuum bookkeeping the
//     SQLite loop carried has no equivalent here.
//
// The function is safe to call from a single goroutine. The
// returned error is the first failure encountered; the caller
// should log it and let the next tick retry.
func (s *Store) RunRetention(ctx context.Context, retention, _ time.Duration) (RetentionResult, error) {
	if s == nil || s.db == nil {
		return RetentionResult{}, fmt.Errorf("store: nil")
	}
	if retention <= 0 {
		retention = DefaultRetention
	}
	start := time.Now()
	var res RetentionResult

	// 1. Prune. A 0 retention means "delete everything" and is
	// a fine test value, but we want to avoid an accidental
	// deployment that wipes the DB. Clamp to a 1-hour floor.
	if retention < time.Hour {
		retention = time.Hour
	}
	pruned, err := s.PruneRuns(ctx, retention)
	if err != nil {
		return res, err
	}
	res.Pruned = pruned

	// 2. Post-prune statistics. ANALYZE is cheap relative to
	// the prune and keeps the planner honest on the freshly
	// narrowed index ranges.
	if _, err := s.db.ExecContext(ctx, `ANALYZE runs`); err != nil {
		return res, fmt.Errorf("store: analyze runs: %w", err)
	}
	res.Analyzed = true

	res.DurationMS = time.Since(start).Milliseconds()
	slog.Info("store: retention tick",
		"pruned", res.Pruned,
		"analyzed", res.Analyzed,
		"duration_ms", res.DurationMS,
	)
	return res, nil
}
