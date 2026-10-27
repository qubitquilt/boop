package store

import (
	"context"
	"testing"
)

func TestBOOP431_MigrationPreservesLegacyRows(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")
	fp := PRFindingFingerprint("correctness", "a.go", 10, "legacy")
	if _, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fp, Lens: "correctness", Severity: "high", Path: "a.go", Line: 10, Headline: "legacy",
	}); err != nil {
		t.Fatal(err)
	}
	// Recreate the populated v47 schema and exercise the real upgrade driver.
	if _, err := s.db.ExecContext(ctx, `ALTER TABLE pr_findings DROP COLUMN snippet`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM schema_migrations WHERE version >= 48`); err != nil {
		t.Fatal(err)
	}
	if err := applyMigrations(s.db); err != nil {
		t.Fatalf("upgrade: %v", err)
	}
	var isNull bool
	if err := s.db.QueryRowContext(ctx, `SELECT snippet IS NULL FROM pr_findings WHERE fingerprint = $1`, fp).Scan(&isNull); err != nil {
		t.Fatal(err)
	}
	row, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
	if err != nil || !isNull || row.Snippet != "" || row.Line != 10 || row.State != PRFindingOpen {
		t.Fatalf("legacy row after upgrade: null=%v row=%+v err=%v", isNull, row, err)
	}
}

func TestBOOP431_SnippetUpserts(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")
	path, line := "a.go", 10
	snippet := "\tif x {\r\n\t  return nil\r\n\t}"
	f := Finding{ID: "F1", Lens: "correctness", Severity: "high", Path: &path, Line: &line,
		Snippet: &snippet, Headline: "legacy", Posted: true}
	fp := PRFindingFingerprint(f.Lens, path, int64(line), f.Headline)
	// A live report fills a legacy v1 row; there is no migration backfill.
	if _, err := s.UpsertPRFinding(ctx, PRFinding{TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fp, Lens: f.Lens, Severity: f.Severity, Path: path, Line: int64(line), Headline: f.Headline}); err != nil {
		t.Fatal(err)
	}
	seed := func() PRFinding {
		t.Helper()
		if _, err := s.SeedPRFindingsForRun(ctx, "run-1", []Finding{f}); err != nil {
			t.Fatal(err)
		}
		row, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	row := seed()
	if row.Snippet != snippet || row.FindingKey != PRFindingKey(f.Lens, path, snippet) {
		t.Fatalf("legacy conflict lost snippet or key: %+v", row)
	}
	// A key match uses the newest verbatim spelling even when normalized
	// identity stays the same and the line moves.
	moved := "+ if x {\n+ return nil\n+ }"
	line = 40
	f.Snippet = &moved
	row = seed()
	if row.Snippet != moved || row.Line != 40 {
		t.Fatalf("keyed update: %+v", row)
	}
	// A report without a snippet uses the original v1 fingerprint and
	// must not erase the stored value on the conflict path.
	line = 10
	f.Snippet = nil
	row = seed()
	if row.Snippet != moved {
		t.Fatalf("snippet-less report erased snippet: %+v", row)
	}
	// An empty snippet is also treated as absent.
	empty := ""
	f.Snippet = &empty
	if row = seed(); row.Snippet != moved {
		t.Fatalf("empty report erased snippet: %+v", row)
	}
	// The keyed update also keeps a snippet if its caller supplies no text.
	row.Snippet = ""
	row.Line = 41
	row, err := s.UpsertPRFinding(ctx, row)
	if err != nil || row.Snippet != moved {
		t.Fatalf("keyed update erased snippet: %+v, %v", row, err)
	}
	rows, err := s.ListOpenPRFindings(ctx, "acme", "acme", "boop", 7, 200)
	if err != nil || len(rows) != 1 || rows[0].Snippet != moved {
		t.Fatalf("open set: %+v, %v", rows, err)
	}
}
