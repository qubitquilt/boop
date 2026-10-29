package store

// BOOP-120: the pr_findings + pr_summaries store tests. The
// exit criteria: a create → list → resolve round trip against
// real Postgres, a pr_findings row surviving PruneRuns
// deleting the run that created it, an idempotent backfill,
// and a repair pass that reports 0 on a consistent database
// and the true count after a prs row is deliberately deleted.

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func seedPRWithRun(t *testing.T, s *Store, tenantID, owner, repo string, prNumber int, runID string) {
	t.Helper()
	if _, err := s.UpsertTenant(context.Background(), Tenant{
		ID: tenantID, DisplayName: tenantID, Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := s.UpsertPR(context.Background(), PR{
		TenantID: tenantID, Owner: owner, Repo: repo, PRNumber: prNumber, State: PRStateOpen,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	if runID == "" {
		return
	}
	now := time.Now().UTC()
	if _, err := s.UpsertRun(context.Background(), Run{
		ID: runID, Owner: owner, Repo: repo, PRNumber: prNumber,
		CommitSHA: "abc1234", Status: StatusSucceeded,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
		TenantID: tenantID,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
}

func TestPRFinding_RoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")

	fingerprint := PRFindingFingerprint("correctness", "internal/store/prs.go", 42, "off-by-one")
	first, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fingerprint,
		Lens:        "correctness", Severity: "high",
		Path: "internal/store/prs.go", Line: 42,
		Headline: "off-by-one", Rationale: "the loop skips the last element",
		FirstSeenRunID: "run-1", LastSeenRunID: "run-1",
	})
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if first.State != PRFindingOpen {
		t.Errorf("state = %q, want open", first.State)
	}
	if first.ResolveAttempts != 0 || first.PostedCommentID != 0 || !first.ResolvedAt.IsZero() {
		t.Errorf("fresh row should carry no resolution state: %+v", first)
	}

	// A re-report from a later run: facts and last_seen follow
	// the newest sighting; first_seen and state are preserved.
	second, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fingerprint,
		Lens:        "correctness", Severity: "medium",
		Path: "internal/store/prs.go", Line: 42,
		Headline: "off-by-one", Rationale: "re-reported with a tighter rationale",
		FirstSeenRunID: "run-2", LastSeenRunID: "run-2",
	})
	if err != nil {
		t.Fatalf("re-upsert: %v", err)
	}
	if second.Rationale != "re-reported with a tighter rationale" || second.Severity != "medium" {
		t.Errorf("re-report did not overwrite the facts: %+v", second)
	}
	if second.LastSeenRunID != "run-2" {
		t.Errorf("last_seen_run_id = %q, want run-2", second.LastSeenRunID)
	}
	if !second.FirstSeenAt.Equal(first.FirstSeenAt) || second.FirstSeenRunID != "run-1" {
		t.Errorf("re-report disturbed first_seen: %+v", second)
	}
	if second.State != PRFindingOpen {
		t.Errorf("re-report changed state to %q", second.State)
	}

	open, err := s.ListOpenPRFindings(ctx, "acme", "acme", "boop", 7, 50)
	if err != nil {
		t.Fatalf("list open: %v", err)
	}
	if len(open) != 1 || open[0].Fingerprint != fingerprint {
		t.Errorf("open list = %+v, want the one finding", open)
	}

	if err := s.MarkPRFindingResolved(ctx, "acme", "acme", "boop", 7, fingerprint, "run-2"); err != nil {
		t.Fatalf("resolve: %v", err)
	}
	got, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fingerprint)
	if err != nil {
		t.Fatalf("get after resolve: %v", err)
	}
	if got.State != PRFindingResolved || got.ResolvedRunID != "run-2" || got.ResolvedAt.IsZero() {
		t.Errorf("resolution anchors missing: %+v", got)
	}
	// The re-report after a resolution must not reopen the
	// finding (the upsert never writes state).
	if _, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fingerprint, Lens: "correctness", Severity: "high",
		Headline: "off-by-one", LastSeenRunID: "run-3",
	}); err != nil {
		t.Fatalf("re-report after resolve: %v", err)
	}
	if got, err = s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fingerprint); err != nil {
		t.Fatalf("get after re-report: %v", err)
	}
	if got.State != PRFindingResolved {
		t.Errorf("re-report reopened the finding: state = %q", got.State)
	}

	open, err = s.ListOpenPRFindings(ctx, "acme", "acme", "boop", 7, 50)
	if err != nil {
		t.Fatalf("list open after resolve: %v", err)
	}
	if len(open) != 0 {
		t.Errorf("open list = %+v, want empty", open)
	}

	// The thread bookkeeping lands and clears.
	if err := s.SetPRFindingThreadNode(ctx, "acme", "acme", "boop", 7, fingerprint, "MDIzOlB1bGxSZXF1ZXN0UmV2aWV3VGhyZWFk", 987654); err != nil {
		t.Fatalf("set thread node: %v", err)
	}
	got, err = s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fingerprint)
	if err != nil {
		t.Fatalf("get after thread node: %v", err)
	}
	if got.GitHubThreadNodeID == "" || got.PostedCommentID != 987654 {
		t.Errorf("thread bookkeeping missing: %+v", got)
	}
	if err := s.SetPRFindingThreadNode(ctx, "acme", "acme", "boop", 7, fingerprint, "", 0); err != nil {
		t.Fatalf("clear thread node: %v", err)
	}
	if got, err = s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fingerprint); err != nil {
		t.Fatalf("get after clear: %v", err)
	}
	if got.GitHubThreadNodeID != "" || got.PostedCommentID != 0 {
		t.Errorf("thread bookkeeping did not clear: %+v", got)
	}

	// Validation and the unknown-finding sentinel.
	if _, err := s.UpsertPRFinding(ctx, PRFinding{TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7, State: PRFindingState("bogus")}); err == nil {
		t.Error("bad state accepted")
	}
	if _, err := s.UpsertPRFinding(ctx, PRFinding{TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7}); err == nil {
		t.Error("empty fingerprint accepted")
	}
	if err := s.MarkPRFindingResolved(ctx, "acme", "acme", "boop", 7, "no-such-fingerprint", "run-1"); !errors.Is(err, ErrUnknownPRFinding) {
		t.Errorf("resolve missing: err = %v, want ErrUnknownPRFinding", err)
	}
	if err := s.SetPRFindingThreadNode(ctx, "acme", "acme", "boop", 99, fingerprint, "n", 1); !errors.Is(err, ErrUnknownPRFinding) {
		t.Errorf("thread node missing pr: err = %v, want ErrUnknownPRFinding", err)
	}
}

