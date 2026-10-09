package store

// BOOP-343 tests: the retrospective tables.
//
// The properties that matter are the ones the rest of the wave depends on:
// UNIQUE (run_id) as the concurrent-sampler arbiter, replace-not-append on
// re-analysis, and a theme recompute that EXCLUDES failed retrospectives
// (otherwise a crashed analysis silently inflates the rollup).

import (
	"context"
	"testing"
	"time"
)

// retrospectives carries a FK to tenants, so every fixture seeds one first.
// The run itself is seeded by BOOP-341's helper.
func seedRetroRun(t *testing.T, s *Store, runID string) {
	t.Helper()
	seedConfigTenant(t, s, "tenant-1")
	seedRun(t, s, runID)
}

func newRetro(runID, tenantID string) Retrospective {
	return Retrospective{
		ID:            "retro-" + runID,
		RunID:         runID,
		TenantID:      tenantID,
		Stratum:       RetroStratumBaseline,
		WindowSeed:    "2026-10-09T00:00Z",
		Status:        RetroStatusPending,
		ReviewedOwner: "acme",
		ReviewedRepo:  "widgets",
		ReviewedPR:    42,
		ReviewedSHA:   "abc1234",
	}
}

func obs(signature string, severity RetroSeverity, subsystem RetroSubsystem) RetroObservation {
	return RetroObservation{
		Subsystem:       subsystem,
		Signature:       signature,
		Severity:        severity,
		Claim:           "claim for " + signature,
		Evidence:        []string{"findings:rejected_reason=no path:line"},
		SuggestedChange: "change for " + signature,
	}
}

// UNIQUE (run_id) is the arbiter when two samplers pick the same run. The
// loser must learn it lost from this call, not from a second query.
func TestBOOP343_CreateRetrospectiveConflictReportsTheLoser(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")

	first := newRetro("run-1", "tenant-1")
	got, created, err := s.CreateRetrospective(ctx, first)
	if err != nil {
		t.Fatalf("CreateRetrospective: %v", err)
	}
	if !created {
		t.Fatalf("first create should report created=true, got %+v", got)
	}

	// A second sampler, different id, same run.
	second := newRetro("run-1", "tenant-1")
	second.ID = "retro-other-id"
	existing, created2, err := s.CreateRetrospective(ctx, second)
	if err != nil {
		t.Fatalf("second CreateRetrospective: %v", err)
	}
	if created2 {
		t.Error("second create should report created=false")
	}
	if existing.ID != first.ID {
		t.Errorf("expected the existing row back, got id=%q want %q", existing.ID, first.ID)
	}
}

func TestBOOP343_CreateRetrospectiveRejectsBadVocabularyInGo(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")

	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("baseline stratum must be accepted: %v", err)
	}
	bad := newRetro("run-2", "tenant-1")
	bad.Stratum = "not_a_stratum"
	if _, _, err := s.CreateRetrospective(ctx, bad); err == nil {
		t.Error("expected Go to reject an unknown stratum")
	}
}

// The CHECK constraints are the schema's only defence against a bad stratum
// poisoning the rollup, so assert the DB rejects rather than trusting Go.
func TestBOOP343_StratumCheckIsAtTheDB(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	_, err := s.DB().ExecContext(ctx, `
		UPDATE retrospectives SET stratum = 'made_up' WHERE run_id = 'run-1'
	`)
	if err == nil {
		t.Fatal("expected the CHECK to reject an unknown stratum")
	}
}

func TestBOOP343_ObservationChecksAreAtTheDB(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	for _, stmt := range []string{
		`INSERT INTO retrospective_observations
		 (retrospective_id, run_id, subsystem, signature, severity, claim, evidence, suggested_change)
		 VALUES ('retro-run-1','run-1','not_a_subsystem','sig','high','c','[]','s')`,
		`INSERT INTO retrospective_observations
		 (retrospective_id, run_id, subsystem, signature, severity, claim, evidence, suggested_change)
		 VALUES ('retro-run-1','run-1','kill_filter','sig','critical','c','[]','s')`,
	} {
		if _, err := s.DB().ExecContext(ctx, stmt); err == nil {
			t.Errorf("expected the DB to reject: %s", stmt[:60])
		}
	}
}

