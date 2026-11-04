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
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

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
	if _, err := h.store.MarkRetrospectiveSubmitFailed(ctx, got.ID, "tenant BYOK key for retro: decrypt failed", attempts, retryAfter); err != nil {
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

// An existing Job means an earlier attempt's create succeeded and its
// bookkeeping was lost. The Job name is deterministic, so the Job is this run's
// and the dispatch is done: the row must not be called a submission failure
// while a Job for it is running (BOOP-442 review, scenario-retry-crash-after-submit).
func TestBOOP442_AlreadyExistsCountsAsDispatched(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP442FailedSubmission(t, h, "run-1", 1, dueRetry())

	n, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: func(_ store.RetroCandidate, _ string) error {
			return apierrors.NewAlreadyExists(schema.GroupResource{Resource: "jobs"}, "boop-retro-run-1")
		},
		RunID: func(runID string) string { return "retro-" + runID },
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if n != 1 {
		t.Errorf("dispatched %d, want 1 (the row recovered)", n)
	}

	row, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if row.Status != store.RetroStatusPending {
		t.Errorf("status = %q, want pending (a Job exists)", row.Status)
	}
	if row.RetryAfter != nil {
		t.Errorf("retry_after = %v, want the lease cleared", row.RetryAfter)
	}
	if row.Error != nil {
		t.Errorf("error = %v, want the stale failure cleared", row.Error)
	}

	called := false
	if _, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: func(_ store.RetroCandidate, _ string) error {
			called = true
			return nil
		},
		RunID: func(runID string) string { return "retro-" + runID },
	}); err != nil {
		t.Fatalf("second tick: %v", err)
	}
	if called {
		t.Error("a dispatched row must not be retried again")
	}
}

// The first tick classifies AlreadyExists the same way as the retry pass. A
// differing classification would spend one retry against a Job that is already
// there (BOOP-442 review, scenario-retry-first-tick-alreadyexists).
func TestBOOP442_FirstTickAlreadyExistsIsNotAFailure(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")

	n, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		BuildJob: func(_ store.RetroCandidate, _ string) error {
			return apierrors.NewAlreadyExists(schema.GroupResource{Resource: "jobs"}, "boop-retro-run-1")
		},
		RunID:            func(runID string) string { return "retro-" + runID },
		SubmitRetryDelay: time.Minute,
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if n != 1 {
		t.Errorf("dispatched %d, want 1", n)
	}
	row, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if row.Status != store.RetroStatusPending {
		t.Errorf("status = %q, want pending", row.Status)
	}
	if row.RetryAfter != nil {
		t.Errorf("retry_after = %v, want no retry scheduled", row.RetryAfter)
	}
	if row.SubmitAttempts != 1 {
		t.Errorf("submit_attempts = %d, want the first attempt only", row.SubmitAttempts)
	}
}

// B refreshes the row while A is blocked after claiming its retry. This is
// the replica overlap that a pair of identical-counter claims does not cover.
func TestBOOP442_OverlappingPassesSubmitOnce(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP442FailedSubmission(t, h, "run-1", 1, dueRetry())

	started := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	var calls atomic.Int32
	type result struct {
		n   int
		err error
	}
	done := make(chan result, 1)
	go func() {
		n, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
			SubmitRetryDelay: RetroSubmitRetryDelay,
			BuildJob: func(_ store.RetroCandidate, _ string) error {
				calls.Add(1)
				close(started)
				select {
				case <-release:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			},
			RunID: func(runID string) string { return "retro-" + runID },
		})
		done <- result{n, err}
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("first sampler did not reach Job submission")
	}

	row, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil || row.SubmitAttempts != 2 {
		t.Fatalf("refreshed row: attempts=%d err=%v, want 2", row.SubmitAttempts, err)
	}
	// B reads fresh state, including the incremented counter, while A is live.
	n, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		SubmitRetryDelay: RetroSubmitRetryDelay,
		BuildJob: func(_ store.RetroCandidate, _ string) error {
			calls.Add(1)
			return nil
		},
		RunID: func(runID string) string { return "retro-" + runID },
	})
	if err != nil || n != 0 {
		t.Errorf("second sampler: dispatched=%d err=%v, want zero", n, err)
	}
	unblock()
	select {
	case first := <-done:
		if first.err != nil || first.n != 1 {
			t.Errorf("first sampler: dispatched=%d err=%v, want one", first.n, first.err)
		}
	case <-ctx.Done():
		t.Fatal("first sampler did not finish")
	}
	if calls.Load() != 1 {
		t.Errorf("submissions=%d, want exactly one", calls.Load())
	}
	row, err = h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil || row.Status != store.RetroStatusPending || row.SubmitAttempts != 2 {
		t.Errorf("row: status=%q attempts=%d err=%v", row.Status, row.SubmitAttempts, err)
	}
}

