package workflow

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/pgtest"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

func TestBOOP526_ReviewPartitionKey(t *testing.T) {
	in := webhook.ReviewIntent{
		TenantID: "acme",
		Owner:    "AcmeCorp",
		Repo:     "Widgets",
	}
	if got, want := ReviewPartitionKey(in), "acme/acmecorp/widgets"; got != want {
		t.Errorf("ReviewPartitionKey() = %q, want %q", got, want)
	}
}

// TestBOOP526_EnqueueReviewPartitionedIdempotentAndFast exercises
// Orchestrator.EnqueueReview against a real Postgres + DBOS instance,
// proving deterministic workflow_id idempotency, partition delivery,
// and enqueue latency well inside the 8-second webhook budget.
func TestBOOP526_EnqueueReviewPartitionedIdempotentAndFast(t *testing.T) {
	dsn := pgtest.Fresh(t, func(ctx context.Context, dsn string) error { return nil })
	submit := newFakeSubmitEdge(1800)
	rec := newRecordingStore()
	orchestrator := startReviewOrchestrator(t, dsn, submit, rec)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = orchestrator.Shutdown(ctx, 5*time.Second)
	})

	intent := reviewIntentForTest()
	wfID := intent.WorkflowID()

	start := time.Now()
	gotID, err := orchestrator.EnqueueReview(context.Background(), wfID, intent)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("EnqueueReview: %v", err)
	}
	if gotID != wfID {
		t.Fatalf("EnqueueReview returned %q, want %q", gotID, wfID)
	}
	t.Logf("BOOP-526 measured DBOS EnqueueReview latency (first enqueue): %s", elapsed)
	if elapsed > 2*time.Second {
		t.Errorf("EnqueueReview took %s, want well inside 8s webhook budget", elapsed)
	}

	// Idempotent re-enqueue with the same deterministic workflow_id must
	// return the same workflow_id and must not start a second workflow.
	start2 := time.Now()
	gotID2, err := orchestrator.EnqueueReview(context.Background(), wfID, intent)
	elapsed2 := time.Since(start2)
	if err != nil {
		t.Fatalf("second EnqueueReview: %v", err)
	}
	if gotID2 != wfID {
		t.Fatalf("second EnqueueReview returned %q, want %q", gotID2, wfID)
	}
	t.Logf("BOOP-526 measured DBOS EnqueueReview latency (idempotent re-enqueue): %s", elapsed2)

	// Wait for step 1 to run, then send terminal status to let the
	// workflow finish cleanly before orchestrator shutdown.
	waitForSubmit(t, submit, 1)
	if err := dbos.Send(orchestrator.DBOS(), wfID, string(store.StatusSucceeded), TerminalTopic(intent.JobName())); err != nil {
		t.Fatalf("dbos.Send terminal: %v", err)
	}
	handle, err := dbos.RetrieveWorkflow[TerminalOutcome](orchestrator.DBOS(), wfID)
	if err != nil {
		t.Fatalf("RetrieveWorkflow: %v", err)
	}
	outcome, err := handle.GetResult()
	if err != nil {
		t.Fatalf("workflow result: %v", err)
	}
	if outcome.RunID != intent.JobName() || outcome.Status != string(store.StatusSucceeded) {
		t.Errorf("outcome = %+v, want {RunID:%s Status:succeeded}", outcome, intent.JobName())
	}
	if submit.creates != 1 {
		t.Errorf("submit creates = %d, want 1 (idempotent re-enqueue must not create a second workflow)", submit.creates)
	}
}

