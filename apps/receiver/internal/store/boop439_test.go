package store

import (
	"context"
	"testing"
)

func TestBOOP439_MigrationPreservesUnstampedFindings(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")
	if err := s.ReplaceFindings(ctx, "run-1", []Finding{{ID: "F1", Lens: "api", Severity: "info", Headline: "legacy", Rationale: "checked", Posted: true}}); err != nil {
		t.Fatal(err)
	}
	// Recreate the populated v48 schema and exercise the upgrade driver.
	if _, err := s.db.ExecContext(ctx, `ALTER TABLE findings DROP COLUMN kind`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM schema_migrations WHERE version >= 49`); err != nil {
		t.Fatal(err)
	}
	if err := applyMigrations(s.db); err != nil {
		t.Fatal(err)
	}
	var isNull bool
	if err := s.db.QueryRowContext(ctx, `SELECT kind IS NULL FROM findings WHERE id = 'F1'`).Scan(&isNull); err != nil || !isNull {
		t.Fatalf("legacy kind null = %v, err = %v", isNull, err)
	}
	rows, err := s.ListFindings(ctx, "run-1")
	if err != nil || len(rows) != 1 || rows[0].Kind != "" {
		t.Fatalf("legacy rows: %+v, %v", rows, err)
	}
}
