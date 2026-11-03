package store

// BOOP-468: the v51 migration re-binds the seeded `docs` PR-type pool
// to the doc-accuracy lens on databases that predate the lens.
//
// The exit criterion is the upgrade path, not the fresh database: a
// fresh Open inserts the docs row carrying the new pool already, so
// migrateV51 finds nothing to rewrite — which proves nothing about a
// deployment that already holds the pre-fix row. So each case plants a
// row by hand, rewinds schema_migrations past v51, re-opens, and checks
// what the row became.

import (
	"context"
	"os"
	"testing"
)

// writeDocsPool writes the pool for the `docs` PR type directly,
// bypassing SeedPRTypeExperts — the tests need to place a row the
// migration is supposed to act on.
func writeDocsPool(t *testing.T, s *Store, raw string) {
	t.Helper()
	if _, err := s.db.ExecContext(context.Background(), `
		INSERT INTO pr_type_experts (pr_type, skill_names)
		VALUES ('docs', $1::jsonb)
		ON CONFLICT (pr_type) DO UPDATE SET skill_names = EXCLUDED.skill_names
	`, raw); err != nil {
		t.Fatalf("write docs pool: %v", err)
	}
}

// readDocsPool reads the `docs` pool back through the store API.
func readDocsPool(t *testing.T, s *Store) []string {
	t.Helper()
	got, err := s.GetPRTypeExpert(context.Background(), "docs")
	if err != nil {
		t.Fatalf("read docs pool: %v", err)
	}
	return got.SkillNames
}

// rewindBelowV51 clears the v51 stamp so the next Open applies the
// migration again. It runs on the store's own connection, whose
// search_path pins the per-test schema.
func rewindBelowV51(t *testing.T, s *Store) {
	t.Helper()
	if _, err := s.db.ExecContext(context.Background(),
		`DELETE FROM schema_migrations WHERE version >= 51`); err != nil {
		t.Fatalf("rewind schema_migrations: %v", err)
	}
}

// TestV51_RebindsTheSeededDocsPool covers the production case this
// migration exists for: a database seeded before BOOP-468 still holds
// the code-style pool, and the seed alone would never refresh it.
func TestV51_RebindsTheSeededDocsPool(t *testing.T) {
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

	dsn := dsnWithSchema(base, schema)
	s1, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("first open: %v", err)
	}
	// The pre-BOOP-468 pool: doc-accuracy is absent, which is why the
	// bench run's docs PR produced zero documentation findings.
	writeDocsPool(t, s1, docsPoolOldSeedV51)
	rewindBelowV51(t, s1)
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	// Re-open: migrateV51 runs against the planted row and must move
	// it to the new pool.
	s2, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("re-open (v51 migration): %v", err)
	}
	want := []string{"doc-accuracy", "naming-clarity", "magic-values"}
	got := readDocsPool(t, s2)
	if len(got) != len(want) {
		t.Fatalf("docs pool = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("docs pool[%d] = %q, want %q", i, got[i], want[i])
		}
	}

	// A second pass is a no-op: the row now holds the new pool, so it
	// no longer matches the old value the UPDATE guards on.
	rewindBelowV51(t, s2)
	if err := s2.Close(); err != nil {
		t.Fatalf("close (second): %v", err)
	}
	s3, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("third open: %v", err)
	}
	t.Cleanup(func() { _ = s3.Close() })
	if again := readDocsPool(t, s3); len(again) != len(want) || again[0] != "doc-accuracy" {
		t.Errorf("second migration run changed the pool: %v", again)
	}
}

// TestV51_PreservesAnOperatorPatchedDocsPool pins the other half of the
// contract: the seed is deliberately insert-only so an operator's PATCH
// survives a re-seed, and this migration must not break that. A row
// holding a custom pool no longer matches the old seeded value, so the
// UPDATE skips it.
func TestV51_PreservesAnOperatorPatchedDocsPool(t *testing.T) {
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

	dsn := dsnWithSchema(base, schema)
	s1, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("first open: %v", err)
	}
	// An operator's edit: a pool that is neither the old nor the new
	// seed, so the guard must not match it.
	patched := `["naming-clarity","scenario-walk"]`
	writeDocsPool(t, s1, patched)
	rewindBelowV51(t, s1)
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("re-open (v51 migration): %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })

	if got := readDocsPool(t, s2); len(got) != 2 || got[0] != "naming-clarity" || got[1] != "scenario-walk" {
		t.Errorf("operator-patched docs pool = %v, want %s", got, patched)
	}
}
