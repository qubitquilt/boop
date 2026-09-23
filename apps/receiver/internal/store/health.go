package store

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// DeepCheck is the Postgres-side deep probe (BOOP-290h):
// PRAGMA quick_check has no Postgres equivalent, so the probe
// verifies the shape the receiver actually depends on — the
// public schema exists and carries the expected table count.
// The store's schema is created by applyMigrations; a count
// below the expected number of tables means the migration
// runner half-failed, and the receiver should not be trusted
// with writes. It is not a deep integrity check (no b-tree
// walk), but it is the right shape for a /health?deep=1
// probe in this codebase.
//
// Returns (ok, result, err):
//   - ok is true iff the table count is at least the number
//     of tables the migrations create (plus schema_migrations).
//   - result is a human-readable summary surfaced in the
//     /health?deep=1 JSON body.
//   - err is non-nil only when the query itself failed
//     (e.g. database is unreachable).
//
// The deepHealth handler turns a non-ok result into a 503
// response with the result string in the body.
func (s *Store) DeepCheck() (bool, string, error) {
	if s == nil || s.db == nil {
		return false, "", fmt.Errorf("store: nil")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	const q = `SELECT count(*) FROM information_schema.tables
		 WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`
	var n int
	if err := s.db.QueryRowContext(ctx, q).Scan(&n); err != nil {
		return false, "", fmt.Errorf("store: deep check: %w", err)
	}
	if n < minExpectedTables {
		return false, fmt.Sprintf("table count %d < expected %d", n, minExpectedTables), nil
	}
	return true, fmt.Sprintf("%d tables", n), nil
}

// minExpectedTables is the floor for DeepCheck: the tables
// migrations v1..v20 create plus schema_migrations. A count
// below this means the schema is missing pieces.
const minExpectedTables = 15

// pingWithTimeout is a thin wrapper around db.PingContext that
// bounds the wait. Used by health probes that should not
// block forever on a wedged connection.
func (s *Store) pingWithTimeout(d time.Duration) error {
	if s == nil || s.db == nil {
		return sql.ErrConnDone
	}
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	return s.db.PingContext(ctx)
}
