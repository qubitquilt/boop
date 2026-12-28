package store

// #467 tests: MeasuredPerReviewCost over a real window —
// platform runs only for the margin figure, BYOK excluded,
// empty window returns zeros (never a fabricated number).

import (
	"context"
	"testing"
	"time"
)

func TestMeasuredPerReviewCost(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	from := now.Add(-24 * time.Hour)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "t1", DisplayName: "t1", Plan: PlanTeam, StorageQuotaGB: 1}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	seed := func(runID string, cost float64, byok bool) {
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
			RunID: runID, Model: "test/model", CostUSD: cost, IsByok: byok,
		}); err != nil {
			t.Fatalf("seed telemetry %s: %v", runID, err)
		}
	}
	seed("run-p1", 0.02, false)
	seed("run-p2", 0.04, false)
	seed("run-b1", 9.99, true) // BYOK: tenant-paid, excluded from platform figures

	got, err := s.MeasuredPerReviewCost(ctx, from, now)
	if err != nil {
		t.Fatalf("measure: %v", err)
	}
	if got.Runs != 3 || got.PlatformRuns != 2 {
		t.Errorf("runs = %d platform = %d, want 3/2", got.Runs, got.PlatformRuns)
	}
	if got.PlatformAvgCostUSD != 0.03 {
		t.Errorf("platform avg = %v, want 0.03", got.PlatformAvgCostUSD)
	}
	if got.MedianPlatformCostUSD != 0.03 {
		t.Errorf("platform median = %v, want 0.03", got.MedianPlatformCostUSD)
	}
	if got.TotalCostUSD != 10.05 {
		t.Errorf("total = %v, want 10.05 (all runs)", got.TotalCostUSD)
	}

	// Empty window: zeros, no error, no invented number.
	empty, err := s.MeasuredPerReviewCost(ctx, now.Add(-48*time.Hour), now.Add(-25*time.Hour))
	if err != nil {
		t.Fatalf("measure empty: %v", err)
	}
	if empty.Runs != 0 || empty.PlatformAvgCostUSD != 0 {
		t.Errorf("empty window = %+v, want zeros", empty)
	}
}