// TestBOOP1602_CancelReviewStopsEnqueuedWorkflow pins the cancel edge
// against a real DBOS instance (#1602): a review enqueued on the review
// queue reaches CANCELLED, so its partition slot is freed without
// waiting for the terminal receive to time out.
func TestBOOP1602_CancelReviewStopsEnqueuedWorkflow(t *testing.T) {
	dsn := pgtest.Fresh(t, func(ctx context.Context, dsn string) error { return nil })
	submit := newFakeSubmitEdge(1800)
	rec := newRecordingStore()
	orchestrator := startReviewOrchestrator(t, dsn, submit, rec)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = orchestrator.Shutdown(ctx, 5*time.Second)
	})

	intent := reviewIntentForTest()
	wfID := intent.WorkflowID()
	if _, err := orchestrator.EnqueueReview(context.Background(), wfID, intent); err != nil {
		t.Fatalf("EnqueueReview: %v", err)
	}
	if err := orchestrator.CancelReview(context.Background(), wfID); err != nil {
		t.Fatalf("CancelReview: %v", err)
	}
	handle, err := dbos.RetrieveWorkflow[TerminalOutcome](orchestrator.DBOS(), wfID)
	if err != nil {
		t.Fatalf("RetrieveWorkflow: %v", err)
	}
	status, err := handle.GetStatus()
	if err != nil {
		t.Fatalf("GetStatus: %v", err)
	}
	if status.Status != dbos.WorkflowStatusCancelled {
		t.Errorf("workflow status = %q, want %q", status.Status, dbos.WorkflowStatusCancelled)
	}
}

// TestBOOP1602_CancelReviewNotFoundIsSentinel pins the CancelReview
// error contract (#1602): an id with no workflow behind it maps to
// webhook.ErrReviewWorkflowNotFound, so the handler can log the routine
// case at debug instead of warning about a DBOS failure.
func TestBOOP1602_CancelReviewNotFoundIsSentinel(t *testing.T) {
	dsn := pgtest.Fresh(t, func(ctx context.Context, dsn string) error { return nil })
	orchestrator := startReviewOrchestrator(t, dsn, newFakeSubmitEdge(1800), newRecordingStore())
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = orchestrator.Shutdown(ctx, 5*time.Second)
	})

	err := orchestrator.CancelReview(context.Background(), "review:never-existed")
	if !errors.Is(err, webhook.ErrReviewWorkflowNotFound) {
		t.Errorf("CancelReview error = %v, want ErrReviewWorkflowNotFound", err)
	}
}

// TestReviewPartitionConcurrency_AllowsTenReviewsPerRepo pins the
// per-repo concurrency cap against a real DBOS instance through the
// production ReviewOptions wiring: ten workflows on one
// {tenant}/{owner}/{repo} partition submit concurrently while the
// eleventh stays ENQUEUED, and starts once one of the ten finishes.
// The cap is asserted as a literal so changing the registration (or the
// constant) to 1 fails this test.
func TestReviewPartitionConcurrency_AllowsTenReviewsPerRepo(t *testing.T) {
	const wantIsolatedCap = 10
	dsn := pgtest.Fresh(t, func(ctx context.Context, dsn string) error { return nil })
	submit := newFakeSubmitEdge(1800)
	rec := newRecordingStore()
	// ReviewOptions is the production wiring; the extra queue option
	// only shortens the polling interval so eleven workflows drain
	// within seconds, not minutes.
	orchestrator, err := New(context.Background(),
		FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		ReviewOptions(submit, rec, webhook.RepoModeIsolated, false,
			dbos.WithQueueBasePollingInterval(50*time.Millisecond))...,
	)
	if err != nil {
		t.Fatalf("create the review orchestrator: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = orchestrator.Shutdown(ctx, 5*time.Second)
	})

	intents := make([]webhook.ReviewIntent, wantIsolatedCap+1)
	for i := range intents {
		intent := reviewIntentForTest()
		intent.PRNumber = 100 + i
		intents[i] = intent
		enqueueReview(t, orchestrator, intent.WorkflowID(), intent)
	}

	waitForSubmit(t, submit, wantIsolatedCap)
	submit.mu.Lock()
	submitCalls := submit.calls
	submit.mu.Unlock()
	if submitCalls != wantIsolatedCap {
		t.Fatalf("submit calls = %d, want %d", submitCalls, wantIsolatedCap)
	}
	eleventhIntent := intents[ReviewPartitionConcurrency]
	eleventhWorkflowID := eleventhIntent.WorkflowID()
	handle, err := dbos.RetrieveWorkflow[TerminalOutcome](orchestrator.DBOS(), eleventhWorkflowID)
	if err != nil {
		t.Fatalf("RetrieveWorkflow(%s): %v", eleventhWorkflowID, err)
	}
	status, err := handle.GetStatus()
	if err != nil {
		t.Fatalf("GetStatus(%s): %v", eleventhWorkflowID, err)
	}
	if status.Status != dbos.WorkflowStatusEnqueued {
		t.Errorf("eleventh workflow status = %q, want %q", status.Status, dbos.WorkflowStatusEnqueued)
	}

	for _, intent := range intents[:wantIsolatedCap] {
		if err := dbos.Send(orchestrator.DBOS(), intent.WorkflowID(), string(store.StatusSucceeded), TerminalTopic(intent.JobName())); err != nil {
			t.Fatalf("dbos.Send terminal for %s: %v", intent.JobName(), err)
		}
	}
	waitForSubmit(t, submit, len(intents))
	if err := dbos.Send(orchestrator.DBOS(), eleventhWorkflowID, string(store.StatusSucceeded), TerminalTopic(eleventhIntent.JobName())); err != nil {
		t.Fatalf("dbos.Send terminal for eleventh: %v", err)
	}
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("eleventh workflow result: %v", err)
	}
	if outcome.RunID != eleventhIntent.JobName() || outcome.Status != string(store.StatusSucceeded) {
		t.Errorf("eleventh outcome = %+v, want {RunID:%s Status:succeeded}", outcome, eleventhIntent.JobName())
	}
}

