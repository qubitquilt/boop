package workflow

import (
	"context"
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