// Cancel after the Job exists but before the dispatched write. The next pass
// must recover both an ordinary retry and the final claimed attempt without
// spending a fourth submission.
func TestBOOP442_RecoversLostDispatchedWrite(t *testing.T) {
	for _, previousAttempts := range []int{1, 2} {
		t.Run(fmt.Sprintf("attempt-%d", previousAttempts+1), func(t *testing.T) {
			h := newBOOP344Handler(t)
			seedBOOP344Run(t, h, "run-1", "succeeded")
			seedBOOP442FailedSubmission(t, h, "run-1", previousAttempts, dueRetry())
			var logs bytes.Buffer
			h.logger = slog.New(slog.NewJSONHandler(&logs, nil))
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			claimStarted := time.Now().UTC()
			_, _ = h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
				SubmitRetryDelay: RetroSubmitRetryDelay,
				BuildJob: func(c store.RetroCandidate, _ string) error {
					_, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).Create(ctx, &batchv1.Job{
						ObjectMeta: metav1.ObjectMeta{Name: retroJobName(c.RunID)},
					}, metav1.CreateOptions{})
					cancel()
					return err
				},
				RunID: func(runID string) string { return "retro-" + runID },
			})
			if !strings.Contains(logs.String(), `"level":"ERROR"`) || !strings.Contains(logs.String(), "Job exists but dispatch bookkeeping failed") || !strings.Contains(logs.String(), "after lease expiry") {
				t.Fatalf("lost bookkeeping lacks an actionable error log: %s", logs.String())
			}
			ctx = context.Background()
			row, err := h.store.GetRetrospective(ctx, "retro-run-1")
			if err != nil || row.Status != store.RetroStatusFailed || row.SubmitAttempts != previousAttempts+1 || row.RetryAfter == nil {
				t.Fatalf("lost-write row: %+v err=%v", row, err)
			}
			if row.RetryAfter.Before(claimStarted.Add(RetroSubmitRetryDelay)) || row.RetryAfter.After(time.Now().UTC().Add(RetroSubmitRetryDelay)) {
				t.Fatalf("claim did not reserve the full delay: %v", row.RetryAfter)
			}
			n, err := h.sampleRetrospectivesOnce(ctx, nil, 20, 0)
			if err != nil || n != 0 {
				t.Fatalf("unexpired lease was retried: n=%d err=%v", n, err)
			}
			reserved, err := h.store.GetRetrospective(ctx, row.ID)
			if err != nil || reserved.SubmitAttempts != row.SubmitAttempts || reserved.RetryAfter == nil || !reserved.RetryAfter.Equal(*row.RetryAfter) {
				t.Fatalf("early pass changed the reservation: %+v err=%v", reserved, err)
			}
			// The production delay is asserted above. Age the fixture only to
			// avoid making this integration test wait ten real minutes.
			if _, err := h.store.DB().ExecContext(ctx,
				`UPDATE retrospectives SET retry_after = $1 WHERE id = $2`, *dueRetry(), row.ID); err != nil {
				t.Fatal(err)
			}
			// Real submission hits AlreadyExists below the cap. At the cap the
			// pass uses GET instead; neither path creates another Job.
			n, err = h.sampleRetrospectivesOnce(ctx, nil, 20, 0)
			if err != nil || n != 1 {
				t.Fatalf("recovery: dispatched=%d err=%v", n, err)
			}
			row, err = h.store.GetRetrospective(ctx, row.ID)
			if err != nil || row.Status != store.RetroStatusPending || row.RetryAfter != nil || row.Error != nil {
				t.Errorf("recovered row: %+v err=%v", row, err)
			}
			if row.SubmitAttempts > RetroSubmitMaxAttempts {
				t.Errorf("attempts=%d, exceeds cap", row.SubmitAttempts)
			}
			jobs, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).List(ctx, metav1.ListOptions{})
			if err != nil || len(jobs.Items) != 1 {
				t.Errorf("Jobs after recovery: %v err=%v", jobs, err)
			}
		})
	}
}

