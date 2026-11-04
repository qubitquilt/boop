package webhook

// BOOP-442 tests: the retrospective submission-retry pass.
//
// The pass exists because the sampler writes the row BEFORE it submits the
// Job, so a transient KMS, store, or K8s failure left a failed row that
// UNIQUE (run_id) skipped on every later tick. These tests pin the three
// properties that make the recovery safe: only submission failures are
// eligible, the attempt budget is spent before the side effect, and a retry
// reuses the stored candidate instead of re-selecting the run.

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// seedBOOP442FailedSubmission creates a sampled row already failed at
// submission, with its retry due unless the caller passes a future instant.
func seedBOOP442FailedSubmission(t *testing.T, h *Handler, runID string, attempts int, retryAfter *time.Time) store.Retrospective {
	t.Helper()
	ctx := context.Background()
	row := store.Retrospective{
		ID:             "retro-" + runID,
		RunID:          runID,
		TenantID:       "tenant-1",
		Stratum:        store.RetroStratumBaseline,
		WindowSeed:     "2026-11-04T10",
		Status:         store.RetroStatusPending,
		SubmitAttempts: attempts,
		ReviewedOwner:  "qubitquilt",
		ReviewedRepo:   "boop",
		ReviewedPR:     7,
		ReviewedSHA:    "abc1234",
	}
	got, created, err := h.store.CreateRetrospective(ctx, row)
	if err != nil || !created {
		t.Fatalf("seed retrospective: created=%v err=%v", created, err)
	}
	if _, err := h.store.MarkRetrospectiveSubmitFailed(ctx, got.ID, "tenant BYOK key for retro: decrypt failed", retryAfter); err != nil {
		t.Fatalf("mark submission failed: %v", err)
	}
	got, err = h.store.GetRetrospective(ctx, got.ID)
	if err != nil {
		t.Fatalf("read seeded retrospective: %v", err)
	}
	return got
}

func dueRetry() *time.Time {
	t := time.Now().UTC().Add(-time.Minute)
	return &t
}

// The initial submit failure records the attempt that was already spent and
// schedules the next one.
func TestBOOP442_SubmitFailureSchedulesOneRetry(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")

	n, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: func(store.RetroCandidate, string) error {
			return errors.New("tenant BYOK key for retro: decrypt failed")
		},
		RunID:            func(runID string) string { return "retro-" + runID },
		SubmitRetryDelay: time.Minute,
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if n != 0 {
		t.Errorf("dispatched %d, want 0", n)
	}
	row, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if row.Status != store.RetroStatusFailed {
		t.Errorf("status = %q, want failed", row.Status)
	}
	if row.SubmitAttempts != 1 {
		t.Errorf("submit_attempts = %d, want 1", row.SubmitAttempts)
	}
	if row.RetryAfter == nil {
		t.Fatal("a retry must be scheduled while the budget remains")
	}
	if !row.RetryAfter.After(time.Now().UTC()) {
		t.Errorf("retry_after = %v, want in the future", *row.RetryAfter)
	}
	if row.Error == nil || !strings.Contains(*row.Error, "decrypt failed") {
		t.Errorf("error = %v, want the submission failure", row.Error)
	}
}

