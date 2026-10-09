package store

// BOOP-350: the spend query, the scope-violation counter, and the notes
// persistence they read.
//
// The notes are stored rather than kept in a dedicated counter because the
// note is prose a human reads on the console; a second column would be a
// second thing to keep in step with it. The parser below is the coupling,
// and it is deliberately forgiving — an unparseable note contributes nothing
// rather than failing a metrics scrape.

import (
	"context"
	"testing"
	"time"
)

func TestBOOP350_Store_ScopeViolationNotesArePersistedAndCounted(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "tenant-1")
	seedRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	obs := []RetroObservation{
		obs("a.one", RetroSeverityHigh, RetroSubsystemKillFilter),
		obs("a.two", RetroSeverityLow, RetroSubsystemNarrate),
	}
	if err := s.WriteRetroResult(ctx, "run-1", obs, RetroCounters{
		Notes: map[string]string{"scope_violations": "3 observation(s) dropped (2 scope, 1 uncited)"},
	}); err != nil {
		t.Fatalf("WriteRetroResult: %v", err)
	}
	row, err := s.GetRetrospectiveForRun(ctx, "run-1")
	if err != nil {
		t.Fatalf("GetRetrospectiveForRun: %v", err)
	}
	if row.Notes["scope_violations"] == "" {
		t.Error("notes must be persisted: the scope alarm reads them")
	}
	from, to := time.Now().UTC().Add(-time.Hour), time.Now().UTC().Add(time.Hour)
	dropped, err := s.RetroScopeViolations(ctx, from, to)
	if err != nil {
		t.Fatalf("RetroScopeViolations: %v", err)
	}
	if dropped != 3 {
		t.Errorf("dropped = %d, want 3 (parsed from the runner's note)", dropped)
	}
	kept, err := s.RetroObservationTotal(ctx, from, to)
	if err != nil {
		t.Fatalf("RetroObservationTotal: %v", err)
	}
	if kept != 2 {
		t.Errorf("kept = %d, want 2", kept)
	}
}

// A note that does not parse must contribute nothing rather than failing the
// scrape or the tick: a scope alarm is not worth taking /metrics down for.
func TestBOOP350_Store_UnparseableNoteDoesNotBreakTheAlarm(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedConfigTenant(t, s, "tenant-1")
	seedRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := s.WriteRetroResult(ctx, "run-1", []RetroObservation{
		obs("a.one", RetroSeverityHigh, RetroSubsystemKillFilter),
	}, RetroCounters{
		Notes: map[string]string{"scope_violations": "many, honestly"},
	}); err != nil {
		t.Fatalf("WriteRetroResult: %v", err)
	}
	from, to := time.Now().UTC().Add(-time.Hour), time.Now().UTC().Add(time.Hour)
	dropped, err := s.RetroScopeViolations(ctx, from, to)
	if err != nil {
		t.Fatalf("RetroScopeViolations: %v", err)
	}
	if dropped != 0 {
		t.Errorf("an unparseable note should contribute 0, got %d", dropped)
	}
}