// Re-analysis replaces. A corrected run must not leave two contradictory
// observation sets behind.
func TestBOOP343_ReplaceObservationsIsReplaceNotAppend(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	first := []RetroObservation{
		obs("a.one", RetroSeverityHigh, RetroSubsystemKillFilter),
		obs("a.two", RetroSeverityLow, RetroSubsystemNarrate),
	}
	if err := s.ReplaceObservations(ctx, "retro-run-1", "run-1", first); err != nil {
		t.Fatalf("first ReplaceObservations: %v", err)
	}
	second := []RetroObservation{obs("b.only", RetroSeverityMedium, RetroSubsystemValidate)}
	if err := s.ReplaceObservations(ctx, "retro-run-1", "run-1", second); err != nil {
		t.Fatalf("second ReplaceObservations: %v", err)
	}
	got, err := s.ListObservationsForRun(ctx, "run-1")
	if err != nil {
		t.Fatalf("ListObservationsForRun: %v", err)
	}
	if len(got) != 1 || got[0].Signature != "b.only" {
		t.Fatalf("want exactly the second set, got %+v", signaturesOf(got))
	}
}

// The load-bearing rollup property: occurrences counts observations,
// distinct_runs counts runs. They differ when one run flags the same
// signature more than once, and both are worth keeping.
func TestBOOP343_RecomputeThemesCountsOccurrencesAndRunsSeparately(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed run-1: %v", err)
	}
	// Three observations, all one signature, all one run.
	if err := s.ReplaceObservations(ctx, "retro-run-1", "run-1", []RetroObservation{
		obs("kill-filter.over-reject.no-anchor", RetroSeverityHigh, RetroSubsystemKillFilter),
		obs("kill-filter.over-reject.no-anchor", RetroSeverityMedium, RetroSubsystemKillFilter),
		obs("kill-filter.over-reject.no-anchor", RetroSeverityLow, RetroSubsystemKillFilter),
	}); err != nil {
		t.Fatalf("ReplaceObservations: %v", err)
	}
	if _, err := s.FinishRetrospective(ctx, "retro-run-1", RetroStatusSucceeded, RetroCounters{}); err != nil {
		t.Fatalf("FinishRetrospective: %v", err)
	}
	if err := s.RecomputeRetroThemes(ctx, nil); err != nil {
		t.Fatalf("RecomputeRetroThemes: %v", err)
	}
	themes, err := s.ListRetroThemes(ctx, ListRetroThemesFilter{})
	if err != nil {
		t.Fatalf("ListRetroThemes: %v", err)
	}
	if len(themes) != 1 {
		t.Fatalf("want 1 theme, got %d", len(themes))
	}
	th := themes[0]
	if th.Occurrences != 3 {
		t.Errorf("occurrences = %d, want 3", th.Occurrences)
	}
	if th.DistinctRuns != 1 {
		t.Errorf("distinct_runs = %d, want 1", th.DistinctRuns)
	}
	// A run that emitted the same signature at two severities contributes to
	// both buckets — a fact about that run, not something to average away.
	if th.RunsHigh != 1 || th.RunsMedium != 1 || th.RunsLow != 1 {
		t.Errorf("severity spread = high:%d medium:%d low:%d, want 1/1/1",
			th.RunsHigh, th.RunsMedium, th.RunsLow)
	}
}