func TestBOOP442_FinalExpiredClaimWithoutJobStops(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP442FailedSubmission(t, h, "run-1", RetroSubmitMaxAttempts, dueRetry())
	called := false
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		SubmitRetryDelay: RetroSubmitRetryDelay,
		BuildJob: func(_ store.RetroCandidate, _ string) error {
			called = true
			return nil
		},
		RunID: func(runID string) string { return "retro-" + runID },
	})
	if err != nil || n != 0 || called {
		t.Fatalf("final reconciliation: n=%d called=%v err=%v", n, called, err)
	}
	row, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil || row.Status != store.RetroStatusFailed || row.RetryAfter != nil || row.SubmitAttempts != RetroSubmitMaxAttempts {
		t.Errorf("final row: %+v err=%v", row, err)
	}
}

func TestBOOP442_SecretCollisionIsStillSubmissionFailure(t *testing.T) {
	for _, retry := range []bool{false, true} {
		t.Run(fmt.Sprintf("retry-%t", retry), func(t *testing.T) {
			h := newBOOP344Handler(t)
			ctx := context.Background()
			seedBOOP344Run(t, h, "run-1", "succeeded")
			if retry {
				seedBOOP442FailedSubmission(t, h, "run-1", 1, dueRetry())
			}
			n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
				SubmitRetryDelay: RetroSubmitRetryDelay,
				BuildJob: func(_ store.RetroCandidate, _ string) error {
					return fmt.Errorf("create tenant key secret: %w", apierrors.NewAlreadyExists(
						schema.GroupResource{Resource: "secrets"}, "boop-retro-run-1-byok"))
				},
				RunID: func(runID string) string { return "retro-" + runID },
			})
			if err != nil || n != 0 {
				t.Fatalf("secret collision: n=%d err=%v", n, err)
			}
			row, err := h.store.GetRetrospective(ctx, "retro-run-1")
			if err != nil || row.Status != store.RetroStatusFailed || row.RetryAfter == nil || row.Error == nil {
				t.Errorf("secret failure row: %+v err=%v", row, err)
			}
		})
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

func TestBOOP442_FinalLookupErrorKeepsLease(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP442FailedSubmission(t, h, "run-1", RetroSubmitMaxAttempts, dueRetry())
	h.kube.(*fake.Clientset).PrependReactor("get", "jobs", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewInternalError(errors.New("lookup unavailable"))
	})
	var logs bytes.Buffer
	h.logger = slog.New(slog.NewJSONHandler(&logs, nil))
	called := false
	started := time.Now().UTC()
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		SubmitRetryDelay: RetroSubmitRetryDelay,
		BuildJob:         func(store.RetroCandidate, string) error { called = true; return nil },
		RunID:            func(id string) string { return "retro-" + id },
	})
	if err != nil || called || n != 0 {
		t.Fatalf("lookup failure: called=%v n=%d err=%v", called, n, err)
	}
	row, err := h.store.GetRetrospective(ctx, "retro-run-1")
	if err != nil || row.Status != store.RetroStatusFailed || row.SubmitAttempts != 3 || row.RetryAfter == nil || row.RetryAfter.Before(started.Add(RetroSubmitRetryDelay)) {
		t.Fatalf("lookup failure lost the lease: %+v err=%v", row, err)
	}
	if !strings.Contains(logs.String(), "check final submission") || strings.Contains(logs.String(), "dispatch recorded") {
		t.Errorf("incorrect lookup logs: %s", logs.String())
	}
}

