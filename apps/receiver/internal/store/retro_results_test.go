package store

// BOOP-353 tests: the retrospective write path.
//
// The load-bearing property is transactional: a half-written retrospective
// that reports `succeeded` with three of its six observations is worse than
// a failed one, because the rollup would count it as complete.

import (
	"context"
	"testing"
)

func seedRetroWithRow(t *testing.T, s *Store, runID string) {
	t.Helper()
	seedConfigTenant(t, s, "tenant-1")
	seedRun(t, s, runID)
	if _, _, err := s.CreateRetrospective(context.Background(), newRetro(runID, "tenant-1")); err != nil {
		t.Fatalf("seed retro %s: %v", runID, err)
	}
}

func TestBOOP347_WriteRetroResultPersistsEverything(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroWithRow(t, s, "run-1")

	obs := []RetroObservation{
		obs("kill-filter.over-reject", RetroSeverityHigh, RetroSubsystemKillFilter),
		obs("narrate.ledger-divergence", RetroSeverityMedium, RetroSubsystemNarrate),
	}
	err := s.WriteRetroResult(ctx, "run-1", obs, RetroCounters{
		FindingsTotal: 34, TruePositives: 22, FalsePositives: 4, SeverityMismatch: 3,
		CostUSD: 0.041, InputTokens: 84210, OutputTokens: 6120,
		Model: "z-ai/glm-5.3-flash",
	})
	if err != nil {
		t.Fatalf("WriteRetroResult: %v", err)
	}
	row, err := s.GetRetrospectiveForRun(ctx, "run-1")
	if err != nil {
		t.Fatalf("GetRetrospectiveForRun: %v", err)
	}
	if row.Status != RetroStatusSucceeded {
		t.Errorf("status = %q, want succeeded", row.Status)
	}
	if row.FindingsTotal != 34 || row.TruePositives != 22 || row.ObservationsCount != 2 {
		t.Errorf("counters did not land: %+v", row)
	}
	if row.EndedAt == nil {
		t.Error("ended_at must be stamped")
	}
	got, err := s.ListObservationsForRun(ctx, "run-1")
	if err != nil {
		t.Fatalf("ListObservationsForRun: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("want 2 observations, got %d", len(got))
	}
	// And the rollup was recomputed.
	themes, _ := s.ListRetroThemes(ctx, ListRetroThemesFilter{})
	if len(themes) != 2 {
		t.Fatalf("want 2 themes after the write, got %d", len(themes))
	}
}

// Re-analysis replaces rather than duplicating. A retried POST must land
// cleanly rather than turning into a 409.
func TestBOOP347_SecondPostReplacesNotDuplicates(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroWithRow(t, s, "run-1")

	first := []RetroObservation{
		obs("a.one", RetroSeverityHigh, RetroSubsystemKillFilter),
		obs("a.two", RetroSeverityLow, RetroSubsystemNarrate),
	}
	if err := s.WriteRetroResult(ctx, "run-1", first, RetroCounters{}); err != nil {
		t.Fatalf("first write: %v", err)
	}
	second := []RetroObservation{obs("b.only", RetroSeverityMedium, RetroSubsystemValidate)}
	if err := s.WriteRetroResult(ctx, "run-1", second, RetroCounters{FindingsTotal: 9}); err != nil {
		t.Fatalf("second write: %v", err)
	}
	got, _ := s.ListObservationsForRun(ctx, "run-1")
	if len(got) != 1 || got[0].Signature != "b.only" {
		t.Fatalf("want exactly the second set, got %+v", signaturesOf(got))
	}
	row, _ := s.GetRetrospectiveForRun(ctx, "run-1")
	if row.ObservationsCount != 1 {
		t.Errorf("observations_count = %d, want 1", row.ObservationsCount)
	}
	// The replaced signature must leave the rollup too.
	themes, _ := s.ListRetroThemes(ctx, ListRetroThemesFilter{})
	for _, th := range themes {
		if th.Signature == "a.one" {
			t.Error("a replaced observation is still counted in the rollup")
		}
	}
}

func TestBOOP347_UnknownRunReturnsErrUnknownRun(t *testing.T) {
	s := newTestStore(t)
	err := s.WriteRetroResult(context.Background(), "never-created", nil, RetroCounters{})
	if err == nil {
		t.Fatal("expected an error")
	}
	if !isErr(err, ErrUnknownRun) {
		t.Errorf("want ErrUnknownRun (so the handler answers 202), got %v", err)
	}
}

// The run exists but nothing sampled it: a retry would never succeed,
// because no row will appear on its own.
func TestBOOP347_RunWithoutRetrospectiveIsDistinct(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "tenant-1")
	seedRun(t, s, "run-unsampled")
	err := s.WriteRetroResult(ctx, "run-unsampled", nil, RetroCounters{})
	if err == nil {
		t.Fatal("expected an error")
	}
	// GetRetrospectiveForRun reports ErrUnknownRun because no retro row
	// exists — the handler maps that to 404 here, not 202, because a
	// sampler that never ran will not produce a row later.
	if !isErr(err, ErrUnknownRun) {
		t.Errorf("want ErrUnknownRun, got %v", err)
	}
}