func TestBOOP343_RecomputeThemesSpansRetrospectives(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	seedRetroRun(t, s, "run-2")
	for _, id := range []string{"run-1", "run-2"} {
		if _, _, err := s.CreateRetrospective(ctx, newRetro(id, "tenant-1")); err != nil {
			t.Fatalf("seed %s: %v", id, err)
		}
		if err := s.ReplaceObservations(ctx, "retro-"+id, id, []RetroObservation{
			obs("shared.signature", RetroSeverityHigh, RetroSubsystemKillFilter),
		}); err != nil {
			t.Fatalf("ReplaceObservations %s: %v", id, err)
		}
		if _, err := s.FinishRetrospective(ctx, "retro-"+id, RetroStatusSucceeded, RetroCounters{}); err != nil {
			t.Fatalf("FinishRetrospective %s: %v", id, err)
		}
	}
	if err := s.RecomputeRetroThemes(ctx, nil); err != nil {
		t.Fatalf("RecomputeRetroThemes: %v", err)
	}
	themes, _ := s.ListRetroThemes(ctx, ListRetroThemesFilter{})
	if len(themes) != 1 {
		t.Fatalf("want 1 merged theme, got %d", len(themes))
	}
	if themes[0].Occurrences != 2 || themes[0].DistinctRuns != 2 {
		t.Errorf("occurrences=%d distinct_runs=%d, want 2/2",
			themes[0].Occurrences, themes[0].DistinctRuns)
	}
}

// A crashed analysis must not inflate the rollup. This is the reason the
// recompute is a recompute rather than a counter bump.
func TestBOOP343_RecomputeThemesExcludesNonSucceeded(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	seedRetroRun(t, s, "run-2")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed run-1: %v", err)
	}
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-2", "tenant-1")); err != nil {
		t.Fatalf("seed run-2: %v", err)
	}
	for _, id := range []string{"run-1", "run-2"} {
		if err := s.ReplaceObservations(ctx, "retro-"+id, id, []RetroObservation{
			obs("shared.signature", RetroSeverityHigh, RetroSubsystemKillFilter),
		}); err != nil {
			t.Fatalf("ReplaceObservations %s: %v", id, err)
		}
	}
	if _, err := s.FinishRetrospective(ctx, "retro-run-1", RetroStatusSucceeded, RetroCounters{}); err != nil {
		t.Fatalf("finish run-1: %v", err)
	}
	if _, err := s.FinishRetrospective(ctx, "retro-run-2", RetroStatusFailed, RetroCounters{}); err != nil {
		t.Fatalf("finish run-2: %v", err)
	}
	if err := s.RecomputeRetroThemes(ctx, nil); err != nil {
		t.Fatalf("RecomputeRetroThemes: %v", err)
	}
	themes, _ := s.ListRetroThemes(ctx, ListRetroThemesFilter{})
	if len(themes) != 1 {
		t.Fatalf("want 1 theme, got %d", len(themes))
	}
	if themes[0].Occurrences != 1 || themes[0].DistinctRuns != 1 {
		t.Errorf("a failed retrospective was counted: occurrences=%d distinct_runs=%d, want 1/1",
			themes[0].Occurrences, themes[0].DistinctRuns)
	}
}

// A scoped recompute rebuilds only the named signatures. run-2's theme is
// out of scope and must be left exactly as it was.
func TestBOOP343_RecomputeThemesScopedLeavesOthersAlone(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	seedRetroRun(t, s, "run-2")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed run-1: %v", err)
	}
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-2", "tenant-1")); err != nil {
		t.Fatalf("seed run-2: %v", err)
	}
	if err := s.ReplaceObservations(ctx, "retro-run-1", "run-1", []RetroObservation{
		obs("in.scope", RetroSeverityHigh, RetroSubsystemKillFilter),
	}); err != nil {
		t.Fatalf("obs run-1: %v", err)
	}
	if err := s.ReplaceObservations(ctx, "retro-run-2", "run-2", []RetroObservation{
		obs("out.of.scope", RetroSeverityHigh, RetroSubsystemNarrate),
	}); err != nil {
		t.Fatalf("obs run-2: %v", err)
	}
	for _, id := range []string{"retro-run-1", "retro-run-2"} {
		if _, err := s.FinishRetrospective(ctx, id, RetroStatusSucceeded, RetroCounters{}); err != nil {
			t.Fatalf("finish %s: %v", id, err)
		}
	}
	if err := s.RecomputeRetroThemes(ctx, nil); err != nil {
		t.Fatalf("full recompute: %v", err)
	}

	// Drop run-1's observation — what a re-analysis that no longer emits
	// this signature looks like — then scope the recompute to it. The
	// in-scope theme must DISAPPEAR while the out-of-scope theme survives
	// untouched. That asymmetry is the whole point of a scoped recompute:
	// a rebuild-everything pass would resurrect it, and a delete-only pass
	// would never have rebuilt anything.
	if err := s.ReplaceObservations(ctx, "retro-run-1", "run-1", nil); err != nil {
		t.Fatalf("clear run-1 observations: %v", err)
	}
	scope := &RetroThemeScope{Signatures: []string{"in.scope"}}
	if err := s.RecomputeRetroThemes(ctx, scope); err != nil {
		t.Fatalf("scoped recompute: %v", err)
	}
	themes, _ := s.ListRetroThemes(ctx, ListRetroThemesFilter{})
	if len(themes) != 1 || themes[0].Signature != "out.of.scope" {
		got := make([]string, 0, len(themes))
		for _, x := range themes {
			got = append(got, x.Signature)
		}
		t.Fatalf("scoped recompute wrong: got %v, want only [out.of.scope]", got)
	}
}