func TestBOOP442_StaleWritesDoNotLogRecordedOutcomes(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP442FailedSubmission(t, h, "run-1", 2, dueRetry())
	var logs bytes.Buffer
	h.logger = slog.New(slog.NewJSONHandler(&logs, nil))
	h.recordSubmitFailure(ctx, "retro-run-1", "run-1", 1, errors.New("stale failure"), RetroSubmitRetryDelay)
	if h.markRetrospectiveDispatched(ctx, "retro-run-1", "run-1", 1, "created") {
		t.Fatal("stale dispatch was reported as applied")
	}
	if !strings.Contains(logs.String(), "failure superseded") || !strings.Contains(logs.String(), "bookkeeping superseded") || strings.Contains(logs.String(), "retry scheduled") || strings.Contains(logs.String(), "dispatch recorded") {
		t.Errorf("stale outcomes logged as applied: %s", logs.String())
	}
}

// Advance the persisted claim inside the builder, after this sampler claims
// but before its switch records the outcome. Each branch must pass its own
// claimed count, reject the stale write, and leave the newer reservation alone.
func TestBOOP442_LoopLogsSupersededDispatchOutcomes(t *testing.T) {
	for _, tc := range []struct {
		name          string
		retry         bool
		alreadyExists bool
	}{
		{name: "retry-created", retry: true},
		{name: "retry-already-exists", retry: true, alreadyExists: true},
		{name: "initial-already-exists", alreadyExists: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newBOOP344Handler(t)
			ctx := context.Background()
			seedBOOP344Run(t, h, "run-1", "succeeded")
			claimedAttempts := 1
			if tc.retry {
				seedBOOP442FailedSubmission(t, h, "run-1", 1, dueRetry())
				claimedAttempts = 2
			}
			var logs bytes.Buffer
			h.logger = slog.New(slog.NewJSONHandler(&logs, nil))
			newLease := time.Now().UTC().Add(time.Hour).Truncate(time.Microsecond)
			calls := 0
			n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
				SubmitRetryDelay: RetroSubmitRetryDelay,
				RunID:            func(id string) string { return "retro-" + id },
				BuildJob: func(c store.RetroCandidate, _ string) error {
					calls++
					res, err := h.store.DB().ExecContext(ctx, `
						UPDATE retrospectives SET submit_attempts = submit_attempts + 1,
						status = 'failed', error = 'newer claim', retry_after = $1
						WHERE run_id = $2 AND submit_attempts = $3
					`, newLease, c.RunID, claimedAttempts)
					if err != nil {
						t.Fatal(err)
					}
					if affected, err := res.RowsAffected(); err != nil || affected != 1 {
						t.Fatalf("builder did not see its expected claim: rows=%d err=%v", affected, err)
					}
					if tc.alreadyExists {
						return apierrors.NewAlreadyExists(schema.GroupResource{Resource: "jobs"}, retroJobName(c.RunID))
					}
					return nil
				},
			})
			if err != nil || n != 0 || calls != 1 {
				t.Fatalf("sampler: dispatches=%d calls=%d err=%v", n, calls, err)
			}
			row, err := h.store.GetRetrospective(ctx, "retro-run-1")
			if err != nil || row.SubmitAttempts != claimedAttempts+1 || row.Status != store.RetroStatusFailed || row.Error == nil || *row.Error != "newer claim" || row.RetryAfter == nil || !row.RetryAfter.Equal(newLease) {
				t.Fatalf("stale loop bookkeeping changed newer claim: %+v err=%v", row, err)
			}
			if !strings.Contains(logs.String(), "dispatch bookkeeping superseded") || strings.Contains(logs.String(), "dispatch recorded") || strings.Contains(logs.String(), "bookkeeping failed") {
				t.Errorf("stale loop outcome logs: %s", logs.String())
			}
		})
	}
}