func TestPRFinding_SurvivesPrune(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")

	fingerprint := PRFindingFingerprint("economy", "handler.go", 10, "wasteful call")
	if _, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fingerprint, Lens: "economy", Severity: "low",
		Path: "handler.go", Line: 10, Headline: "wasteful call",
		FirstSeenRunID: "run-1", LastSeenRunID: "run-1",
	}); err != nil {
		t.Fatalf("upsert: %v", err)
	}

	// Delete everything out of runs (retention -1h => cutoff in
	// the future). The findings table cascades away; the
	// pr_findings row must not.
	n, err := s.PruneRuns(ctx, -time.Hour)
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if n != 1 {
		t.Errorf("pruned %d runs, want 1", n)
	}
	got, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fingerprint)
	if err != nil {
		t.Fatalf("pr_finding did not survive PruneRuns: %v", err)
	}
	if got.State != PRFindingOpen {
		t.Errorf("state = %q after prune, want open", got.State)
	}
}

func TestPRSummary_RoundTripAndLatest(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "")

	older := time.Now().UTC().Add(-time.Hour)
	newer := time.Now().UTC()
	if _, err := s.UpsertPRSummary(ctx, PRSummary{
		RunID: "run-1", TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: "aaaaaaa", Verdict: "approve", Narrative: "first pass",
		Classification:     json.RawMessage(`{"type":"bug_fix","confidence":"high"}`),
		FindingsBySeverity: `{"high":1}`, CreatedAt: older,
	}); err != nil {
		t.Fatalf("summary 1: %v", err)
	}
	if _, err := s.UpsertPRSummary(ctx, PRSummary{
		RunID: "run-2", TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: "bbbbbbb", Verdict: "request_changes", Narrative: "second pass",
		Lenses: `["correctness"]`, CreatedAt: newer,
	}); err != nil {
		t.Fatalf("summary 2: %v", err)
	}

	latest, err := s.LatestPRSummary(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("latest: %v", err)
	}
	if latest.RunID != "run-2" || latest.Verdict != "request_changes" || latest.Lenses != `["correctness"]` {
		t.Errorf("latest = %+v, want run-2", latest)
	}

	// BOOP-456: the classification round-trips as an object. The
	// TEXT column carries the raw JSON; the scanner re-types it
	// (a driver string cannot scan straight into RawMessage) and
	// the field marshals back out as an object, not a quoted
	// string.
	olderSummary, err := s.GetPRSummary(ctx, "run-1")
	if err != nil {
		t.Fatalf("get run-1: %v", err)
	}
	var cls struct {
		Type       string `json:"type"`
		Confidence string `json:"confidence"`
	}
	if err := json.Unmarshal(olderSummary.Classification, &cls); err != nil {
		t.Fatalf("classification must marshal as an object, got %q: %v", olderSummary.Classification, err)
	}
	if cls.Type != "bug_fix" || cls.Confidence != "high" {
		t.Errorf("classification = %+v, want bug_fix/high", cls)
	}

	// A retried POST with fuller content overwrites.
	if _, err := s.UpsertPRSummary(ctx, PRSummary{
		RunID: "run-1", TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: "aaaaaaa", Verdict: "approve", Narrative: "retried with narrative",
		FailedExperts: `["security"]`, CreatedAt: older,
	}); err != nil {
		t.Fatalf("summary retry: %v", err)
	}
	got, err := s.GetPRSummary(ctx, "run-1")
	if err != nil {
		t.Fatalf("get after retry: %v", err)
	}
	if got.Narrative != "retried with narrative" || got.FailedExperts != `["security"]` {
		t.Errorf("retry did not overwrite: %+v", got)
	}

	if _, err := s.LatestPRSummary(ctx, "acme", "acme", "boop", 99); !errors.Is(err, ErrUnknownPRSummary) {
		t.Errorf("latest on unknown pr: err = %v, want ErrUnknownPRSummary", err)
	}
}