func TestBOOP343_ObservationsScopeForRun(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	scope, err := ObservationsScopeForRun(ctx, s, "run-1")
	if err != nil {
		t.Fatalf("ObservationsScopeForRun (empty): %v", err)
	}
	if scope != nil {
		t.Errorf("expected nil scope with no observations, got %+v", scope)
	}
	if err := s.ReplaceObservations(ctx, "retro-run-1", "run-1", []RetroObservation{
		obs("a.one", RetroSeverityHigh, RetroSubsystemKillFilter),
		obs("a.two", RetroSeverityLow, RetroSubsystemNarrate),
		obs("b.one", RetroSeverityHigh, RetroSubsystemValidate),
	}); err != nil {
		t.Fatalf("ReplaceObservations: %v", err)
	}
	scope, err = ObservationsScopeForRun(ctx, s, "run-1")
	if err != nil {
		t.Fatalf("ObservationsScopeForRun: %v", err)
	}
	if scope == nil || len(scope.Signatures) != 3 {
		t.Fatalf("want 3 distinct signatures, got %+v", scope)
	}
}

func TestBOOP343_UpdateStatusCoalesceKeepsError(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := s.UpdateRetrospectiveStatus(ctx, "retro-run-1", RetroStatusFailed, "boom"); err != nil {
		t.Fatalf("UpdateRetrospectiveStatus: %v", err)
	}
	// A later status-only update must not erase the recorded error.
	got, err := s.UpdateRetrospectiveStatus(ctx, "retro-run-1", RetroStatusRunning, "")
	if err != nil {
		t.Fatalf("second update: %v", err)
	}
	if got.Error == nil || *got.Error != "boom" {
		t.Errorf("error was erased: %v", got.Error)
	}
}

func TestBOOP343_FinishRetrospectiveWritesCountersAndEndedAt(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	dur := int64(1234)
	got, err := s.FinishRetrospective(ctx, "retro-run-1", RetroStatusSucceeded, RetroCounters{
		FindingsTotal: 34, TruePositives: 22, FalsePositives: 4, SeverityMismatch: 3,
		ObservationsCount: 6, CostUSD: 0.041, InputTokens: 84210, OutputTokens: 6120,
		DurationMS: &dur, Model: "z-ai/glm-5.3-flash",
	})
	if err != nil {
		t.Fatalf("FinishRetrospective: %v", err)
	}
	if got.FindingsTotal != 34 || got.TruePositives != 22 || got.FalsePositives != 4 {
		t.Errorf("counters did not land: %+v", got)
	}
	if got.RetroCostUSD != 0.041 || got.RetroInputTokens != 84210 || got.RetroOutputTokens != 6120 {
		t.Errorf("cost did not land: %+v", got)
	}
	if got.EndedAt == nil {
		t.Error("ended_at should be stamped on finish")
	}
	if got.Model == nil || *got.Model != "z-ai/glm-5.3-flash" {
		t.Errorf("model did not land: %v", got.Model)
	}
	if got.Status != RetroStatusSucceeded {
		t.Errorf("status = %q, want succeeded", got.Status)
	}
}