// A retry rebuilds the candidate from the row, so the attribution and the
// window seed are the ones the sample had, and the row returns to pending with
// the spent attempt preserved.
func TestBOOP442_RetryRebuildsTheStoredCandidate(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")

	if _, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: func(store.RetroCandidate, string) error {
			return errors.New("tenant BYOK key for retro: decrypt failed")
		},
		RunID: func(runID string) string { return "retro-" + runID },
	}); err != nil {
		t.Fatalf("first tick: %v", err)
	}
	sampled, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("read sampled row: %v", err)
	}

	var rebuilt []store.RetroCandidate
	var seeds []string
	n, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: func(c store.RetroCandidate, seed string) error {
			rebuilt = append(rebuilt, c)
			seeds = append(seeds, seed)
			return nil
		},
		RunID: func(runID string) string { return "retro-" + runID },
	})
	if err != nil {
		t.Fatalf("retry tick: %v", err)
	}
	if n != 1 {
		t.Errorf("dispatched %d, want 1 (the retry)", n)
	}
	if len(rebuilt) != 1 {
		t.Fatalf("builder called %d times, want 1", len(rebuilt))
	}
	want := store.RetroCandidate{
		RunID:      sampled.RunID,
		TenantID:   sampled.TenantID,
		Owner:      sampled.ReviewedOwner,
		Repo:       sampled.ReviewedRepo,
		PRNumber:   sampled.ReviewedPR,
		HeadSHA:    sampled.ReviewedSHA,
		Stratum:    sampled.Stratum,
		WindowSeed: sampled.WindowSeed,
	}
	got := rebuilt[0]
	if got.RunID != want.RunID || got.TenantID != want.TenantID ||
		got.Owner != want.Owner || got.Repo != want.Repo ||
		got.PRNumber != want.PRNumber || got.HeadSHA != want.HeadSHA ||
		got.Stratum != want.Stratum || got.WindowSeed != want.WindowSeed {
		t.Errorf("rebuilt candidate = %+v, want the stored row %+v", got, want)
	}
	if seeds[0] != sampled.WindowSeed {
		t.Errorf("seed = %q, want the stored window seed %q", seeds[0], sampled.WindowSeed)
	}

	row, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if row.Status != store.RetroStatusPending {
		t.Errorf("status = %q, want pending", row.Status)
	}
	if row.Error != nil || row.RetryAfter != nil {
		t.Errorf("stale failure not cleared: error=%v retry_after=%v", row.Error, row.RetryAfter)
	}
	if row.SubmitAttempts != 2 {
		t.Errorf("submit_attempts = %d, want 2", row.SubmitAttempts)
	}
}

// A row the stuck sweep marked failed was a Job that ran and died. It must
// never be re-submitted: that is a different failure with a different remedy.
func TestBOOP442_RetrySkipsRunFailures(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	row := seedBOOP442FailedSubmission(t, h, "run-1", 1, nil)
	if _, err := h.store.UpdateRetrospectiveStatus(ctx, row.ID,
		store.RetroStatusFailed, "retro job did not report within the deadline"); err != nil {
		t.Fatalf("mark run failure: %v", err)
	}

	called := false
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		BuildJob: func(store.RetroCandidate, string) error {
			called = true
			return nil
		},
		RunID: func(runID string) string { return "retro-" + runID },
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if called || n != 0 {
		t.Errorf("a run failure must not be re-submitted (called=%v n=%d)", called, n)
	}
}

// Three attempts total, then the row stays failed as the operator's signal.
func TestBOOP442_RetriesStopAtTheCap(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")

	attempts := 0
	fail := func(store.RetroCandidate, string) error {
		attempts++
		return errors.New("tenant BYOK key for retro: decrypt failed")
	}
	for tick := 1; tick <= RetroSubmitMaxAttempts; tick++ {
		if _, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
			BuildJob: fail,
			RunID:    func(runID string) string { return "retro-" + runID },
		}); err != nil {
			t.Fatalf("tick %d: %v", tick, err)
		}
	}
	if attempts != RetroSubmitMaxAttempts {
		t.Fatalf("builder called %d times, want %d", attempts, RetroSubmitMaxAttempts)
	}

	row, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if row.Status != store.RetroStatusFailed {
		t.Errorf("status = %q, want failed", row.Status)
	}
	if row.SubmitAttempts != RetroSubmitMaxAttempts {
		t.Errorf("submit_attempts = %d, want %d", row.SubmitAttempts, RetroSubmitMaxAttempts)
	}
	if row.RetryAfter != nil {
		t.Errorf("retry_after = %v, want cleared at the cap", row.RetryAfter)
	}
	if row.Error == nil || !strings.Contains(*row.Error, "decrypt failed") {
		t.Errorf("error = %v, want the last cause kept", row.Error)
	}

	// A later tick must not spend a fourth attempt.
	called := false
	if _, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: func(store.RetroCandidate, string) error {
			called = true
			return nil
		},
		RunID: func(runID string) string { return "retro-" + runID },
	}); err != nil {
		t.Fatalf("post-cap tick: %v", err)
	}
	if called || attempts != RetroSubmitMaxAttempts {
		t.Errorf("post-cap tick re-attempted (called=%v attempts=%d)", called, attempts)
	}
}

