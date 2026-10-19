package store

// BOOP-96 tests: the prior_findings table and the reject_stage derivation.
//
// These run against a per-test Postgres schema (storetest.Open). The point
// of most of them is the idempotency and the cascade, which are the two
// properties the runner's at-least-once delivery and the retention sweep
// both depend on.

import (
	"context"
	"testing"
	"time"
)

func seedRun(t *testing.T, s *Store, id string) {
	t.Helper()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := s.DB().ExecContext(context.Background(), `
		INSERT INTO runs (id, owner, repo, pr_number, commit_sha, status, started_at, ended_at, created_at, updated_at)
		VALUES ($1, 'acme', 'widgets', 42, 'abc1234', 'succeeded', $2, $2, $2, $2)
	`, id, now); err != nil {
		t.Fatalf("seed run %s: %v", id, err)
	}
}

func TestBOOP341_PriorFindingsRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")

	rationale := "file removed at HEAD"
	rows := []PriorFinding{
		{RunID: "run-1", FindingID: "OLD-1", Status: PriorStatusFixed, Rationale: &rationale},
		{RunID: "run-1", FindingID: "OLD-2", Status: PriorStatusStillOpen, Rationale: strPtr("anchor window unchanged")},
		{RunID: "run-1", FindingID: "OLD-3", Status: PriorStatusNotVerifiable, Rationale: strPtr("diff touched ±5 near anchor")},
	}
	if err := s.ReplacePriorFindings(ctx, "run-1", rows); err != nil {
		t.Fatalf("ReplacePriorFindings: %v", err)
	}
	got, err := s.PriorFindingsForRun(ctx, "run-1")
	if err != nil {
		t.Fatalf("PriorFindingsForRun: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("want 3 rows, got %d", len(got))
	}
	// Ordered by finding_id, so two fetches diff cleanly.
	if got[0].FindingID != "OLD-1" || got[2].FindingID != "OLD-3" {
		t.Errorf("unexpected order: %v", []string{got[0].FindingID, got[1].FindingID, got[2].FindingID})
	}
	if got[0].Rationale == nil || *got[0].Rationale != "file removed at HEAD" {
		t.Errorf("rationale did not round-trip: %v", got[0].Rationale)
	}
	summary, err := s.PriorFindingsSummaryForRun(ctx, "run-1")
	if err != nil {
		t.Fatalf("PriorFindingsSummaryForRun: %v", err)
	}
	if summary.Total != 3 || summary.Fixed != 1 || summary.StillOpen != 1 || summary.NotVerifiable != 1 {
		t.Errorf("unexpected summary: %+v", summary)
	}
}

