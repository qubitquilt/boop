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
	// A whitespace-only snippet normalizes to empty, so it is absent by
	// the same rule the key derivation applies (review F3) — and must
	// not erase the stored anchor either.
	ws := "  \n\t"
	f.Snippet = &ws
	if row = seed(); row.Snippet != moved {
		t.Fatalf("whitespace-only report erased snippet: %+v", row)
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

// TestBOOP431_KeyedNullRowFillsFromSeed covers the production population
// this ticket inherits (review F4): rows the BOOP-301 runners keyed from
// a snippet before the receiver stored one. The fill must ride the keyed
// fast path — a report whose snippet derives the row's own key — with no
// v1-fingerprint collision needed.
func TestBOOP431_KeyedNullRowFillsFromSeed(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")
	key := PRFindingKey("correctness", "c.go", "keep this")
	if _, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: PRFindingFingerprint("correctness", "c.go", 30, "c headline"),
		FindingKey:  key, Lens: "correctness", Severity: "high",
		Path: "c.go", Line: 30, Headline: "c headline",
	}); err != nil {
		t.Fatal(err)
	}
	if row, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, key); err != nil || row.Snippet != "" {
		t.Fatalf("seeded keyed row should start snippet-less: %+v, %v", row, err)
	}
	path, line, verbatim := "c.go", 30, "keep this"
	if _, err := s.SeedPRFindingsForRun(ctx, "run-1", []Finding{{
		ID: "F9", Lens: "correctness", Severity: "high", Path: &path, Line: &line,
		Snippet: &verbatim, Headline: "c headline", Posted: true,
	}}); err != nil {
		t.Fatal(err)
	}
	row, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, key)
	if err != nil || row.Snippet != verbatim || row.FindingKey != key || row.Line != 30 {
		t.Fatalf("keyed fill: %+v, %v", row, err)
	}
}

// TestBOOP431_SnippetFollowsIdentity pins the review-F1 rule: the stored
// (finding_key, snippet) pair stays self-consistent. A reworded re-report
// is a different k2 identity colliding on the v1 fingerprint; it updates
// the row's facts under the preserved key but keeps the stored anchor.
// The duplicate-row split when that reworded finding later moves is
// pre-existing BOOP-301 content-key behavior — it does not depend on
// which snippet the row kept — and pinning it here makes any future
// identity change a deliberate decision rather than drift.
func TestBOOP431_SnippetFollowsIdentity(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")
	path := "a.go"
	first := "return nil"
	fp := PRFindingFingerprint("correctness", path, 10, "nil return")
	key1 := PRFindingKey("correctness", path, first)
	line := 10
	if _, err := s.SeedPRFindingsForRun(ctx, "run-1", []Finding{{
		ID: "F1", Lens: "correctness", Severity: "high", Path: &path, Line: &line,
		Snippet: &first, Headline: "nil return", Posted: true,
	}}); err != nil {
		t.Fatal(err)
	}
	// A reworded re-report at the same line + headline: same v1
	// fingerprint, different k2 identity.
	reworded := "return errors.New(\"nope\")"
	key2 := PRFindingKey("correctness", path, reworded)
	if key2 == key1 {
		t.Fatal("reworded snippet must derive a different key")
	}
	if _, err := s.SeedPRFindingsForRun(ctx, "run-1", []Finding{{
		ID: "F2", Lens: "correctness", Severity: "high", Path: &path, Line: &line,
		Snippet: &reworded, Headline: "nil return", Rationale: "reworded", Posted: true,
	}}); err != nil {
		t.Fatal(err)
	}
	row, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
	if err != nil {
		t.Fatal(err)
	}
	if row.FindingKey != key1 || row.Snippet != first || row.Rationale != "reworded" {
		t.Fatalf("conflict must take the new facts but keep the stored pair: %+v", row)
	}
	// The reworded finding later moves: its own key and fingerprint both
	// miss, so it lands a second row carrying its own anchor.
	line2 := 40
	if _, err := s.SeedPRFindingsForRun(ctx, "run-1", []Finding{{
		ID: "F3", Lens: "correctness", Severity: "high", Path: &path, Line: &line2,
		Snippet: &reworded, Headline: "nil return", Posted: true,
	}}); err != nil {
		t.Fatal(err)
	}
	rows, err := s.ListOpenPRFindings(ctx, "acme", "acme", "boop", 7, 200)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d, want 2 (the reworded move splits under the content key)", len(rows))
	}
	byKey := make(map[string]PRFinding, len(rows))
	for _, r := range rows {
		byKey[r.FindingKey] = r
	}
	r1, ok1 := byKey[key1]
	r2, ok2 := byKey[key2]
	if !ok1 || !ok2 || r1.Snippet != first || r2.Snippet != reworded {
		t.Fatalf("both rows must carry their own identity's anchor: %+v", rows)
	}
	if PRFindingKey(r1.Lens, r1.Path, r1.Snippet) != key1 {
		t.Errorf("row 1 pair is not self-consistent: %+v", r1)
	}
	if PRFindingKey(r2.Lens, r2.Path, r2.Snippet) != key2 {
		t.Errorf("row 2 pair is not self-consistent: %+v", r2)
	}
}
