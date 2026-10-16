package store

// The system-health performance window (BOOP-140). The percentile
// source is ended_at - started_at, not duration_ms: the receiver
// never stamps duration_ms on the runner path, so a percentile over
// that column was always NULL and the /system page always read
// "insufficient data". These tests pin the run-clock source and the
// sample floor.

import (
	"context"
	"fmt"
	"testing"
	"time"
)

func TestSystemHealth_PercentilesFromRunClock(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	// Twelve completed runs with a recorded end, all inside 7d.
	for i := 0; i < 12; i++ {
		start := now.Add(-time.Duration(i+1) * time.Hour)
		end := start.Add(time.Duration(i+1) * time.Minute)
		if _, err := st.UpsertRun(ctx, Run{
			ID: fmt.Sprintf("boop-h-%02d", i), Owner: "a", Repo: "b", PRNumber: i,
			CommitSHA: "aaaaaaa", Status: StatusSucceeded,
			StartedAt: start, EndedAt: &end,
		}); err != nil {
			t.Fatalf("seed %d: %v", i, err)
		}
	}
	// A completed run whose end was never recorded still counts
	// toward the denominator; it just drops out of the percentile set.
	if _, err := st.UpsertRun(ctx, Run{
		ID: "boop-h-noend", Owner: "a", Repo: "b", PRNumber: 99,
		CommitSHA: "bbbbbbb", Status: StatusSucceeded, StartedAt: now.Add(-time.Hour),
	}); err != nil {
		t.Fatalf("seed no-end: %v", err)
	}

	_, w7, _, _, _, _, err := st.SystemHealthSnapshot(ctx, time.Hour)
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	if w7.CompletedRuns != 13 {
		t.Errorf("completed_runs = %d, want 13", w7.CompletedRuns)
	}
	if w7.SuccessRate != 1 {
		t.Errorf("success_rate = %v, want 1", w7.SuccessRate)
	}
	if w7.DurationP50MS == nil || w7.DurationP95MS == nil {
		t.Fatalf("percentiles absent: p50=%v p95=%v (duration came from duration_ms, not the run clock)",
			w7.DurationP50MS, w7.DurationP95MS)
	}
	if *w7.DurationP50MS <= 0 || *w7.DurationP95MS < *w7.DurationP50MS {
		t.Errorf("percentiles wrong: p50=%v p95=%v", *w7.DurationP50MS, *w7.DurationP95MS)
	}
}

func TestSystemHealth_PercentilesNeedTenSamples(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	for i := 0; i < 9; i++ {
		start := now.Add(-time.Duration(i+1) * time.Hour)
		end := start.Add(time.Minute)
		if _, err := st.UpsertRun(ctx, Run{
			ID: fmt.Sprintf("boop-few-%02d", i), Owner: "a", Repo: "b", PRNumber: i,
			CommitSHA: "aaaaaaa", Status: StatusSucceeded,
			StartedAt: start, EndedAt: &end,
		}); err != nil {
			t.Fatalf("seed %d: %v", i, err)
		}
	}
	_, w7, _, _, _, _, err := st.SystemHealthSnapshot(ctx, time.Hour)
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	if w7.CompletedRuns != 9 {
		t.Errorf("completed_runs = %d, want 9", w7.CompletedRuns)
	}
	if w7.DurationP50MS != nil || w7.DurationP95MS != nil {
		t.Errorf("percentiles present below the sample floor: p50=%v p95=%v", w7.DurationP50MS, w7.DurationP95MS)
	}
}
