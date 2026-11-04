package store

// BOOP-442 tests: the submission-retry representation.
//
// The properties that matter are the ones the sampler depends on: an attempt
// is spent before the K8s call (so a crash cannot reset the budget), only a
// submission failure is selectable (retry_after is written by that path alone),
// and the claim is atomic across replicas.

import (
	"context"
	"errors"
	"testing"
	"time"
)

func newRetro442(runID string, attempts int) Retrospective {
	r := newRetro(runID, "tenant-1")
	r.SubmitAttempts = attempts
	return r
}

// The row insert counts the first submission attempt, so the sampler can spend
// it before the K8s side effect and a crash cannot hand the row a fresh budget.
func TestBOOP442_CreateRetrospectiveCountsTheFirstAttempt(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")

	if _, _, err := s.CreateRetrospective(ctx, newRetro442("run-1", 1)); err != nil {
		t.Fatalf("seed: %v", err)
	}
	got, err := s.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if got.SubmitAttempts != 1 {
		t.Errorf("submit_attempts = %d, want 1", got.SubmitAttempts)
	}
	if got.RetryAfter != nil {
		t.Errorf("a fresh row must not be retryable, retry_after = %v", got.RetryAfter)
	}
}

// MarkRetrospectiveSubmitFailed schedules while the budget remains and goes
// terminal when it is spent. retry_after must be able to return to NULL, which
// is why this is not the COALESCE-merging UpdateRetrospectiveStatus.
func TestBOOP442_MarkSubmitFailedSchedulesThenStops(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro442("run-1", 1)); err != nil {
		t.Fatalf("seed: %v", err)
	}

	due := time.Now().UTC().Add(-time.Minute)
	got, err := s.MarkRetrospectiveSubmitFailed(ctx, "retro-run-1", "tenant BYOK key for retro: decrypt failed", 1, &due)
	if err != nil {
		t.Fatalf("MarkRetrospectiveSubmitFailed: %v", err)
	}
	if got.Status != RetroStatusFailed {
		t.Errorf("status = %q, want failed", got.Status)
	}
	if got.Error == nil || *got.Error != "tenant BYOK key for retro: decrypt failed" {
		t.Errorf("error = %v, want the last cause verbatim", got.Error)
	}
	if got.RetryAfter == nil {
		t.Error("retry_after must be set while attempts remain")
	}
	if got.SubmitAttempts != 1 {
		t.Errorf("submit_attempts = %d, want 1 (the failure write must not bump it)", got.SubmitAttempts)
	}

	// Terminal: the write clears retry_after instead of leaving it stale.
	if _, err := s.MarkRetrospectiveSubmitFailed(ctx, "retro-run-1", "second failure", 1, nil); err != nil {
		t.Fatalf("terminal MarkRetrospectiveSubmitFailed: %v", err)
	}
	got, err = s.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if got.RetryAfter != nil {
		t.Errorf("an exhausted row must not stay retryable, retry_after = %v", got.RetryAfter)
	}
	if got.Error == nil || *got.Error != "second failure" {
		t.Errorf("error = %v, want the last attempt's cause", got.Error)
	}
}

