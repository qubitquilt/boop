// Package storetest wires tests to Postgres (BOOP-47).
//
// Every test gets its own database, cloned from a template
// that is migrated once per test process (pgtest). The
// template applies the full migration chain, so every test
// starts from currentSchemaVersion without replaying it.
//
// Before BOOP-497 the isolation was a per-test schema inside
// one shared database, and each test re-ran all 53
// migrations. That made every store-backed test cost about a
// second and grew with each landed migration; the template
// removes both the replay and the database-wide advisory-lock
// contention that the schema approach created between
// packages.
//
// t.Parallel() remains safe: each test owns a database, so
// no two tests share a table.
package storetest

import (
	"context"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/pgtest"
)

// EnvTestDatabaseURL is the database instance the per-test
// databases are created in. CI provides a postgres:16-alpine
// sidecar (build-receiver.yaml); locally `make dev-db` + the
// same env var.
const EnvTestDatabaseURL = pgtest.EnvTestDatabaseURL

// Open returns a *store.Store bound to a fresh database,
// cloned from the process template and dropped when the test
// finishes. Fatal on any setup failure — a test that cannot
// get a database is a broken environment, not a skip: CI
// gates on this database existing.
func Open(t *testing.T) *store.Store {
	t.Helper()
	dsn := pgtest.Fresh(t, migrate)
	s, err := store.Open(context.Background(), dsn)
	if err != nil {
		t.Fatalf("storetest: open clone: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

// migrate brings the template to the current schema. It runs
// once per test process, not once per test.
func migrate(ctx context.Context, dsn string) error {
	s, err := store.Open(ctx, dsn)
	if err != nil {
		return err
	}
	return s.Close()
}
