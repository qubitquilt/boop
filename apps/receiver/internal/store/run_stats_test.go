package store

// BOOP-134: the run_stats table round-trip. The upsert is
// idempotent (a re-run of the same job name re-records and
// recorded_at moves); unreported figures stay NULL, never
// zero; and the rollup is NULL-tolerant over sparse windows.

import (
	"context"
	"errors"
	"testing"
	"time"
)

func intp(v int64) *int64 { return &v }

func TestRunStats_UpsertRoundTripAndIdempotency(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	if _, err := st.UpsertRun(ctx, Run{
		ID: "boop-a-b-1-aaaaaaa", Owner: "a", Repo: "b", PRNumber: 1,
		CommitSHA: "aaaaaaa", Status: StatusSucceeded, StartedAt: time.Now(),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	first, err := st.UpsertRunStats(ctx, RunStats{
		RunID:                "boop-a-b-1-aaaaaaa",
		RepoSizeBytes:        intp(12_345),
		FileCount:            intp(495),
		DiffFiles:            intp(3),
		DiffInsertions:       intp(120),
		DiffDeletions:        intp(7),
		CodeGraphInitialized: true,
		CodeGraphFiles:       intp(495),
		CodeGraphNodes:       intp(8497),
		CodeGraphEdges:       intp(22869),
		CodeGraphDBBytes:     intp(33_030_144),
		CodeGraphIndexMS:     intp(4600),
	})
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if first.RepoSizeBytes == nil || *first.RepoSizeBytes != 12_345 {
		t.Errorf("repo_size_bytes = %v, want 12345", first.RepoSizeBytes)
	}
	if first.CodeGraphError != "" {
		t.Errorf("codegraph_error = %q, want empty", first.CodeGraphError)
	}

	// Idempotent re-record: same row, figures move, no error,
	// and the figures the second POST omits become NULL again
	// (the row reflects the latest POST, not a merge).
	second, err := st.UpsertRunStats(ctx, RunStats{
		RunID:          "boop-a-b-1-aaaaaaa",
		RepoSizeBytes:  intp(13_000),
		DiffInsertions: intp(9),
	})
	if err != nil {
		t.Fatalf("re-upsert: %v", err)
	}
	if second.RepoSizeBytes == nil || *second.RepoSizeBytes != 13_000 {
		t.Errorf("re-record repo_size_bytes = %v, want 13000", second.RepoSizeBytes)
	}
	if second.CodeGraphFiles != nil {
		t.Errorf("re-record codegraph_files = %v, want NULL (latest POST wins)", second.CodeGraphFiles)
	}
	if !second.RecordedAt.After(first.RecordedAt) && !second.RecordedAt.Equal(first.RecordedAt) {
		t.Errorf("recorded_at should move forward on re-record: %v -> %v", first.RecordedAt, second.RecordedAt)
	}

	// A run without a stats row is ErrUnknownRunStats — the
	// normal pre-385 state, not a store error.
	if _, err := st.UpsertRun(ctx, Run{
		ID: "boop-a-b-2-bbbbbbb", Owner: "a", Repo: "b", PRNumber: 2,
		CommitSHA: "bbbbbbb", Status: StatusSucceeded, StartedAt: time.Now(),
	}); err != nil {
		t.Fatalf("seed run 2: %v", err)
	}
	if _, err := st.GetRunStats(ctx, "boop-a-b-2-bbbbbbb"); !errors.Is(err, ErrUnknownRunStats) {
		t.Errorf("missing stats err = %v, want ErrUnknownRunStats", err)
	}
}

func TestRunStats_Rollups(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	base := time.Now().UTC().Add(-time.Hour)

	// Three reporting runs: two codegraph-initialized, one
	// not; index ms 1000 / 3000 / (NULL — never reported).
	for i, rs := range []RunStats{
		{RepoSizeBytes: intp(1000), CodeGraphInitialized: true, CodeGraphIndexMS: intp(1000)},
		{RepoSizeBytes: intp(3000), CodeGraphInitialized: true, CodeGraphIndexMS: intp(3000)},
		{RepoSizeBytes: intp(5000), CodeGraphInitialized: false},
	} {
		rs.RunID = "boop-a-b-roll-i"
		switch i {
		case 0:
			rs.RunID = "boop-a-b-roll-0"
		case 1:
			rs.RunID = "boop-a-b-roll-1"
		default:
			rs.RunID = "boop-a-b-roll-2"
		}
		if _, err := st.UpsertRun(ctx, Run{
			ID: rs.RunID, Owner: "a", Repo: "b", PRNumber: i + 1,
			CommitSHA: "aaaaaaa", Status: StatusSucceeded,
			StartedAt: base.Add(time.Duration(i) * time.Minute),
		}); err != nil {
			t.Fatalf("seed run %d: %v", i, err)
		}
		if _, err := st.UpsertRunStats(ctx, rs); err != nil {
			t.Fatalf("seed stats %d: %v", i, err)
		}
	}

	roll, err := st.RunStatsRollups(ctx, base.Add(-time.Hour), base.Add(time.Hour))
	if err != nil {
		t.Fatalf("rollups: %v", err)
	}
	if roll.SampledRuns != 3 {
		t.Errorf("sampled_runs = %d, want 3", roll.SampledRuns)
	}
	if roll.CodeGraphInitRate < 0.6666 || roll.CodeGraphInitRate > 0.6668 {
		t.Errorf("codegraph rate = %f, want 2/3", roll.CodeGraphInitRate)
	}
	// Median of {1000, 3000} (the NULL drops out) = 2000.
	if roll.MedianIndexMS == nil || *roll.MedianIndexMS != 2000 {
		t.Errorf("median index ms = %v, want 2000", roll.MedianIndexMS)
	}
	// Median of {1000, 3000, 5000} = 3000.
	if roll.MedianRepoSizeBytes == nil || *roll.MedianRepoSizeBytes != 3000 {
		t.Errorf("median repo size = %v, want 3000", roll.MedianRepoSizeBytes)
	}

	// An empty window is all zeros and nils, not an error.
	empty, err := st.RunStatsRollups(ctx, base.Add(-48*time.Hour), base.Add(-24*time.Hour))
	if err != nil {
		t.Fatalf("empty rollups: %v", err)
	}
	if empty.SampledRuns != 0 || empty.MedianIndexMS != nil || empty.CodeGraphInitRate != 0 {
		t.Errorf("empty window rollup = %+v, want zero values", empty)
	}
}

// TestRunStats_ReviewDepthRoundTrip pins the BOOP-329 depth on the
// run's stats row: a reported depth round-trips, and an unreported
// one stays NULL — absence is information, never a default.
func TestRunStats_ReviewDepthRoundTrip(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	if _, err := st.UpsertRun(ctx, Run{
		ID: "boop-a-b-2-bbbbbbb", Owner: "a", Repo: "b", PRNumber: 2,
		CommitSHA: "bbbbbbb", Status: StatusSucceeded, StartedAt: time.Now(),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	depth := string(ReviewDepthApex)
	first, err := st.UpsertRunStats(ctx, RunStats{
		RunID:       "boop-a-b-2-bbbbbbb",
		ReviewDepth: &depth,
	})
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if first.ReviewDepth == nil || *first.ReviewDepth != "apex" {
		t.Errorf("review_depth = %v, want apex", first.ReviewDepth)
	}

	// A re-record that omits the depth clears it: the row
	// reflects the latest POST, not a merge.
	second, err := st.UpsertRunStats(ctx, RunStats{
		RunID: "boop-a-b-2-bbbbbbb",
	})
	if err != nil {
		t.Fatalf("re-upsert: %v", err)
	}
	if second.ReviewDepth != nil {
		// The pointer is printed, not dereferenced: dereferencing
		// a nil pointer panics, and a test that panics does not
		// report the regression it exists to catch.
		t.Errorf("review_depth = %v, want NULL", second.ReviewDepth)
	}
}