func TestBackfillPRFindings_Idempotent(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")

	// run-2 on the same PR re-reports run-1's first finding and
	// adds a new one: three per-run findings, two pr_findings
	// rows, and the grouped row's first_seen anchored on run-1.
	now := time.Now().UTC()
	if _, err := s.UpsertRun(ctx, Run{
		ID: "run-2", Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "bcdefgh", Status: StatusSucceeded,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed run-2: %v", err)
	}
	path := "handler.go"
	line := 10
	line2 := 20
	if err := s.ReplaceFindings(ctx, "run-1", []Finding{
		{ID: "f1", RunID: "run-1", Lens: "economy", Severity: "low", Path: &path, Line: &line,
			Headline: "wasteful call", Rationale: "r1", Posted: true, RecordedAt: now.Add(-2 * time.Hour)},
		{ID: "f2", RunID: "run-1", Lens: "correctness", Severity: "high", Path: &path, Line: &line2,
			Headline: "nil deref", Rationale: "r2", Posted: true, RecordedAt: now.Add(-2 * time.Hour)},
	}); err != nil {
		t.Fatalf("seed findings run-1: %v", err)
	}
	if err := s.ReplaceFindings(ctx, "run-2", []Finding{
		{ID: "f1", RunID: "run-2", Lens: "economy", Severity: "low", Path: &path, Line: &line,
			Headline: "wasteful call", Rationale: "r1 again", Posted: true, RecordedAt: now},
	}); err != nil {
		t.Fatalf("seed findings run-2: %v", err)
	}

	n1, err := s.BackfillPRFindings(ctx)
	if err != nil {
		t.Fatalf("backfill: %v", err)
	}
	if n1 != 3 {
		t.Errorf("backfill considered %d findings, want 3", n1)
	}
	rows, err := s.ListPRFindings(ctx, "acme", "acme", "boop", 7, "", 200)
	if err != nil {
		t.Fatalf("list after backfill: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("pr_findings rows = %d, want 2 (grouped by fingerprint)", len(rows))
	}
	for _, r := range rows {
		if r.State != PRFindingOpen {
			t.Errorf("backfilled row state = %q, want open", r.State)
		}
		if r.Headline == "wasteful call" {
			// The store owns findings.recorded_at (ReplaceFindings
			// stamps the write time), so the grouped row's
			// first_seen anchors on whichever finding inserted
			// first — run-1's, by pk order — and last_seen on the
			// re-report.
			if r.FirstSeenRunID != "run-1" {
				t.Errorf("grouped row first_seen_run_id = %q, want run-1", r.FirstSeenRunID)
			}
			if r.LastSeenRunID != "run-2" {
				t.Errorf("grouped row last_seen_run_id = %q, want run-2", r.LastSeenRunID)
			}
			if r.FirstSeenAt.After(r.LastSeenAt) {
				t.Errorf("first_seen %v after last_seen %v", r.FirstSeenAt, r.LastSeenAt)
			}
			if r.Rationale != "r1 again" {
				t.Errorf("grouped row rationale = %q, want the newest report", r.Rationale)
			}
		}
	}

	// A second run is a conflict on every fingerprint: same
	// count, same rows.
	n2, err := s.BackfillPRFindings(ctx)
	if err != nil {
		t.Fatalf("second backfill: %v", err)
	}
	if n2 != n1 {
		t.Errorf("second backfill considered %d, want %d", n2, n1)
	}
	rows2, err := s.ListPRFindings(ctx, "acme", "acme", "boop", 7, "", 200)
	if err != nil {
		t.Fatalf("list after second backfill: %v", err)
	}
	if len(rows2) != 2 {
		t.Errorf("second backfill created rows: %d, want 2", len(rows2))
	}
}

// seedGrandfatheredRun simulates the legacy tail the FK
// deliberately does not check: a tenant-attributed run whose PR
// has no prs row, of the shape that predates runs_pr_fkey. The
// constraint is dropped for the insert and re-added NOT VALID —
// exactly what "a row the migration never validated" means —
// so the repair pass is proven against the only gap the schema
// can actually hold. (Under the enforced FK a new run cannot
// land without its prs row: UpsertRun auto-ensures, and a raw
// insert fails the constraint.)
func seedGrandfatheredRun(t *testing.T, s *Store, id, tenantID, owner, repo string, prNumber int64) {
	t.Helper()
	ctx := context.Background()
	if _, err := s.db.ExecContext(ctx, `ALTER TABLE runs DROP CONSTRAINT runs_pr_fkey`); err != nil {
		t.Fatalf("drop runs_pr_fkey: %v", err)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	q := `INSERT INTO runs (id, owner, repo, pr_number, commit_sha, status, started_at, created_at, updated_at, tenant_id)
		VALUES ($1, $2, $3, $4, 'abc1234', 'succeeded', $5, $5, $5, $6)`
	var tenant any
	if tenantID != "" {
		tenant = tenantID
	}
	if _, err := s.db.ExecContext(ctx, q, id, owner, repo, prNumber, now, tenant); err != nil {
		t.Fatalf("seed grandfathered run %s: %v", id, err)
	}
	if _, err := s.db.ExecContext(ctx, `
		ALTER TABLE runs ADD CONSTRAINT runs_pr_fkey FOREIGN KEY
			(tenant_id, owner, repo, pr_number)
			REFERENCES prs (tenant_id, owner, repo, pr_number)
			NOT VALID`); err != nil {
		t.Fatalf("re-add runs_pr_fkey: %v", err)
	}
}

func TestRepairMissingPRs(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")

	// A consistent database reports 0.
	n, err := s.RepairMissingPRs(ctx)
	if err != nil {
		t.Fatalf("repair on consistent db: %v", err)
	}
	if n != 0 {
		t.Errorf("repair on consistent db = %d, want 0", n)
	}

	// The legacy tail: a run whose PR has no prs row, of the
	// shape that predates the FK. Repair creates the row.
	seedGrandfatheredRun(t, s, "run-legacy", "acme", "acme", "boop", 99)
	n, err = s.RepairMissingPRs(ctx)
	if err != nil {
		t.Fatalf("repair after grandfathered run: %v", err)
	}
	if n != 1 {
		t.Errorf("repair = %d, want 1", n)
	}
	got, err := s.GetPR(ctx, "acme", "acme", "boop", 99)
	if err != nil {
		t.Fatalf("repaired pr read: %v", err)
	}
	if got.State != PRStateOpen {
		t.Errorf("repaired pr state = %q, want open", got.State)
	}

	// The second pass is a no-op, and a run with no tenant
	// (NULL, the pre-BOOP-21 shape) is skipped — there is no
	// prs row to create without a tenant row to FK. (A run
	// pointing at a deleted tenant cannot exist:
	// runs.tenant_id carries an FK with ON DELETE CASCADE, so
	// the run row dies with the tenant.)
	seedGrandfatheredRun(t, s, "run-null-tenant", "", "acme", "boop", 5)
	n, err = s.RepairMissingPRs(ctx)
	if err != nil {
		t.Fatalf("second repair: %v", err)
	}
	if n != 0 {
		t.Errorf("second repair = %d, want 0", n)
	}

	// The tick reports the count once a gap exists.
	seedGrandfatheredRun(t, s, "run-gap", "acme", "acme", "boop", 77)
	res, err := s.RunRetention(ctx, 48*time.Hour, 0)
	if err != nil {
		t.Fatalf("retention tick: %v", err)
	}
	if res.Repaired != 1 {
		t.Errorf("tick repaired = %d, want 1", res.Repaired)
	}
	if _, err := s.GetPR(ctx, "acme", "acme", "boop", 77); err != nil {
		t.Errorf("tick did not recreate the prs row: %v", err)
	}
	// And the next tick is quiet again.
	res, err = s.RunRetention(ctx, 48*time.Hour, 0)
	if err != nil {
		t.Fatalf("second retention tick: %v", err)
	}
	if res.Repaired != 0 {
		t.Errorf("second tick repaired = %d, want 0", res.Repaired)
	}
}

// TestPRFinding_FingerprintStable pins the v1 fingerprint: the
// same inputs produce the same key, different inputs do not
// collide on the dimensions that matter. If this test fails
// after a deliberate algorithm change, it is this test that
// moves — and the backfill rows written under the old key are
// a migration question, not a silent one.
func TestPRFinding_FingerprintStable(t *testing.T) {
	a := PRFindingFingerprint("lens", "path.go", 7, "headline")
	b := PRFindingFingerprint("lens", "path.go", 7, "headline")
	if a != b || len(a) != 32 {
		t.Fatalf("fingerprint unstable or wrong length: %q vs %q", a, b)
	}
	cases := []struct {
		name                 string
		lens, path, headline string
		line                 int64
	}{
		{"lens", "other-lens", "path.go", "headline", 7},
		{"path", "lens", "other.go", "headline", 7},
		{"line", "lens", "path.go", "headline", 8},
		{"headline", "lens", "path.go", "other", 7},
	}
	seen := map[string]string{a: "base"}
	for _, tc := range cases {
		got := PRFindingFingerprint(tc.lens, tc.path, tc.line, tc.headline)
		if prev, ok := seen[got]; ok {
			t.Errorf("%s case collided with %s: %q", tc.name, prev, got)
		}
		seen[got] = tc.name
	}
	// A NULL path ("" after COALESCE) and line 0 fingerprint
	// distinctly from a populated one.
	if PRFindingFingerprint("lens", "", 0, "h") == PRFindingFingerprint("lens", "p", 1, "h") {
		t.Error("empty path/line collides with populated ones")
	}
}

// --- BOOP-301: line-independent finding key -----------------------------

func TestPRFindingKey_LineIndependentAndNormalized(t *testing.T) {
	snippet := "  if (x) {\n    return nil;\n  }"
	same := "if (x) {\n  return nil;\n}"       // indentation drift
	moved := "+ if (x) {\n+\treturn nil;\n+ }" // copied diff markers
	base := PRFindingKey("correctness", "src/a.ts", snippet)
	if base == "" || base[:3] != "k2:" {
		t.Fatalf("key = %q, want k2: prefix", base)
	}
	if PRFindingKey("correctness", "src/a.ts", same) != base {
		t.Error("indentation drift changed the key")
	}
	if PRFindingKey("correctness", "src/a.ts", moved) != base {
		t.Error("diff markers changed the key")
	}
	if PRFindingKey("correctness", "src/a.ts", "return err") == base {
		t.Error("different code produced the same key")
	}
	if PRFindingKey("other-lens", "src/a.ts", snippet) == base {
		t.Error("a different lens produced the same key")
	}
	if PRFindingKey("correctness", "src/b.ts", snippet) == base {
		t.Error("a different path produced the same key")
	}
	if PRFindingKey("correctness", "src/a.ts", "   \n\t") != "" {
		t.Error("an empty normalized snippet must produce no key")
	}
}

func TestUpsertPRFinding_KeyedRowSurvivesLineMove(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")
	seedPRWithRunRun2(t, s, "run-2")

	key := PRFindingKey("correctness", "src/a.ts", "return nil")
	firstFP := PRFindingFingerprint("correctness", "src/a.ts", 10, "nil return")
	if _, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: firstFP, FindingKey: key,
		Lens: "correctness", Severity: "high", Path: "src/a.ts", Line: 10,
		Headline: "nil return", Rationale: "moved", State: PRFindingOpen,
		FirstSeenRunID: "run-1", LastSeenRunID: "run-1",
	}); err != nil {
		t.Fatalf("first upsert: %v", err)
	}
	// The finding moved down the file: new line, new v1 fingerprint, same
	// line-independent key.
	secondFP := PRFindingFingerprint("correctness", "src/a.ts", 40, "nil return")
	got, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: secondFP, FindingKey: key,
		Lens: "correctness", Severity: "high", Path: "src/a.ts", Line: 40,
		Headline: "nil return", Rationale: "moved again", State: PRFindingOpen,
		FirstSeenRunID: "run-1", LastSeenRunID: "run-2",
	})
	if err != nil {
		t.Fatalf("second upsert: %v", err)
	}
	if got.Line != 40 || got.LastSeenRunID != "run-2" {
		t.Errorf("row did not take the newest anchor: %+v", got)
	}
	if got.FirstSeenRunID != "run-1" {
		t.Errorf("first_seen moved to %q, want run-1", got.FirstSeenRunID)
	}
	rows, err := s.ListPRFindings(ctx, "acme", "acme", "boop", 7, "", 200)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1 (the key must keep a moved finding on one row)", len(rows))
	}
	// Both identities address the same row.
	if _, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, firstFP); err != nil {
		t.Errorf("v1 fingerprint lookup: %v", err)
	}
	if _, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, key); err != nil {
		t.Errorf("key lookup: %v", err)
	}
}