func TestBOOP347_SkippedRetrospectiveRejectsAResult(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroWithRow(t, s, "run-1")
	if _, err := s.UpdateRetrospectiveStatus(ctx, "retro-run-1", RetroStatusSkipped, "no signal"); err != nil {
		t.Fatalf("mark skipped: %v", err)
	}
	err := s.WriteRetroResult(ctx, "run-1", []RetroObservation{
		obs("a.one", RetroSeverityHigh, RetroSubsystemKillFilter),
	}, RetroCounters{})
	if err == nil {
		t.Fatal("a skipped retrospective must not accept a result")
	}
	if !isErr(err, ErrUnknownRetrospective) {
		t.Errorf("want ErrUnknownRetrospective, got %v", err)
	}
}

// A bad observation must roll the WHOLE transaction back. A row left at
// `succeeded` with a partial observation set is the failure this guards.
func TestBOOP347_InvalidObservationRollsBackTheWholeWrite(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroWithRow(t, s, "run-1")

	err := s.WriteRetroResult(ctx, "run-1", []RetroObservation{
		obs("good.one", RetroSeverityHigh, RetroSubsystemKillFilter),
		{Subsystem: "not_a_subsystem", Signature: "bad", Severity: RetroSeverityHigh,
			Claim: "c", SuggestedChange: "s", Evidence: []string{"x"}},
	}, RetroCounters{FindingsTotal: 5})
	if err == nil {
		t.Fatal("expected an error for an unknown subsystem")
	}
	// The row must NOT be left at succeeded.
	row, err := s.GetRetrospectiveForRun(ctx, "run-1")
	if err != nil {
		t.Fatalf("GetRetrospectiveForRun: %v", err)
	}
	if row.Status == RetroStatusSucceeded {
		t.Error("a rolled-back write left the row at succeeded")
	}
	got, _ := s.ListObservationsForRun(ctx, "run-1")
	if len(got) != 0 {
		t.Errorf("a rolled-back write left %d observations behind", len(got))
	}
}

func TestBOOP347_InvalidSeverityRollsBack(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroWithRow(t, s, "run-1")
	err := s.WriteRetroResult(ctx, "run-1", []RetroObservation{
		{Subsystem: RetroSubsystemKillFilter, Signature: "bad", Severity: "critical",
			Claim: "c", SuggestedChange: "s", Evidence: []string{"x"}},
	}, RetroCounters{})
	if err == nil {
		t.Fatal("expected an error for an unknown severity")
	}
	row, _ := s.GetRetrospectiveForRun(ctx, "run-1")
	if row.Status == RetroStatusSucceeded {
		t.Error("a rolled-back write left the row at succeeded")
	}
}

func TestBOOP347_EvidenceNilBecomesEmptyArray(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroWithRow(t, s, "run-1")
	if err := s.WriteRetroResult(ctx, "run-1", []RetroObservation{{
		Subsystem:       RetroSubsystemKillFilter,
		Signature:       "a.one",
		Severity:        RetroSeverityHigh,
		Claim:           "c",
		SuggestedChange: "s",
	}}, RetroCounters{}); err != nil {
		t.Fatalf("WriteRetroResult with nil evidence: %v", err)
	}
	got, _ := s.ListObservationsForRun(ctx, "run-1")
	if len(got) != 1 {
		t.Fatalf("want 1 observation, got %d", len(got))
	}
	if got[0].Evidence == nil {
		t.Error("evidence should be an empty array, not nil")
	}
}

// A zero-observation analysis is a legitimate outcome (every pass failed to
// parse); it must succeed and record zero.
func TestBOOP347_ZeroObservationsIsALegitimateSuccess(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroWithRow(t, s, "run-1")
	if err := s.WriteRetroResult(ctx, "run-1", nil, RetroCounters{FindingsTotal: 12}); err != nil {
		t.Fatalf("WriteRetroResult with no observations: %v", err)
	}
	row, _ := s.GetRetrospectiveForRun(ctx, "run-1")
	if row.Status != RetroStatusSucceeded {
		t.Errorf("status = %q, want succeeded", row.Status)
	}
	if row.ObservationsCount != 0 {
		t.Errorf("observations_count = %d, want 0", row.ObservationsCount)
	}
	if row.FindingsTotal != 12 {
		t.Errorf("findings_total = %d, want 12 — the counter still records what it saw", row.FindingsTotal)
	}
}

func isErr(err, target error) bool {
	for err != nil {
		if err == target {
			return true
		}
		u, ok := err.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}
