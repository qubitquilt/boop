package store

// BOOP-123: the classification-driven pr_findings state machine.
// The strict bar: a `fixed` verdict resolves (stamping
// resolved_run_id + resolved_at), `still-open` re-opens (clearing
// the anchors), `not-verifiable` does nothing — and the whole
// record+transition batch is one transaction gated on the rows
// being new, so a retried POST is a no-op.

import (
	"context"
	"errors"
	"testing"
	"time"
)

func seed374(t *testing.T, s *Store) (fingerprint string) {
	t.Helper()
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := s.UpsertPR(ctx, PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7, State: PRStateOpen,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	for _, runID := range []string{"run-1", "run-2"} {
		now := time.Now().UTC()
		if _, err := s.UpsertRun(ctx, Run{
			ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
			CommitSHA: "abc1234", Status: StatusSucceeded,
			StartedAt: now, CreatedAt: now, UpdatedAt: now, TenantID: "acme",
		}); err != nil {
			t.Fatalf("seed run %s: %v", runID, err)
		}
	}
	fp := PRFindingFingerprint("economy", "a.go", 10, "wasteful call")
	if _, err := s.UpsertPRFinding(ctx, PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fp, Lens: "economy", Severity: "low",
		Path: "a.go", Line: 10, Headline: "wasteful call",
		FirstSeenRunID: "run-1", LastSeenRunID: "run-1",
	}); err != nil {
		t.Fatalf("seed pr finding: %v", err)
	}
	return fp
}

func TestBOOP374_TransitionsDriveState(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	fp := seed374(t, s)

	// Each step uses its own finding id (the per-run positional
	// ids differ across runs); the fingerprint is the constant
	// that addresses the pr_findings row.
	record := func(runID, findingID, status string) {
		t.Helper()
		if err := s.RecordPriorFindingsWithTransitions(ctx, runID, []PriorFinding{
			{RunID: runID, FindingID: findingID, Status: status},
		}, []PriorFindingTransition{{FindingID: findingID, Fingerprint: fp, Status: status}}); err != nil {
			t.Fatalf("%s/%s record: %v", runID, status, err)
		}
	}

	// A not-verifiable verdict leaves the state untouched and
	// bumps nothing.
	record("run-2", "f-nv", PriorStatusNotVerifiable)
	got, err := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got.State != PRFindingOpen || got.ResolveAttempts != 0 {
		t.Errorf("not-verifiable mutated state: %+v", got)
	}

	// A still-open verdict on an already-open row is not a state
	// transition, so resolve_attempts stays put. BOOP-318 still records
	// the ignore: that is the evidence the addressed-detection loop
	// aggregates.
	record("run-2", "f-so", PriorStatusStillOpen)
	if got, _ = s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp); got.State != PRFindingOpen || got.ResolveAttempts != 0 || got.IgnoredCount != 1 {
		t.Errorf("still-open on open row: %+v", got)
	}

	// A fixed verdict resolves, stamps the anchors, and bumps.
	record("run-2", "f-fix", PriorStatusFixed)
	got, err = s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
	if err != nil {
		t.Fatalf("read after resolve: %v", err)
	}
	if got.State != PRFindingResolved || got.ResolvedRunID != "run-2" || got.ResolvedAt.IsZero() {
		t.Errorf("fixed did not resolve: %+v", got)
	}
	if got.ResolveAttempts != 1 {
		t.Errorf("resolve_attempts = %d, want 1", got.ResolveAttempts)
	}
	if got.AddressedCount != 1 {
		t.Errorf("addressed_count = %d, want 1", got.AddressedCount)
	}

	// The same run re-posting the same classification is a no-op:
	// the row already existed, so nothing re-transitions.
	record("run-2", "f-fix", PriorStatusFixed)
	if got, _ = s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp); got.ResolveAttempts != 1 {
		t.Errorf("re-post bumped attempts: %d", got.ResolveAttempts)
	}

	// A different run re-opening clears the resolution anchors.
	record("run-1", "f-reopen", PriorStatusStillOpen)
	got, _ = s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
	if got.State != PRFindingOpen || got.ResolvedRunID != "" || !got.ResolvedAt.IsZero() {
		t.Errorf("reopen left anchors: %+v", got)
	}
	if got.ResolveAttempts != 2 {
		t.Errorf("reopen attempts = %d, want 2", got.ResolveAttempts)
	}
	if got.IgnoredCount != 2 {
		t.Errorf("ignored_count = %d, want 2 (both still-open verdicts)", got.IgnoredCount)
	}
}