func TestUpsertPRFinding_BackfillsKeyOnV1Conflict(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")

	fp := PRFindingFingerprint("correctness", "src/a.ts", 10, "nil return")
	if _, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fp, Lens: "correctness", Severity: "high",
		Path: "src/a.ts", Line: 10, Headline: "nil return",
		State: PRFindingOpen, FirstSeenRunID: "run-1", LastSeenRunID: "run-1",
	}); err != nil {
		t.Fatalf("legacy upsert: %v", err)
	}
	key := PRFindingKey("correctness", "src/a.ts", "return nil")
	got, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fp, FindingKey: key, Lens: "correctness", Severity: "high",
		Path: "src/a.ts", Line: 10, Headline: "nil return",
		State: PRFindingOpen, LastSeenRunID: "run-2",
	})
	if err != nil {
		t.Fatalf("backfill upsert: %v", err)
	}
	if got.FindingKey != key {
		t.Errorf("finding_key = %q, want %q (lazy backfill)", got.FindingKey, key)
	}
}

func TestSeedPRFindingsForRun_SeedsPostedRowsOnly(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")
	snippet := "const x = 1"
	path := "src/a.ts"
	line := 3
	rejectedPath := "src/b.ts"
	if _, err := s.SeedPRFindingsForRun(ctx, "run-1", []Finding{
		{ID: "f1", Lens: "correctness", Severity: "high", Path: &path, Line: &line,
			Snippet: &snippet, Headline: "atomic", Posted: true},
		{ID: "f2", Lens: "style", Severity: "info", Path: &rejectedPath,
			Headline: "rejected", Posted: false},
		{ID: "f3", Lens: "style", Severity: "info", Headline: "no path", Posted: true},
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	rows, err := s.ListOpenPRFindings(ctx, "acme", "acme", "boop", 7, 200)
	if err != nil {
		t.Fatalf("list open: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("open rows = %d, want 1 posted anchored finding", len(rows))
	}
	if rows[0].FindingKey == "" {
		t.Error("seeded row has no line-independent key")
	}
	if rows[0].FirstSeenRunID != "run-1" {
		t.Errorf("first_seen_run_id = %q, want run-1", rows[0].FirstSeenRunID)
	}
}

func TestRecordPriorFindings_TransitionMatchesFindingKey(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")
	seedPRWithRunRun2(t, s, "run-2")

	key := PRFindingKey("correctness", "src/a.ts", "return nil")
	if _, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: PRFindingFingerprint("correctness", "src/a.ts", 10, "nil return"),
		FindingKey:  key, Lens: "correctness", Severity: "high",
		Path: "src/a.ts", Line: 10, Headline: "nil return",
		State: PRFindingOpen, FirstSeenRunID: "run-1", LastSeenRunID: "run-1",
	}); err != nil {
		t.Fatalf("seed finding: %v", err)
	}
	if err := s.RecordPriorFindingsWithTransitions(ctx, "run-2",
		[]PriorFinding{{RunID: "run-2", FindingID: "prior-1", Status: PriorStatusFixed}},
		[]PriorFindingTransition{{FindingID: "prior-1", Fingerprint: key, Status: PriorStatusFixed}},
	); err != nil {
		t.Fatalf("record transition: %v", err)
	}
	got, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, key)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.State != PRFindingResolved {
		t.Errorf("state = %q, want resolved (transition keyed on finding_key)", got.State)
	}
}

