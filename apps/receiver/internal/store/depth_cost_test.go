package store

// #466 tests: cost attribution by review depth. Depth is
// recorded on run_stats at telemetry ingest; CostByDepth
// reports measured average cost per tier, ladder-ordered.

import (
	"context"
	"testing"
	"time"
)

func TestCostByDepth_AttributesActuals(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	from := now.Add(-24 * time.Hour)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "t1", DisplayName: "t1", Plan: PlanTeam, StorageQuotaGB: 1}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	seed := func(runID, depth string, cost float64, inTok, outTok int64) {
		t.Helper()
		if _, err := s.UpsertRun(ctx, Run{
			ID: runID, Owner: "o", Repo: "r", PRNumber: 1,
			CommitSHA: "0000000", BaseRef: "main", ReviewNumber: 1,
			Status: StatusSucceeded, TenantID: "t1",
			StartedAt: now, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed run %s: %v", runID, err)
		}
		if err := s.RecordTelemetry(ctx, Telemetry{
			RunID: runID, Model: "test/model", CostUSD: cost,
			InputTokens: inTok, OutputTokens: outTok,
		}); err != nil {
			t.Fatalf("seed telemetry %s: %v", runID, err)
		}
		st := RunStats{RunID: runID}
		if depth != "" {
			st.ReviewDepth = &depth
		}
		if _, err := s.UpsertRunStats(ctx, st); err != nil {
			t.Fatalf("seed stats %s: %v", runID, err)
		}
	}

	seed("run-base", "base", 0.05, 1000, 500)
	seed("run-plus", "plus", 0.12, 3000, 1500)
	seed("run-apex", "apex", 0.30, 8000, 4000)
	seed("run-legacy", "", 0.01, 100, 50)

	points, err := s.CostByDepth(ctx, from, now)
	if err != nil {
		t.Fatalf("cost by depth: %v", err)
	}
	if len(points) != 4 {
		t.Fatalf("points = %d, want 4 (base/plus/apex/unrecorded): %+v", len(points), points)
	}
	// Ladder order: base, plus, apex, then unrecorded.
	wantDepths := []string{"base", "plus", "apex", "(unrecorded)"}
	wantAvg := []float64{0.05, 0.12, 0.30, 0.01}
	for i, p := range points {
		if p.Depth != wantDepths[i] {
			t.Errorf("points[%d].Depth = %q, want %q", i, p.Depth, wantDepths[i])
		}
		if p.AvgCostUSD != wantAvg[i] {
			t.Errorf("points[%d] (%s) avg cost = %v, want %v", i, p.Depth, p.AvgCostUSD, wantAvg[i])
		}
		if p.Runs != 1 {
			t.Errorf("points[%d] (%s) runs = %d, want 1", i, p.Depth, p.Runs)
		}
	}
	// The mapping the allowance accounting relies on: deeper
	// tiers draw more actual cost, so they exhaust a platform
	// budget faster (see PlatformBudgetFor).
	if !(points[2].AvgCostUSD > points[1].AvgCostUSD && points[1].AvgCostUSD > points[0].AvgCostUSD) {
		t.Errorf("avg cost not monotonic in depth: %+v", points)
	}
}