// A row the retry pass may touch: failed, due, inside the budget, inside the
// window, and still in the allowlist. Every other kind stays out.
func TestBOOP442_ListSelectsOnlyDueSubmissionFailures(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	past := now.Add(-time.Minute)
	future := now.Add(10 * time.Minute)

	type seed struct {
		runID    string
		attempts int
		retry    *time.Time
		errMsg   string
		age      time.Duration
		owner    string
		repo     string
	}
	for _, sd := range []seed{
		{runID: "run-due", attempts: 1, retry: &past, errMsg: "submit failed", owner: "acme", repo: "widgets"},
		{runID: "run-not-due", attempts: 1, retry: &future, errMsg: "submit failed", owner: "acme", repo: "widgets"},
		{runID: "run-at-cap", attempts: 3, retry: &past, errMsg: "submit failed", owner: "acme", repo: "widgets"},
		{runID: "run-old", attempts: 1, retry: &past, errMsg: "submit failed", age: 48 * time.Hour, owner: "acme", repo: "widgets"},
		{runID: "run-foreign", attempts: 1, retry: &past, errMsg: "submit failed", owner: "other", repo: "thing"},
		// A run failure: same status, but retry_after is NULL because only the
		// submission path writes it.
		{runID: "run-swept", attempts: 1, errMsg: "retro job did not report within the deadline"},
	} {
		seedRetroRun(t, s, sd.runID)
		row := newRetro442(sd.runID, sd.attempts)
		row.Status = RetroStatusPending
		row.ReviewedOwner = sd.owner
		row.ReviewedRepo = sd.repo
		if _, _, err := s.CreateRetrospective(ctx, row); err != nil {
			t.Fatalf("seed %s: %v", sd.runID, err)
		}
		if _, err := s.MarkRetrospectiveSubmitFailed(ctx, row.ID, sd.errMsg, sd.attempts, sd.retry); err != nil {
			t.Fatalf("mark %s: %v", sd.runID, err)
		}
		if sd.age > 0 {
			if _, err := s.DB().ExecContext(ctx,
				`UPDATE retrospectives SET started_at = $1 WHERE id = $2`,
				now.Add(-sd.age).Format(time.RFC3339Nano), row.ID); err != nil {
				t.Fatalf("age %s: %v", sd.runID, err)
			}
		}
	}

	due, err := s.ListRetrospectivesAwaitingSubmitRetry(ctx, now, now.Add(-24*time.Hour), 3, 50, []string{"acme/widgets"})
	if err != nil {
		t.Fatalf("ListRetrospectivesAwaitingSubmitRetry: %v", err)
	}
	got := map[string]bool{}
	for _, r := range due {
		got[r.RunID] = true
	}
	if len(got) != 2 || !got["run-due"] || !got["run-at-cap"] {
		t.Errorf("want run-due and the unresolved final claim, got %v", got)
	}

	// An empty allowlist is "no filter", so the foreign repo is reachable too.
	// The swept row and the others stay out.
	unfiltered, err := s.ListRetrospectivesAwaitingSubmitRetry(ctx, now, now.Add(-24*time.Hour), 3, 50, nil)
	if err != nil {
		t.Fatalf("unfiltered list: %v", err)
	}
	gotUnfiltered := map[string]bool{}
	for _, r := range unfiltered {
		gotUnfiltered[r.RunID] = true
	}
	for _, run := range []string{"run-due", "run-foreign", "run-at-cap"} {
		if !gotUnfiltered[run] {
			t.Errorf("unfiltered list is missing %s: %v", run, gotUnfiltered)
		}
	}
	for _, run := range []string{"run-not-due", "run-old", "run-swept"} {
		if gotUnfiltered[run] {
			t.Errorf("unfiltered list must not select %s", run)
		}
	}
}