// The runner may retry the POST (202 on a not-yet-visible run). A retry must
// not duplicate rows, and must not overwrite an already-landed status with a
// different one.
func TestBOOP341_PriorFindingsIdempotentOnRePost(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")
	if err := s.ReplacePriorFindings(ctx, "run-1", []PriorFinding{
		{RunID: "run-1", FindingID: "OLD-1", Status: PriorStatusFixed},
	}); err != nil {
		t.Fatalf("first write: %v", err)
	}
	// Same finding, different status: the second POST must not win, or a
	// late retry would silently flip a recorded classification.
	if err := s.ReplacePriorFindings(ctx, "run-1", []PriorFinding{
		{RunID: "run-1", FindingID: "OLD-1", Status: PriorStatusStillOpen},
		{RunID: "run-1", FindingID: "OLD-2", Status: PriorStatusFixed},
	}); err != nil {
		t.Fatalf("second write: %v", err)
	}
	got, err := s.PriorFindingsForRun(ctx, "run-1")
	if err != nil {
		t.Fatalf("PriorFindingsForRun: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("want 2 rows after re-post, got %d", len(got))
	}
	for _, p := range got {
		if p.FindingID == "OLD-1" && p.Status != PriorStatusFixed {
			t.Errorf("re-post overwrote a landed status: %+v", p)
		}
	}
}

func TestBOOP341_PriorFindingsUnknownStatusDropped(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")
	if err := s.ReplacePriorFindings(ctx, "run-1", []PriorFinding{
		{RunID: "run-1", FindingID: "OLD-1", Status: "definitely-fixed"},
		{RunID: "run-1", FindingID: "OLD-2", Status: PriorStatusFixed},
	}); err != nil {
		t.Fatalf("ReplacePriorFindings: %v", err)
	}
	got, _ := s.PriorFindingsForRun(ctx, "run-1")
	if len(got) != 1 || got[0].FindingID != "OLD-2" {
		t.Fatalf("unknown status should be dropped, got %+v", got)
	}
}

// Retention sweeps runs at 365d; prior_findings must follow for free.
func TestBOOP341_PriorFindingsCascadeOnRunDelete(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")
	if err := s.ReplacePriorFindings(ctx, "run-1", []PriorFinding{
		{RunID: "run-1", FindingID: "OLD-1", Status: PriorStatusFixed},
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := s.DB().ExecContext(ctx, `DELETE FROM runs WHERE id = 'run-1'`); err != nil {
		t.Fatalf("delete run: %v", err)
	}
	got, err := s.PriorFindingsForRun(ctx, "run-1")
	if err != nil {
		t.Fatalf("PriorFindingsForRun: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("prior_findings should cascade with runs, got %d rows", len(got))
	}
}

// The CHECK is the schema's defense against a bad bucket; assert the DB
// enforces it, not just Go.
func TestBOOP341_PriorFindingsStatusCheckIsAtTheDB(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")
	_, err := s.DB().ExecContext(ctx, `
		INSERT INTO prior_findings (run_id, finding_id, status) VALUES ('run-1', 'X', 'bogus')
	`)
	if err == nil {
		t.Fatal("expected the CHECK constraint to reject 'bogus'")
	}
}

func TestBOOP341_HasPriorStillOpen(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-a")
	seedRun(t, s, "run-b")
	seedRun(t, s, "run-c")

	// run-a: one still-open, none fixed → eligible.
	if err := s.ReplacePriorFindings(ctx, "run-a", []PriorFinding{
		{RunID: "run-a", FindingID: "P-1", Status: PriorStatusStillOpen},
	}); err != nil {
		t.Fatalf("seed run-a: %v", err)
	}
	// run-b: still-open AND fixed → not eligible (the author acted on some).
	if err := s.ReplacePriorFindings(ctx, "run-b", []PriorFinding{
		{RunID: "run-b", FindingID: "P-1", Status: PriorStatusStillOpen},
		{RunID: "run-b", FindingID: "P-2", Status: PriorStatusFixed},
	}); err != nil {
		t.Fatalf("seed run-b: %v", err)
	}
	// run-c: only fixed → not eligible.
	if err := s.ReplacePriorFindings(ctx, "run-c", []PriorFinding{
		{RunID: "run-c", FindingID: "P-1", Status: PriorStatusFixed},
	}); err != nil {
		t.Fatalf("seed run-c: %v", err)
	}

	for _, tc := range []struct {
		run  string
		want bool
	}{{"run-a", true}, {"run-b", false}, {"run-c", false}, {"run-missing", false}} {
		got, err := s.HasPriorStillOpen(ctx, tc.run)
		if err != nil {
			t.Fatalf("HasPriorStillOpen(%s): %v", tc.run, err)
		}
		if got != tc.want {
			t.Errorf("HasPriorStillOpen(%s) = %v, want %v", tc.run, got, tc.want)
		}
	}
}

func TestBOOP341_RejectStageFromReason(t *testing.T) {
	cases := []struct {
		reason string
		want   string
	}{
		{"", ""},
		{"no path:line", RejectStageNoAnchor},
		{"body under 5 words", RejectStageTooShort},
		{"body under 12 words", RejectStageTooShort},
		{"validator: the guard is two frames up", RejectStageValidatorRejected},
		{"path not in diff", RejectStageNotInDiff},
		{"meta-review re-gate: no path:line", RejectStageReGate},
		{"re-gate: body under 5 words", RejectStageReGate},
		{"adversary: drop p(wrong)=0.91", RejectStageAdversary},
		// Unrecognised: empty, never guessed.
		{"some new reason nobody has seen", ""},
		{"body under many words", ""},
		{"no path line", ""},
	}
	for _, tc := range cases {
		if got := RejectStageFromReason(tc.reason); got != tc.want {
			t.Errorf("RejectStageFromReason(%q) = %q, want %q", tc.reason, got, tc.want)
		}
	}
}

// A runner predating BOOP-96 sends only rejected_reason. The store derives
// the stage so the column is populated anyway.
func TestBOOP341_RejectStageDerivedFromReasonPrefix(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")

	reason := "no path:line"
	if err := s.ReplaceFindings(ctx, "run-1", []Finding{
		{ID: "B-1", Lens: "testing", Severity: "follow-up", Headline: "t", Rationale: "r", RejectedReason: &reason},
		{ID: "B-2", Lens: "testing", Severity: "follow-up", Headline: "t", Rationale: "r", RejectedReason: strPtr("validator: weak")},
		{ID: "B-3", Lens: "correctness", Severity: "blocking", Headline: "t", Rationale: "r", Posted: true},
	}); err != nil {
		t.Fatalf("ReplaceFindings: %v", err)
	}
	got, err := s.ListFindings(ctx, "run-1")
	if err != nil {
		t.Fatalf("ListFindings: %v", err)
	}
	byID := map[string]Finding{}
	for _, f := range got {
		byID[f.ID] = f
	}
	if s := byID["B-1"].RejectStage; s == nil || *s != RejectStageNoAnchor {
		t.Errorf("B-1 reject_stage = %v, want %q", s, RejectStageNoAnchor)
	}
	if s := byID["B-2"].RejectStage; s == nil || *s != RejectStageValidatorRejected {
		t.Errorf("B-2 reject_stage = %v, want %q", s, RejectStageValidatorRejected)
	}
	if s := byID["B-3"].RejectStage; s != nil {
		t.Errorf("a posted finding should have no reject_stage, got %q", *s)
	}
}

// The runner's explicit value wins over derivation.
func TestBOOP341_ExplicitRejectStageWinsOverDerivation(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")

	reason := "no path:line"
	explicit := RejectStageReGate
	if err := s.ReplaceFindings(ctx, "run-1", []Finding{
		{ID: "B-1", Lens: "testing", Severity: "follow-up", Headline: "t", Rationale: "r",
			RejectedReason: &reason, RejectStage: &explicit},
	}); err != nil {
		t.Fatalf("ReplaceFindings: %v", err)
	}
	got, _ := s.ListFindings(ctx, "run-1")
	if len(got) != 1 || got[0].RejectStage == nil || *got[0].RejectStage != RejectStageReGate {
		t.Fatalf("explicit stage did not win: %+v", got)
	}
}

// An unrecognised reason leaves the column NULL rather than guessing, so the
// rollup can tell "we don't know" from "we know it's X".
func TestBOOP341_UnrecognisedReasonLeavesRejectStageNull(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")
	reason := "a brand new rejection reason"
	if err := s.ReplaceFindings(ctx, "run-1", []Finding{
		{ID: "B-1", Lens: "testing", Severity: "follow-up", Headline: "t", Rationale: "r", RejectedReason: &reason},
	}); err != nil {
		t.Fatalf("ReplaceFindings: %v", err)
	}
	got, _ := s.ListFindings(ctx, "run-1")
	if len(got) != 1 {
		t.Fatalf("want 1 row, got %d", len(got))
	}
	if got[0].RejectStage != nil {
		t.Errorf("expected NULL, got %q", *got[0].RejectStage)
	}
}

func TestBOOP341_ValidPriorStatus(t *testing.T) {
	for _, ok := range []string{PriorStatusFixed, PriorStatusStillOpen, PriorStatusNotVerifiable} {
		if !ValidPriorStatus(ok) {
			t.Errorf("ValidPriorStatus(%q) = false", ok)
		}
	}
	for _, bad := range []string{"", "FIXED", "still_open", "not-verified", "fixed "} {
		if ValidPriorStatus(bad) {
			t.Errorf("ValidPriorStatus(%q) = true", bad)
		}
	}
}

func strPtr(s string) *string { return &s }