func seedPRWithRunRun2(t *testing.T, s *Store, runID string) {
	t.Helper()
	now := time.Now().UTC()
	if _, err := s.UpsertRun(context.Background(), Run{
		ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "def5678", Status: StatusSucceeded,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed %s: %v", runID, err)
	}
}

// BOOP-317: the adversary pass's verdict and reason survive the
// findings round trip, so a retrospective can filter them.
func TestFindings_AdversaryFieldsRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "run-1")
	path := "src/a.ts"
	line := 10
	if err := s.ReplaceFindings(ctx, "run-1", []Finding{{
		ID: "f1", Lens: "correctness", Severity: "follow-up",
		Path: &path, Line: &line, Headline: "nil return", Rationale: "r",
		Posted: true, AdversaryVerdict: AdversaryVerdictDowngrade,
		AdversaryReason: "adversary: revised p(wrong)=0.91",
	}}); err != nil {
		t.Fatalf("replace: %v", err)
	}
	rows, err := s.ListFindings(ctx, "run-1")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].AdversaryVerdict != AdversaryVerdictDowngrade {
		t.Errorf("adversary verdict = %q, want downgrade", rows[0].AdversaryVerdict)
	}
	if rows[0].AdversaryReason == "" {
		t.Error("adversary reason was not persisted")
	}
}

func TestValidAdversaryVerdict(t *testing.T) {
	for _, ok := range []string{"", AdversaryVerdictDrop, AdversaryVerdictDowngrade} {
		if !ValidAdversaryVerdict(ok) {
			t.Errorf("ValidAdversaryVerdict(%q) = false, want true", ok)
		}
	}
	for _, bad := range []string{"dropped", "downgraded", "keep"} {
		if ValidAdversaryVerdict(bad) {
			t.Errorf("ValidAdversaryVerdict(%q) = true, want false", bad)
		}
		if got := NormalizeAdversaryVerdict(bad); got != "" {
			t.Errorf("NormalizeAdversaryVerdict(%q) = %q, want empty", bad, got)
		}
	}
}