// Two replicas that both read the row cannot both spend the same attempt, and
// the claim is a lease: while the first attempt is in flight the row is not due
// for anyone else (BOOP-442 review TRAP-1).
func TestBOOP442_ClaimIsAtomicAcrossTwoSchedulers(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro442("run-1", 1)); err != nil {
		t.Fatalf("seed: %v", err)
	}
	due := time.Now().UTC().Add(-time.Minute)
	if _, err := s.MarkRetrospectiveSubmitFailed(ctx, "retro-run-1", "submit failed", 1, &due); err != nil {
		t.Fatalf("mark: %v", err)
	}

	now := time.Now().UTC()
	first, err := s.ClaimRetrospectiveSubmitRetry(ctx, "retro-run-1", RetroSubmitClaim{ObservedAttempts: 1, MaxAttempts: 3, Now: now, LeaseUntil: now.Add(10 * time.Minute)})
	if err != nil {
		t.Fatalf("first claim: %v", err)
	}
	sameAttempt, err := s.ClaimRetrospectiveSubmitRetry(ctx, "retro-run-1", RetroSubmitClaim{ObservedAttempts: 1, MaxAttempts: 3, Now: now, LeaseUntil: now.Add(10 * time.Minute)})
	if err != nil {
		t.Fatalf("second claim: %v", err)
	}
	// A replica that re-reads the row after the first claim sees attempts=2.
	// The lease, not the counter, is what stops it.
	refreshed, err := s.ClaimRetrospectiveSubmitRetry(ctx, "retro-run-1", RetroSubmitClaim{ObservedAttempts: 2, MaxAttempts: 3, Now: now, LeaseUntil: now.Add(10 * time.Minute)})
	if err != nil {
		t.Fatalf("refreshed claim: %v", err)
	}
	if !first || sameAttempt || refreshed {
		t.Errorf("first = %v, sameAttempt = %v, refreshed = %v, want only the first to win", first, sameAttempt, refreshed)
	}

	got, err := s.GetRetrospective(ctx, "retro-run-1")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if got.SubmitAttempts != 2 {
		t.Errorf("submit_attempts = %d, want 2", got.SubmitAttempts)
	}
	if got.RetryAfter == nil || !got.RetryAfter.After(now) {
		t.Errorf("retry_after = %v, want the lease in the future", got.RetryAfter)
	}

	// The lease expires, so a crash mid-submit is recoverable inside the budget.
	later := now.Add(11 * time.Minute)
	afterLease, err := s.ClaimRetrospectiveSubmitRetry(ctx, "retro-run-1", RetroSubmitClaim{ObservedAttempts: 2, MaxAttempts: 3, Now: later, LeaseUntil: later.Add(10 * time.Minute)})
	if err != nil {
		t.Fatalf("post-lease claim: %v", err)
	}
	if !afterLease {
		t.Error("a row must be claimable again once its lease expires")
	}
}

// A retried row that got its Job back is pending again, with the stale failure
// and the retry marker cleared and the attempt count preserved.
func TestBOOP442_MarkJobDispatchedReturnsFailedToPending(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro442("run-1", 2)); err != nil {
		t.Fatalf("seed: %v", err)
	}
	due := time.Now().UTC().Add(-time.Minute)
	if _, err := s.MarkRetrospectiveSubmitFailed(ctx, "retro-run-1", "submit failed", 2, &due); err != nil {
		t.Fatalf("mark: %v", err)
	}

	got, err := s.MarkRetrospectiveJobDispatched(ctx, "retro-run-1", 2)
	if err != nil {
		t.Fatalf("MarkRetrospectiveJobDispatched: %v", err)
	}
	if got.Status != RetroStatusPending {
		t.Errorf("status = %q, want pending", got.Status)
	}
	if got.Error != nil {
		t.Errorf("error = %v, want the stale failure cleared", got.Error)
	}
	if got.RetryAfter != nil {
		t.Errorf("retry_after = %v, want cleared", got.RetryAfter)
	}
	if got.SubmitAttempts != 2 {
		t.Errorf("submit_attempts = %d, want 2 (the spent attempt stays spent)", got.SubmitAttempts)
	}
}

// A Job can report `running` in the gap between create and the dispatched
// mark. The mark must clear the lease without moving the row back to pending:
// the stuck sweep only sees `running`, so a regression would hide a dead Job
// forever (BOOP-442 review, scenario-retry-dispatched-unguarded-status).
func TestBOOP442_MarkJobDispatchedDoesNotRegressRunning(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	if _, _, err := s.CreateRetrospective(ctx, newRetro442("run-1", 2)); err != nil {
		t.Fatalf("seed: %v", err)
	}
	due := time.Now().UTC().Add(-time.Minute)
	if _, err := s.MarkRetrospectiveSubmitFailed(ctx, "retro-run-1", "submit failed", 2, &due); err != nil {
		t.Fatalf("mark failed: %v", err)
	}
	if _, err := s.UpdateRetrospectiveStatus(ctx, "retro-run-1", RetroStatusRunning, "runtime detail"); err != nil {
		t.Fatalf("mark running: %v", err)
	}

	got, err := s.MarkRetrospectiveJobDispatched(ctx, "retro-run-1", 2)
	if err != nil {
		t.Fatalf("MarkRetrospectiveJobDispatched: %v", err)
	}
	if got.Status != RetroStatusRunning {
		t.Errorf("status = %q, want running (the mark must not regress it)", got.Status)
	}
	if got.RetryAfter != nil {
		t.Errorf("retry_after = %v, want the lease cleared on the running row", got.RetryAfter)
	}
	if got.Error == nil || *got.Error != "runtime detail" {
		t.Errorf("error = %v, want the runtime error preserved", got.Error)
	}
}