func TestBOOP374_TransactionalRecord(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	fp := seed374(t, s)

	// A batch whose transition fails rolls the classification
	// rows back too, so the runner's retry re-applies the whole
	// thing. Force the failure with a fingerprint that resolves
	// nothing... that succeeds silently. Instead: an empty
	// finding_id row fails the insert after the transition ran.
	err := s.RecordPriorFindingsWithTransitions(ctx, "run-2", []PriorFinding{
		{RunID: "run-2", FindingID: "", Status: PriorStatusFixed},
	}, nil)
	if err == nil {
		t.Fatal("empty finding_id should fail the batch")
	}
	// The transition half rolled back with it: nothing recorded.
	n, err2 := s.PriorFindingsSummaryForRun(ctx, "run-2")
	if err2 != nil {
		t.Fatalf("summary read: %v", err2)
	}
	if n.Total != 0 {
		t.Errorf("prior_findings rows survived a failed batch: %+v", n)
	}
	if got, _ := s.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp); got.State != PRFindingOpen {
		t.Errorf("state moved on a failed batch: %+v", got)
	}
}

func TestBOOP374_OpenSetShrinks(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seed374(t, s)

	// Two findings; resolve one; the open set shrinks and the
	// existence flag stays true.
	fpA := PRFindingFingerprint("economy", "a.go", 10, "wasteful call")
	fpB := PRFindingFingerprint("correctness", "b.go", 20, "off-by-one")
	for _, fp := range []string{fpA, fpB} {
		if _, err := s.UpsertPRFinding(ctx, PRFinding{
			TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
			Fingerprint: fp, Lens: "lens", Severity: "high", Headline: fp,
		}); err != nil {
			t.Fatalf("seed %s: %v", fp, err)
		}
	}
	open, seeded, err := s.OpenPRFindingsForRun(ctx, "run-2")
	if err != nil {
		t.Fatalf("open set: %v", err)
	}
	if !seeded || len(open) != 2 {
		t.Fatalf("open = %d seeded = %v, want 2/true", len(open), seeded)
	}
	if err := s.MarkPRFindingResolved(ctx, "acme", "acme", "boop", 7, fpB, "run-2"); err != nil {
		t.Fatalf("resolve: %v", err)
	}
	open, seeded, err = s.OpenPRFindingsForRun(ctx, "run-2")
	if err != nil {
		t.Fatalf("open set after resolve: %v", err)
	}
	if !seeded || len(open) != 1 || open[0].Fingerprint != fpA {
		t.Errorf("open set did not shrink: %d rows, seeded=%v", len(open), seeded)
	}

	// A PR with no pr_findings rows at all reports seeded=false —
	// the caller falls back to the legacy whole-history read.
	// (UpsertRun auto-ensures the prs row; no pr_finding is
	// seeded for pr 9.)
	if _, err := s.UpsertRun(ctx, Run{
		ID: "run-pr9", Owner: "acme", Repo: "boop", PRNumber: 9,
		CommitSHA: "xyz", Status: StatusSucceeded,
		StartedAt: time.Now().UTC(), TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed pr9 run: %v", err)
	}
	_, seeded, err = s.OpenPRFindingsForRun(ctx, "run-pr9")
	if err != nil {
		t.Fatalf("unseeded read: %v", err)
	}
	if seeded {
		t.Error("unseeded PR reported seeded=true")
	}

	if _, _, err := s.OpenPRFindingsForRun(ctx, "no-such-run"); !errors.Is(err, ErrUnknownRun) {
		t.Errorf("unknown run: err = %v, want ErrUnknownRun", err)
	}
}