// The Job name is deterministic, so an existing Job means this run already has
// one. A second create cannot improve it, and treating AlreadyExists as
// retryable would burn the budget against a wall and could turn a failed
// submission into a silently pending row.
func TestBOOP442_RetryStopsWhenAJobAlreadyExists(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP442FailedSubmission(t, h, "run-1", 1, dueRetry())

	if _, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: func(store.RetroCandidate, string) error {
			return apierrors.NewAlreadyExists(schema.GroupResource{Resource: "jobs"}, "boop-retro-run-1")
		},
		RunID: func(runID string) string { return "retro-" + runID },
	}); err != nil {
		t.Fatalf("tick: %v", err)
	}

	row, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if row.RetryAfter != nil {
		t.Errorf("retry_after = %v, want terminal", row.RetryAfter)
	}
	if row.Error == nil || !strings.Contains(*row.Error, "already exists") {
		t.Errorf("error = %v, want the AlreadyExists cause", row.Error)
	}

	called := false
	if _, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: func(store.RetroCandidate, string) error {
			called = true
			return nil
		},
		RunID: func(runID string) string { return "retro-" + runID },
	}); err != nil {
		t.Fatalf("second tick: %v", err)
	}
	if called {
		t.Error("an AlreadyExists stop must not retry again")
	}
}

// An exhausted monthly ceiling dispatches nothing at all, retries included.
func TestBOOP442_RetryPassHonoursBudget(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP442FailedSubmission(t, h, "run-1", 1, dueRetry())

	// Burn the ceiling on an unrelated, already-sampled run.
	seedBOOP344Run(t, h, "run-burn", "succeeded")
	if _, _, err := h.store.CreateRetrospective(ctx, store.Retrospective{
		ID: "retro-burn", RunID: "run-burn", TenantID: "tenant-1",
		Stratum: store.RetroStratumBaseline, WindowSeed: "old",
		Status:        store.RetroStatusSucceeded,
		ReviewedOwner: "qubitquilt", ReviewedRepo: "boop", ReviewedPR: 1, ReviewedSHA: "x",
	}); err != nil {
		t.Fatalf("seed spend: %v", err)
	}
	if _, err := h.store.FinishRetrospective(ctx, "retro-burn",
		store.RetroStatusSucceeded, store.RetroCounters{CostUSD: 10}); err != nil {
		t.Fatalf("finish spend: %v", err)
	}

	called := false
	n, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		MonthlyBudgetUSD: 5,
		BuildJob: func(store.RetroCandidate, string) error {
			called = true
			return nil
		},
		RunID: func(runID string) string { return "retro-" + runID },
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if called || n != 0 {
		t.Errorf("over budget must retry nothing (called=%v n=%d)", called, n)
	}
	row, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if row.SubmitAttempts != 1 {
		t.Errorf("submit_attempts = %d, want the budget gate to leave it alone", row.SubmitAttempts)
	}
}

// The allowlist is the blast-radius gate for retries too: narrowing it stops
// recovery of rows outside it.
func TestBOOP442_RetryPassHonoursAllowlist(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP442FailedSubmission(t, h, "run-1", 1, dueRetry())

	called := false
	build := func(_ store.RetroCandidate, _ string) error {
		called = true
		return nil
	}
	if _, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"acme/widgets"}, 20, RetroSamplerDeps{
		BuildJob: build,
		RunID:    func(runID string) string { return "retro-" + runID },
	}); err != nil {
		t.Fatalf("tick outside allowlist: %v", err)
	}
	if called {
		t.Fatal("a repo outside the allowlist must not be retried")
	}

	if _, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: build,
		RunID:    func(runID string) string { return "retro-" + runID },
	}); err != nil {
		t.Fatalf("tick inside allowlist: %v", err)
	}
	if !called {
		t.Error("a repo inside the allowlist must be retried")
	}
}

// A retry is not a new sample: it does not consume a stratum slot, and a tick
// with both kinds dispatches both.
func TestBOOP442_RetryDoesNotConsumeTheNewSampleQuota(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP344Run(t, h, "run-2", "succeeded")
	seedBOOP442FailedSubmission(t, h, "run-1", 1, dueRetry())

	var built []string
	n, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: func(c store.RetroCandidate, _ string) error {
			built = append(built, c.RunID)
			return nil
		},
		RunID: func(runID string) string { return "retro-" + runID },
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if n != 2 {
		t.Errorf("dispatched %d, want 2 (one retry, one new)", n)
	}
	seen := map[string]bool{}
	for _, id := range built {
		seen[id] = true
	}
	if !seen["run-1"] || !seen["run-2"] {
		t.Errorf("builder saw %v, want both the retry and the new candidate", built)
	}
}