func TestBOOP442_ListRejectsZeroMaxAttempts(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.ListRetrospectivesAwaitingSubmitRetry(
		context.Background(), time.Now(), time.Now().Add(-24*time.Hour), 0, 50, nil); err == nil {
		t.Error("expected a zero attempt cap to be rejected")
	}
}

func TestBOOP442_LateSubmissionWritesPreserveRuntimeProgress(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for _, status := range []RetroStatus{RetroStatusRunning, RetroStatusSucceeded, RetroStatusFailed, RetroStatusSkipped} {
		runID := "run-" + string(status)
		seedRetroRun(t, s, runID)
		r := newRetro442(runID, 2)
		if _, _, err := s.CreateRetrospective(ctx, r); err != nil {
			t.Fatal(err)
		}
		due := time.Now().UTC().Add(-time.Minute)
		if _, err := s.MarkRetrospectiveSubmitFailed(ctx, r.ID, "submission error", 2, &due); err != nil {
			t.Fatal(err)
		}
		if _, err := s.UpdateRetrospectiveStatus(ctx, r.ID, status, "runtime detail"); err != nil {
			t.Fatal(err)
		}
		if _, err := s.MarkRetrospectiveJobDispatched(ctx, r.ID, 2); err != nil {
			t.Fatal(err)
		}
		got, err := s.MarkRetrospectiveSubmitFailed(ctx, r.ID, "late submission error", 2, &due)
		if !errors.Is(err, ErrStaleRetroSubmitAttempt) || got.Status != status || got.RetryAfter != nil || got.Error == nil || *got.Error != "runtime detail" {
			t.Errorf("late writes after %s: %+v err=%v", status, got, err)
		}
	}
}

func TestBOOP442_LateSubmissionWritesDoNotClearNewerClaim(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRetroRun(t, s, "run-1")
	r := newRetro442("run-1", 2)
	if _, _, err := s.CreateRetrospective(ctx, r); err != nil {
		t.Fatal(err)
	}
	due := time.Now().UTC().Add(-time.Minute)
	if _, err := s.MarkRetrospectiveSubmitFailed(ctx, r.ID, "submit failed", 2, &due); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	won, err := s.ClaimRetrospectiveSubmitRetry(ctx, r.ID, RetroSubmitClaim{ObservedAttempts: 2, MaxAttempts: 3, Now: now, LeaseUntil: now.Add(10 * time.Minute)})
	if err != nil || !won {
		t.Fatalf("claim: won=%v err=%v", won, err)
	}
	got, err := s.MarkRetrospectiveJobDispatched(ctx, r.ID, 2)
	if !errors.Is(err, ErrStaleRetroSubmitAttempt) || got.SubmitAttempts != 3 || got.RetryAfter == nil || !got.RetryAfter.After(now) || got.Status != RetroStatusFailed {
		t.Fatalf("stale dispatched write changed newer claim: %+v err=%v", got, err)
	}
	got, err = s.MarkRetrospectiveSubmitFailed(ctx, r.ID, "stale failure", 2, nil)
	if !errors.Is(err, ErrStaleRetroSubmitAttempt) || got.SubmitAttempts != 3 || got.Status != RetroStatusFailed || got.RetryAfter == nil || !got.RetryAfter.After(now) || got.Error == nil || *got.Error != "submit failed" {
		t.Errorf("new claim overwritten by old attempt: %+v err=%v", got, err)
	}
}