// Evidence is JSONB and must round-trip as a list of strings.
func TestBOOP343_ObservationEvidenceRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	want := []string{"artifact-index.json", "findings:rejected_reason=no path:line", "telemetry.costUsd=0.044"}
	if err := s.ReplaceObservations(ctx, "retro-run-1", "run-1", []RetroObservation{
		obs("a.one", RetroSeverityHigh, RetroSubsystemKillFilter),
	}); err != nil {
		t.Fatalf("ReplaceObservations: %v", err)
	}
	// Overwrite with real evidence.
	if err := s.ReplaceObservations(ctx, "retro-run-1", "run-1", []RetroObservation{{
		Subsystem:       RetroSubsystemKillFilter,
		Signature:       "a.one",
		Severity:        RetroSeverityHigh,
		Claim:           "c",
		Evidence:        want,
		SuggestedChange: "s",
	}}); err != nil {
		t.Fatalf("ReplaceObservations: %v", err)
	}
	got, _ := s.ListObservationsForRun(ctx, "run-1")
	if len(got) != 1 || len(got[0].Evidence) != len(want) {
		t.Fatalf("evidence did not round-trip: %+v", got)
	}
	for i, w := range want {
		if got[0].Evidence[i] != w {
			t.Errorf("evidence[%d] = %q, want %q", i, got[0].Evidence[i], w)
		}
	}
}

// The sweep BOOP-347 relies on: a Job killed mid-run leaves the row at
// running forever, because the Job is the only writer.
func TestBOOP343_ListStuckRetrospectives(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := s.UpdateRetrospectiveStatus(ctx, "retro-run-1", RetroStatusRunning, ""); err != nil {
		t.Fatalf("mark running: %v", err)
	}
	// A fresh 'running' row is not stuck yet.
	stuck, err := s.ListStuckRetrospectives(ctx, time.Hour, 50)
	if err != nil {
		t.Fatalf("ListStuckRetrospectives: %v", err)
	}
	if len(stuck) != 0 {
		t.Errorf("a just-started retrospective should not be stuck, got %d", len(stuck))
	}
	// Backdate it past the deadline.
	if _, err := s.DB().ExecContext(ctx,
		`UPDATE retrospectives SET started_at = $1 WHERE id = 'retro-run-1'`,
		time.Now().UTC().Add(-3*time.Hour).Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("backdate: %v", err)
	}
	stuck, err = s.ListStuckRetrospectives(ctx, time.Hour, 50)
	if err != nil {
		t.Fatalf("ListStuckRetrospectives: %v", err)
	}
	if len(stuck) != 1 || stuck[0].ID != "retro-run-1" {
		t.Fatalf("want the backdated row, got %+v", stuck)
	}
}

func TestBOOP343_CountByStratum(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	from := time.Now().UTC().Add(-time.Hour)
	to := time.Now().UTC().Add(time.Hour)
	for i, stratum := range []RetroStratum{RetroStratumBaseline, RetroStratumBaseline, RetroStratumRunFailed} {
		id := "run-" + string(rune('a'+i))
		seedRetroRun(t, s, id)
		r := newRetro(id, "tenant-1")
		r.Stratum = stratum
		if _, _, err := s.CreateRetrospective(ctx, r); err != nil {
			t.Fatalf("seed %s: %v", id, err)
		}
	}
	counts, err := s.CountByStratum(ctx, from, to)
	if err != nil {
		t.Fatalf("CountByStratum: %v", err)
	}
	if counts[RetroStratumBaseline] != 2 || counts[RetroStratumRunFailed] != 1 {
		t.Errorf("unexpected counts: %+v", counts)
	}
}

// Only baseline is drawn at its population rate, so only baseline supports a
// platform-wide claim. Every read surface routes through this.
func TestBOOP343_OnlyBaselineSupportsPopulationClaim(t *testing.T) {
	if !RetroStratumBaseline.SupportsPopulationClaim() {
		t.Error("baseline must support a population claim")
	}
	for _, s := range []RetroStratum{
		RetroStratumNegativeReaction, RetroStratumLowFeedback,
		RetroStratumPriorStillOpen, RetroStratumRunFailed,
	} {
		if s.SupportsPopulationClaim() {
			t.Errorf("%s must not support a population claim", s)
		}
	}
}

