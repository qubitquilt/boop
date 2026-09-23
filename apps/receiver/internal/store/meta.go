package store

import (
	"context"
	"fmt"
	"log/slog"
	"time"
)

// StoreStats is the metadata the /health?deep=1 handler reports
// about the database itself, as opposed to the dashboard's
// business-level rollups (SummaryStats). The two are deliberately
// separate: a slow drift in the file size or the freelist is
// invisible from a SELECT against runs/telemetry, and the
// operator needs to see both shapes side by side.
type StoreStats struct {
	// Runs is the row count in the runs table. Drift here
	// indicates a retention loop that's not running (rows
	// accumulate forever) or a PruneRuns that's over-aggressive
	// (rows disappear too fast).
	Runs int64
	// Telemetry is the row count in the telemetry table. The
	// dashboard joins the two; the ratio Telemetry/Runs is
	// normally ~1.0 for recent runs and falls off as older
	// runs age out (telemetry is deleted via the FK cascade
	// when the parent run is pruned).
	Telemetry int64
	// FileBytes is pg_database_size(current_database()) —
	// the Postgres analogue of the old SQLite file stat
	// (BOOP-290h): "how big is the data". Compare against
	// the previous /health?deep=1 response to detect a
	// runaway growth that the retention loop has not caught
	// up with yet.
	FileBytes int64
	// FreelistCount is n_dead_tup on the runs table — the
	// closest Postgres analogue of SQLite's freelist (BOOP-290h):
	// dead tuples autovacuum will reap. A count that grows
	// monotonically indicates autovacuum is not keeping up
	// with the retention loop's deletes.
	FreelistCount int64
}

// Stats returns the database's metadata in a single struct.
// All four numbers come from independent SQLite calls; the
// function is best-effort: a single failed read returns 0 for
// that field rather than aborting the call, so a partial read
// still produces a useful /health?deep=1 body. Errors are
// logged at Warn level so an operator can correlate an
// unexpected zero in the response with the corresponding log.
//
// The context is honored; a slow disk shows up as a slow
// /health?deep=1, not as a hung probe.
func (s *Store) Stats(ctx context.Context) (StoreStats, error) {
	var out StoreStats
	if s == nil || s.db == nil {
		return out, fmt.Errorf("store: nil")
	}

	read := func(q string, dst *int64) {
		c, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		var v int64
		if err := s.db.QueryRowContext(c, q).Scan(&v); err != nil {
			slog.Warn("store: stats read failed", "q", q, "err", err)
			return
		}
		*dst = v
	}
	read(`SELECT COUNT(*) FROM runs`, &out.Runs)
	read(`SELECT COUNT(*) FROM telemetry`, &out.Telemetry)
	read(`SELECT COALESCE(n_dead_tup, 0) FROM pg_stat_user_tables WHERE relname = 'runs'`, &out.FreelistCount)
	read(`SELECT pg_database_size(current_database())`, &out.FileBytes)
	return out, nil
}
