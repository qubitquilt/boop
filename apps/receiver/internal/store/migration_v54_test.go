package store

// BOOP-469: the v54 migration re-binds the seeded feature, refactor and
// infra PR-type pools to the performance lens on databases that predate
// it.
//
// Same exit criterion as v51: the upgrade path, not the fresh database.
// A fresh Open seeds the new pools already, so migrateV54 finds nothing
// to rewrite — which proves nothing about a deployment that already
// holds the pre-fix rows. Each case plants a row by hand, rewinds
// schema_migrations past v54, re-opens, and checks what the row became.

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

// writePRTypePool writes one PR type's pool directly, bypassing
// SeedPRTypeExperts — the tests need to place a row the migration is
// supposed to act on.
func writePRTypePool(t *testing.T, s *Store, prType, raw string) {
	t.Helper()
	if _, err := s.db.ExecContext(context.Background(), `
		INSERT INTO pr_type_experts (pr_type, skill_names)
		VALUES ($1, $2::jsonb)
		ON CONFLICT (pr_type) DO UPDATE SET skill_names = EXCLUDED.skill_names
	`, prType, raw); err != nil {
		t.Fatalf("write %s pool: %v", prType, err)
	}
}

// readPRTypePool reads one PR type's pool back through the store API.
func readPRTypePool(t *testing.T, s *Store, prType string) []string {
	t.Helper()
	got, err := s.GetPRTypeExpert(context.Background(), prType)
	if err != nil {
		t.Fatalf("read %s pool: %v", prType, err)
	}
	return got.SkillNames
}

// rewindBelowV54 clears the v54 stamp so the next Open applies the
// migration again. It runs on the store's own connection, whose
// search_path pins the per-test schema.
func rewindBelowV54(t *testing.T, s *Store) {
	t.Helper()
	if _, err := s.db.ExecContext(context.Background(),
		`DELETE FROM schema_migrations WHERE version >= 54`); err != nil {
		t.Fatalf("rewind schema_migrations: %v", err)
	}
}

// decodePool decodes a seeded pool literal into its skill-name slice.
func decodePool(t *testing.T, raw string) []string {
	t.Helper()
	var names []string
	if err := json.Unmarshal([]byte(raw), &names); err != nil {
		t.Fatalf("decode pool %s: %v", raw, err)
	}
	return names
}

// openMigrationSchema creates the per-test schema and returns the DSN
// the migration tests open twice (once to plant a row, once to migrate).
func openMigrationSchema(t *testing.T) (context.Context, string) {
	t.Helper()
	base := os.Getenv(EnvTestDatabaseURL)
	if base == "" {
		t.Fatalf("%s is required", EnvTestDatabaseURL)
	}
	ctx := context.Background()
	schema := testSchemaName(t)
	admin, err := OpenAdmin(ctx, base)
	if err != nil {
		t.Fatalf("admin open: %v", err)
	}
	defer admin.Close()
	if _, err := admin.ExecContext(ctx, `CREATE SCHEMA IF NOT EXISTS `+schema); err != nil {
		t.Fatalf("create schema: %v", err)
	}
	t.Cleanup(func() {
		_, _ = admin.ExecContext(context.Background(), `DROP SCHEMA IF EXISTS `+schema+` CASCADE`)
	})
	return ctx, dsnWithSchema(base, schema)
}

// TestV54_RebindsTheSeededPerformancePools covers the production case
// this migration exists for: a database seeded before BOOP-469 still
// holds the pre-lens pools, and the insert-only seed would never
// refresh them.
func TestV54_RebindsTheSeededPerformancePools(t *testing.T) {
	ctx, dsn := openMigrationSchema(t)
	s1, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("first open: %v", err)
	}
	for _, rebound := range performanceLensPoolRebindsV54 {
		writePRTypePool(t, s1, rebound.prType, rebound.oldSeed)
	}
	rewindBelowV54(t, s1)
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	// Re-open: migrateV54 runs against the planted rows and must move
	// each one to its new pool.
	s2, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("re-open (v54 migration): %v", err)
	}
	for _, rebound := range performanceLensPoolRebindsV54 {
		got := readPRTypePool(t, s2, rebound.prType)
		want := decodePool(t, rebound.newSeed)
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s pool = %v, want %v", rebound.prType, got, want)
		}
	}

	// A second pass is a no-op: the rows now hold the new pools, so
	// they no longer match the old values the UPDATE guards on.
	rewindBelowV54(t, s2)
	if err := s2.Close(); err != nil {
		t.Fatalf("close (second): %v", err)
	}
	s3, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("third open: %v", err)
	}
	t.Cleanup(func() { _ = s3.Close() })
	for _, rebound := range performanceLensPoolRebindsV54 {
		got := readPRTypePool(t, s3, rebound.prType)
		want := decodePool(t, rebound.newSeed)
		if !reflect.DeepEqual(got, want) {
			t.Errorf("second migration run changed the %s pool: %v", rebound.prType, got)
		}
	}
}

// TestV54_PreservesAnOperatorPatchedPool pins the other half of the
// contract: the seed is deliberately insert-only so an operator's PATCH
// survives a re-seed, and this migration must not break that. A row
// holding a custom pool no longer matches the old seeded value, so the
// UPDATE skips it.
func TestV54_PreservesAnOperatorPatchedPool(t *testing.T) {
	ctx, dsn := openMigrationSchema(t)
	s1, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("first open: %v", err)
	}
	// An operator's edit: a feature pool that is neither the old nor
	// the new seed, so the guard must not match it.
	patched := `["api-surface","performance-lens"]`
	writePRTypePool(t, s1, "feature", patched)
	rewindBelowV54(t, s1)
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("re-open (v54 migration): %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })

	if got := readPRTypePool(t, s2, "feature"); !reflect.DeepEqual(got, decodePool(t, patched)) {
		t.Errorf("operator-patched feature pool = %v, want %s", got, patched)
	}
}