func TestBOOP343_RetroSpendThisMonth(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	spend, err := s.RetroSpendThisMonth(ctx)
	if err != nil {
		t.Fatalf("RetroSpendThisMonth: %v", err)
	}
	if spend != 0 {
		t.Errorf("expected 0 before any finish, got %v", spend)
	}
	if _, err := s.FinishRetrospective(ctx, "retro-run-1", RetroStatusSucceeded,
		RetroCounters{CostUSD: 0.25}); err != nil {
		t.Fatalf("FinishRetrospective: %v", err)
	}
	spend, err = s.RetroSpendThisMonth(ctx)
	if err != nil {
		t.Fatalf("RetroSpendThisMonth: %v", err)
	}
	if spend != 0.25 {
		t.Errorf("spend = %v, want 0.25", spend)
	}
}

func TestBOOP343_ValidVocabulary(t *testing.T) {
	for _, ok := range []RetroStratum{
		RetroStratumBaseline, RetroStratumNegativeReaction, RetroStratumLowFeedback,
		RetroStratumPriorStillOpen, RetroStratumRunFailed,
	} {
		if !ValidRetroStratum(ok) {
			t.Errorf("ValidRetroStratum(%q) = false", ok)
		}
	}
	if ValidRetroStratum("baseline2") {
		t.Error("unknown stratum accepted")
	}
	for _, ok := range []RetroStatus{
		RetroStatusPending, RetroStatusRunning, RetroStatusSucceeded,
		RetroStatusFailed, RetroStatusSkipped,
	} {
		if !ValidRetroStatus(ok) {
			t.Errorf("ValidRetroStatus(%q) = false", ok)
		}
	}
	if ValidRetroStatus("done") {
		t.Error("unknown status accepted")
	}
	for _, ok := range []RetroSeverity{RetroSeverityLow, RetroSeverityMedium, RetroSeverityHigh} {
		if !ValidRetroSeverity(ok) {
			t.Errorf("ValidRetroSeverity(%q) = false", ok)
		}
	}
	if ValidRetroSeverity("critical") {
		t.Error("unknown severity accepted")
	}
	for _, ok := range []RetroSubsystem{
		RetroSubsystemKillFilter, RetroSubsystemValidate, RetroSubsystemNarrate,
		RetroSubsystemExperts, RetroSubsystemClassify, RetroSubsystemPrompts,
		RetroSubsystemSkills, RetroSubsystemArtifacts, RetroSubsystemSTELint,
		RetroSubsystemScheduling,
	} {
		if !ValidRetroSubsystem(ok) {
			t.Errorf("ValidRetroSubsystem(%q) = false", ok)
		}
	}
	if ValidRetroSubsystem("other") {
		t.Error("unknown subsystem accepted")
	}
}

// A retrospective row must disappear with its run: the 365-day retention
// sweep handles it for free via the cascade.
func TestBOOP343_RetrospectiveCascadesWithRun(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := s.ReplaceObservations(ctx, "retro-run-1", "run-1", []RetroObservation{
		obs("a.one", RetroSeverityHigh, RetroSubsystemKillFilter),
	}); err != nil {
		t.Fatalf("ReplaceObservations: %v", err)
	}
	if _, err := s.DB().ExecContext(ctx, `DELETE FROM runs WHERE id = 'run-1'`); err != nil {
		t.Fatalf("delete run: %v", err)
	}
	if _, err := s.GetRetrospective(ctx, "retro-run-1"); err == nil {
		t.Error("retrospective should have cascaded with its run")
	}
	got, _ := s.ListObservationsForRun(ctx, "run-1")
	if len(got) != 0 {
		t.Errorf("observations should cascade too, got %d", len(got))
	}
}

func signaturesOf(o []RetroObservation) []string {
	out := make([]string, 0, len(o))
	for _, x := range o {
		out = append(out, x.Signature)
	}
	return out
}