// TestReviewPartitionConcurrency_SharedModeCapsAtOne pins the other half
// of the mode-aware registration through ReviewOptions: shared working
// trees register concurrency 1, so a second workflow on the same
// partition stays ENQUEUED until the first completes rather than racing
// the per-repo Lease.
func TestReviewPartitionConcurrency_SharedModeCapsAtOne(t *testing.T) {
	const wantSharedCap = 1
	dsn := pgtest.Fresh(t, func(ctx context.Context, dsn string) error { return nil })
	submit := newFakeSubmitEdge(1800)
	rec := newRecordingStore()
	orchestrator, err := New(context.Background(),
		FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		ReviewOptions(submit, rec, webhook.RepoModeShared, false,
			dbos.WithQueueBasePollingInterval(50*time.Millisecond))...,
	)
	if err != nil {
		t.Fatalf("create the review orchestrator: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = orchestrator.Shutdown(ctx, 5*time.Second)
	})

	intents := make([]webhook.ReviewIntent, wantSharedCap+1)
	for i := range intents {
		intent := reviewIntentForTest()
		intent.PRNumber = 100 + i
		intents[i] = intent
		enqueueReview(t, orchestrator, intent.WorkflowID(), intent)
	}

	waitForSubmit(t, submit, wantSharedCap)
	submit.mu.Lock()
	submitCalls := submit.calls
	submit.mu.Unlock()
	if submitCalls != wantSharedCap {
		t.Fatalf("submit calls = %d, want %d", submitCalls, wantSharedCap)
	}
	secondIntent := intents[wantSharedCap]
	secondWorkflowID := secondIntent.WorkflowID()
	handle, err := dbos.RetrieveWorkflow[TerminalOutcome](orchestrator.DBOS(), secondWorkflowID)
	if err != nil {
		t.Fatalf("RetrieveWorkflow(%s): %v", secondWorkflowID, err)
	}
	status, err := handle.GetStatus()
	if err != nil {
		t.Fatalf("GetStatus(%s): %v", secondWorkflowID, err)
	}
	if status.Status != dbos.WorkflowStatusEnqueued {
		t.Errorf("second workflow status = %q, want %q", status.Status, dbos.WorkflowStatusEnqueued)
	}

	firstIntent := intents[0]
	if err := dbos.Send(orchestrator.DBOS(), firstIntent.WorkflowID(), string(store.StatusSucceeded), TerminalTopic(firstIntent.JobName())); err != nil {
		t.Fatalf("dbos.Send terminal for first: %v", err)
	}
	waitForSubmit(t, submit, len(intents))
	if err := dbos.Send(orchestrator.DBOS(), secondWorkflowID, string(store.StatusSucceeded), TerminalTopic(secondIntent.JobName())); err != nil {
		t.Fatalf("dbos.Send terminal for second: %v", err)
	}
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("second workflow result: %v", err)
	}
	if outcome.RunID != secondIntent.JobName() || outcome.Status != string(store.StatusSucceeded) {
		t.Errorf("second outcome = %+v, want {RunID:%s Status:succeeded}", outcome, secondIntent.JobName())
	}
}
