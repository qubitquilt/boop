package store

// BOOP-1370 tests: the v70 migration renames the tier ceiling column
// from max_skills_per_review to max_packets_per_review.
//
// Same exit criterion as v51 and v54: the upgrade path, not the fresh
// database. A fresh Open runs v22 and then v70, so the column is
// already renamed and the ladder already reads in packets. The case
// that matters is a database that carried the old column: the rename
// has to land there without losing a row or a number.

import (
	"context"
	"testing"
)

// rewindBelowV70 clears the v70 stamp so the next Open applies the
// migration again. It runs on the store's own connection, whose
// search_path pins the per-test schema.
func rewindBelowV70(t *testing.T, s *Store) {
	t.Helper()
	if _, err := s.db.ExecContext(context.Background(),
		`DELETE FROM schema_migrations WHERE version >= 70`); err != nil {
		t.Fatalf("rewind schema_migrations: %v", err)
	}
}

// TestV70_RenamesTheCeilingColumnToPackets covers the schema the
// migration leaves behind: the packet column carries the ladder, the
// skill column is gone, and the numbers are the ones the ladder has
// always seeded.
func TestV70_RenamesTheCeilingColumnToPackets(t *testing.T) {
	ctx, dsn := openMigrationSchema(t)
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })

	has, err := hasColumn(ctx, s.db, "tier_skill_quotas", "max_packets_per_review")
	if err != nil {
		t.Fatalf("read the columns: %v", err)
	}
	if !has {
		t.Error("the packet column is missing")
	}
	legacy, err := hasColumn(ctx, s.db, "tier_skill_quotas", "max_skills_per_review")
	if err != nil {
		t.Fatalf("read the columns: %v", err)
	}
	if legacy {
		t.Error("the skill column survived the rename")
	}

	// The ladder is read straight out of the migrated column, so the
	// test proves the schema and not just the accessor.
	rows, err := s.db.QueryContext(ctx,
		`SELECT tier, max_packets_per_review FROM tier_skill_quotas ORDER BY tier ASC`)
	if err != nil {
		t.Fatalf("read the ladder: %v", err)
	}
	defer rows.Close()
	got := map[string]int{}
	for rows.Next() {
		var tier string
		var ceiling int
		if err := rows.Scan(&tier, &ceiling); err != nil {
			t.Fatalf("scan the ladder: %v", err)
		}
		got[tier] = ceiling
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("read the ladder: %v", err)
	}
	want := map[string]int{"solo": 3, "power_solo": 5, "team": 8, "enterprise": 12}
	for tier, ceiling := range want {
		if got[tier] != ceiling {
			t.Errorf("%s ceiling = %d, want %d", tier, got[tier], ceiling)
		}
	}
}

// TestV70_KeepsTheRowsAndTheNumbers covers the upgrade itself: a
// database that carried the old column keeps its rows, its tuned
// ceiling, and its values through the rename.
func TestV70_KeepsTheRowsAndTheNumbers(t *testing.T) {
	ctx, dsn := openMigrationSchema(t)
	s1, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("first open: %v", err)
	}
	// Put the schema back the way a pre-1370 database holds it: the
	// old column name, and an operator's tuned ceiling written under
	// it.
	if _, err := s1.db.ExecContext(ctx, `
		ALTER TABLE tier_skill_quotas
			RENAME COLUMN max_packets_per_review TO max_skills_per_review
	`); err != nil {
		t.Fatalf("restore the old column: %v", err)
	}
	if _, err := s1.db.ExecContext(ctx, `
		UPDATE tier_skill_quotas SET max_skills_per_review = 7 WHERE tier = 'solo'
	`); err != nil {
		t.Fatalf("write the old column: %v", err)
	}
	rewindBelowV70(t, s1)
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	// Re-open: migrateV70 runs and must carry the row across.
	s2, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("re-open (v70 migration): %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })
	q, err := s2.GetTierPacketQuota(ctx, PlanSolo)
	if err != nil {
		t.Fatalf("read the solo ceiling: %v", err)
	}
	if q.MaxPacketsPerReview != 7 {
		t.Errorf("solo ceiling = %d, want 7 (the rename keeps the number)", q.MaxPacketsPerReview)
	}
}

// TestV70_IsIdempotent covers the second pass: the block runs again
// on a database that already carries the packet column, and it must
// neither fail nor change a row.
func TestV70_IsIdempotent(t *testing.T) {
	ctx, dsn := openMigrationSchema(t)
	s1, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("first open: %v", err)
	}
	rewindBelowV70(t, s1)
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("re-open (v70 migration): %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })
	q, err := s2.GetTierPacketQuota(ctx, PlanSolo)
	if err != nil {
		t.Fatalf("read the solo ceiling: %v", err)
	}
	if q.MaxPacketsPerReview != 3 {
		t.Errorf("solo ceiling = %d, want 3 (the second run changed the number)", q.MaxPacketsPerReview)
	}
	if q.Description != "three packets per review" {
		t.Errorf("solo description = %q, want the packet wording", q.Description)
	}
}
