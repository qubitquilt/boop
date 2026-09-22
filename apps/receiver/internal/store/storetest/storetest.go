// Package storetest wires tests to Postgres (BOOP-290k).
//
// Every test gets a uniquely-named schema
// (`test_<random>_<name>`) inside the database
// BOOP_TEST_DATABASE_URL points at, created before the store
// opens (the migration runner then applies the full schema
// inside that schema) and dropped on t.Cleanup. This is the
// per-test Postgres analogue of the old per-test SQLite file
// in t.TempDir(): same isolation, same teardown story.
//
// Schema creation serializes on a package-level mutex (D5):
// CREATE SCHEMA is cheap but a shared test database sees
// heavy churn under -race, so the create/drop bookkeeping
// never overlaps. t.Parallel() remains safe within a schema.
package storetest

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// EnvTestDatabaseURL is the database the per-test schemas
// live in. CI provides a postgres:16-alpine service
// container (build-receiver.yaml); locally `make dev-db` +
// the same env var.
const EnvTestDatabaseURL = "BOOP_TEST_DATABASE_URL"

var (
	schemaMu sync.Mutex
	// nameSanitizer strips everything but word chars from
	// t.Name() so the schema name stays identifier-safe.
	nameSanitizer = regexp.MustCompile(`[^a-zA-Z0-9]+`)
)

// Open returns a *store.Store bound to a fresh per-test
// schema. The schema (and everything in it) is dropped when
// the test finishes. Fatal on any setup failure — a test
// that cannot get a database is a broken environment, not a
// skip: CI gates on this database existing.
func Open(t *testing.T) *store.Store {
	t.Helper()
	base := os.Getenv(EnvTestDatabaseURL)
	if base == "" {
		t.Fatalf("storetest: %s is required (per-test schema database)", EnvTestDatabaseURL)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	schema := schemaName(t)
	schemaMu.Lock()
	admin, err := store.OpenAdmin(ctx, base)
	if err != nil {
		schemaMu.Unlock()
		t.Fatalf("storetest: admin open: %v", err)
	}
	if _, err := admin.ExecContext(ctx, fmt.Sprintf(`CREATE SCHEMA IF NOT EXISTS %s`, schema)); err != nil {
		_ = admin.Close()
		schemaMu.Unlock()
		t.Fatalf("storetest: create schema %s: %v", schema, err)
	}
	_ = admin.Close()
	schemaMu.Unlock()

	s, err := store.Open(ctx, dsnForSchema(base, schema))
	if err != nil {
		t.Fatalf("storetest: open %s: %v", schema, err)
	}
	t.Cleanup(func() {
		_ = s.Close()
		schemaMu.Lock()
		defer schemaMu.Unlock()
		admin, err := store.OpenAdmin(context.Background(), base)
		if err != nil {
			return
		}
		defer admin.Close()
		dctx, dcancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer dcancel()
		_, _ = admin.ExecContext(dctx, fmt.Sprintf(`DROP SCHEMA IF EXISTS %s CASCADE`, schema))
	})
	return s
}

// schemaName derives a unique, identifier-safe schema name:
// `test_<rand6>_<testname>`. The random suffix keeps
// subtests and parallel packages from colliding on the
// shared database; the test name keeps a failed run's
// leftover schema identifiable.
func schemaName(t *testing.T) string {
	b := make([]byte, 3)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	name := nameSanitizer.ReplaceAllString(t.Name(), "_")
	if len(name) > 40 {
		name = name[:40]
	}
	name = strings.Trim(name, "_")
	if name == "" {
		name = "test"
	}
	return "test_" + hex.EncodeToString(b) + "_" + strings.ToLower(name)
}

// dsnForSchema appends the schema's search_path to the base
// DSN (pgx forwards unknown query params as runtime
// parameters). The store's Open adds TimeZone=UTC on top.
func dsnForSchema(base, schema string) string {
	sep := "?"
	if strings.Contains(base, "?") {
		sep = "&"
	}
	return base + sep + "search_path=" + schema
}
