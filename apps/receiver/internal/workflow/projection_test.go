package workflow

// BOOP-529 (#1039): workflow state is projected into runs by the
// workflow's own steps so the admin and tenant consoles read one
// database with zero cross-schema joins.

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

func seedQueuedRunForProjection(t *testing.T, ctx context.Context, st *store.Store, intent webhook.ReviewIntent, wfID string) store.Run {
	t.Helper()
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:          intent.TenantID,
		DisplayName: intent.TenantID,
		Plan:        store.PlanTeam,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	enqueuedAt := time.Now().UTC()
	run, inserted, err := st.InsertQueuedRun(ctx, store.Run{
		ID:             intent.JobName(),
		Owner:          intent.Owner,
		Repo:           intent.Repo,
		PRNumber:       intent.PRNumber,
		CommitSHA:      intent.HeadSHA,
		BaseRef:        intent.BaseRef,
		ReviewNumber:   intent.ReviewNumber,
		Reason:         intent.Reason,
		InstallationID: intent.InstallationID,
		TenantID:       intent.TenantID,
		Status:         store.StatusQueued,
		EnqueuedAt:     &enqueuedAt,
		WorkflowID:     wfID,
	})
	if err != nil {
		t.Fatalf("insert queued run: %v", err)
	}
	if !inserted {
		t.Fatalf("expected fresh queued run insert for %s", intent.JobName())
	}
	if err := st.UpsertPendingReview(ctx, store.PendingReview{
		TenantID:       intent.TenantID,
		Owner:          intent.Owner,
		Repo:           intent.Repo,
		PRNumber:       intent.PRNumber,
		HeadSHA:        intent.HeadSHA,
		BaseRef:        intent.BaseRef,
		InstallationID: intent.InstallationID,
	}); err != nil {
		t.Fatalf("seed pending review: %v", err)
	}
	return run
}

func waitForRunStatus(t *testing.T, st *store.Store, runID string, want store.RunStatus, timeout time.Duration) store.Run {
	t.Helper()
	deadline := time.Now().Add(timeout)
	var last store.Run
	for time.Now().Before(deadline) {
		r, err := st.GetRun(context.Background(), runID)
		if err == nil {
			last = r
			if r.Status == want {
				return r
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("run %s reached status %q, want %q within %s", runID, last.Status, want, timeout)
	return store.Run{}
}

func startOrchestratorWithRunner(t *testing.T, dsn string, runner *Runner) *Orchestrator {
	t.Helper()
	orchestrator, err := New(context.Background(), FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		reviewOptionsWithRunner(runner, webhook.RepoModeShared)...)
	if err != nil {
		t.Fatalf("create orchestrator: %v", err)
	}
	return orchestrator
}

// TestBOOP529_QueuedToRunningToSucceeded verifies the full projected
// lifecycle queued -> running -> succeeded against real Postgres and
// checks both GetRun and ListRuns at every transition.
func TestBOOP529_QueuedToRunningToSucceeded(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)
	intent := reviewIntentForTest()
	runID := intent.JobName()
	wfID := "wf-boop529-succeeded"

	seedQueuedRunForProjection(t, ctx, st, intent, wfID)

	// Before enqueue/submit: queued, enqueued_at set, started_at zero.
	queued, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("GetRun queued: %v", err)
	}
	if queued.Status != store.StatusQueued || queued.EnqueuedAt == nil || !queued.StartedAt.IsZero() {
		t.Fatalf("queued run = {Status:%q EnqueuedAt:%v StartedAt:%v}, want queued with enqueued_at and zero started_at",
			queued.Status, queued.EnqueuedAt, queued.StartedAt)
	}
	listPage, err := st.ListRuns(ctx, store.ListRunsFilter{TenantID: intent.TenantID, Status: store.StatusQueued})
	if err != nil || len(listPage.Runs) != 1 || listPage.Runs[0].ID != runID {
		t.Fatalf("ListRuns(queued) = %+v, err=%v", listPage, err)
	}

	submit := newFakeSubmitEdge(1800)
	orchestrator := startReviewOrchestrator(t, dsn, submit, st)
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	handle := enqueueReview(t, orchestrator, wfID, intent)
	waitForSubmit(t, submit, 1)

	// While waiting on dbos.Recv with an active Job, runs.status is running with started_at stamped.
	running := waitForRunStatus(t, st, runID, store.StatusRunning, 10*time.Second)
	if running.StartedAt.IsZero() || running.EndedAt != nil {
		t.Fatalf("running run = {StartedAt:%v EndedAt:%v}, want non-zero started_at and nil ended_at",
			running.StartedAt, running.EndedAt)
	}
	listPage, err = st.ListRuns(ctx, store.ListRunsFilter{TenantID: intent.TenantID, Status: store.StatusRunning})
	if err != nil || len(listPage.Runs) != 1 || listPage.Runs[0].ID != runID {
		t.Fatalf("ListRuns(running) = %+v, err=%v", listPage, err)
	}

	if err := dbos.Send(orchestrator.DBOS(), wfID, "succeeded", TerminalTopic(runID)); err != nil {
		t.Fatalf("send terminal status: %v", err)
	}
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("workflow did not complete: %v", err)
	}
	if outcome.RunID != runID || outcome.Status != string(store.StatusSucceeded) {
		t.Errorf("outcome = %+v, want %s/succeeded", outcome, runID)
	}

	done, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("GetRun succeeded: %v", err)
	}
	if done.Status != store.StatusSucceeded || done.EndedAt == nil {
		t.Errorf("done run = {Status:%q EndedAt:%v}, want succeeded with ended_at", done.Status, done.EndedAt)
	}
	if !done.StartedAt.Equal(running.StartedAt) {
		t.Errorf("started_at moved on terminal write: got %v, want %v", done.StartedAt, running.StartedAt)
	}
	listPage, err = st.ListRuns(ctx, store.ListRunsFilter{TenantID: intent.TenantID, Status: store.StatusSucceeded})
	if err != nil || len(listPage.Runs) != 1 || listPage.Runs[0].ID != runID {
		t.Fatalf("ListRuns(succeeded) = %+v, err=%v", listPage, err)
	}
	if _, err := st.GetPendingReview(ctx, intent.Owner, intent.Repo, intent.PRNumber); err == nil {
		t.Error("pending review was not cleared on succeeded reconcile")
	}
}

// TestBOOP529_QueuedToRunningToFailedAndCanceledViaTerminalPost verifies
// terminal failed and canceled transitions projected by the workflow.
func TestBOOP529_QueuedToRunningToFailedAndCanceledViaTerminalPost(t *testing.T) {
	for _, tc := range []struct {
		name       string
		sha        string
		msg        string
		wantStatus store.RunStatus
	}{
		{name: "failed", sha: "bbbbbbb", msg: "failed", wantStatus: store.StatusFailed},
		{name: "canceled", sha: "ccccccc", msg: "canceled", wantStatus: store.StatusCanceled},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			dsn, st := receiverDatabase(t)
			intent := reviewIntentForTest()
			intent.HeadSHA = tc.sha
			runID := intent.JobName()
			wfID := "wf-boop529-" + tc.name

			seedQueuedRunForProjection(t, ctx, st, intent, wfID)

			submit := newFakeSubmitEdge(1800)
			orchestrator := startReviewOrchestrator(t, dsn, submit, st)
			defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

			handle := enqueueReview(t, orchestrator, wfID, intent)
			waitForSubmit(t, submit, 1)
			_ = waitForRunStatus(t, st, runID, store.StatusRunning, 10*time.Second)

			if err := dbos.Send(orchestrator.DBOS(), wfID, tc.msg, TerminalTopic(runID)); err != nil {
				t.Fatalf("send terminal status %q: %v", tc.msg, err)
			}
			outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
			if err != nil {
				t.Fatalf("workflow did not complete: %v", err)
			}
			if outcome.Status != string(tc.wantStatus) {
				t.Errorf("outcome.Status = %q, want %q", outcome.Status, tc.wantStatus)
			}

			got, err := st.GetRun(ctx, runID)
			if err != nil {
				t.Fatalf("GetRun: %v", err)
			}
			if got.Status != tc.wantStatus || got.EndedAt == nil {
				t.Errorf("run = {Status:%q EndedAt:%v}, want %q with non-nil ended_at", got.Status, got.EndedAt, tc.wantStatus)
			}
		})
	}
}

// TestBOOP529_ReceiveTimeoutProjectsFailedWithClearError verifies that
// when ReceiveTimeout expires without a terminal POST, the workflow
// projects failed into runs with ended_at and a clear error message.
func TestBOOP529_ReceiveTimeoutProjectsFailedWithClearError(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)
	intent := reviewIntentForTest()
	intent.HeadSHA = "ddddddd"
	runID := intent.JobName()
	wfID := "wf-boop529-timeout"

	seedQueuedRunForProjection(t, ctx, st, intent, wfID)

	submit := newFakeSubmitEdge(1800)
	runner := NewRunner(submit, st, false)
	runner.receiveTimeout = func(int64) time.Duration { return 250 * time.Millisecond }
	orchestrator := startOrchestratorWithRunner(t, dsn, runner)
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	handle := enqueueReview(t, orchestrator, wfID, intent)
	_, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err == nil {
		t.Fatal("expected workflow to fail on ReceiveTimeout expiry")
	}

	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("GetRun after timeout: %v", err)
	}
	if got.Status != store.StatusFailed {
		t.Errorf("status = %q, want failed", got.Status)
	}
	if got.EndedAt == nil {
		t.Error("ended_at is nil after ReceiveTimeout")
	}
	if !strings.Contains(got.Error, "timed out waiting for review completion") {
		t.Errorf("error = %q, want clear timeout message", got.Error)
	}
	if _, err := st.GetPendingReview(ctx, intent.Owner, intent.Repo, intent.PRNumber); err == nil {
		t.Error("pending review was not cleared after ReceiveTimeout reconcile")
	}
}

// TestBOOP529_SubmitFailureProjectsFailedAndKeepsPendingRow verifies
// that a failed step 1 projects failed into runs with an error message
// while leaving pr_pending_reviews intact.
func TestBOOP529_SubmitFailureProjectsFailedAndKeepsPendingRow(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)
	intent := reviewIntentForTest()
	intent.HeadSHA = "eeeeeee"
	runID := intent.JobName()
	wfID := "wf-boop529-submit-fail"

	seedQueuedRunForProjection(t, ctx, st, intent, wfID)

	submit := newFakeSubmitEdge(1800)
	submit.err = errors.New("kms decrypt failed")
	orchestrator := startReviewOrchestrator(t, dsn, submit, st)
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	handle := enqueueReview(t, orchestrator, wfID, intent)
	if _, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second)); err == nil {
		t.Fatal("expected workflow to fail when SubmitIntent fails")
	}

	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("GetRun after submit failure: %v", err)
	}
	if got.Status != store.StatusFailed || got.EndedAt == nil {
		t.Errorf("run = {Status:%q EndedAt:%v}, want failed with ended_at", got.Status, got.EndedAt)
	}
	if !strings.Contains(got.Error, "kms decrypt failed") {
		t.Errorf("error = %q, want submit error text", got.Error)
	}
	if _, err := st.GetPendingReview(ctx, intent.Owner, intent.Repo, intent.PRNumber); err != nil {
		t.Errorf("pending review was lost on submit failure: %v", err)
	}
}

// TestBOOP529_RestartPreservesStatusAndDoesNotRegressTerminal verifies
// receiver restart safety:
// 1. Draining a receiver while waiting on dbos.Recv preserves running
//    (never prematurely fails the run), and the restarted receiver completes it.
// 2. Re-running step 1 (duplicate outcome) when runs.status is already
//    terminal preserves the terminal status without regressing to running.
func TestBOOP529_RestartPreservesStatusAndDoesNotRegressTerminal(t *testing.T) {
	t.Run("restart_while_waiting_preserves_running", func(t *testing.T) {
		ctx := context.Background()
		dsn, st := receiverDatabase(t)
		intent := reviewIntentForTest()
		intent.HeadSHA = "fffffff"
		runID := intent.JobName()
		wfID := "wf-boop529-restart-running"

		seedQueuedRunForProjection(t, ctx, st, intent, wfID)

		firstSubmit := newFakeSubmitEdge(1800)
		first := startReviewOrchestrator(t, dsn, firstSubmit, st)
		_ = enqueueReview(t, first, wfID, intent)
		waitForSubmit(t, firstSubmit, 1)
		runningBefore := waitForRunStatus(t, st, runID, store.StatusRunning, 10*time.Second)

		drainCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		if err := first.Shutdown(drainCtx, 10*time.Second); err != nil {
			t.Fatalf("drain first orchestrator: %v", err)
		}

		// Shutdown must NOT mark the active run failed.
		afterDrain, err := st.GetRun(ctx, runID)
		if err != nil {
			t.Fatalf("GetRun after drain: %v", err)
		}
		if afterDrain.Status != store.StatusRunning || afterDrain.EndedAt != nil {
			t.Fatalf("run after drain = {Status:%q EndedAt:%v}, want running with nil ended_at",
				afterDrain.Status, afterDrain.EndedAt)
		}

		second := startReviewOrchestrator(t, dsn, newFakeSubmitEdge(1800), st)
		defer func() { _ = second.Shutdown(ctx, 10*time.Second) }()

		resumed, err := dbos.RetrieveWorkflow[TerminalOutcome](second.DBOS(), wfID)
		if err != nil {
			t.Fatalf("RetrieveWorkflow: %v", err)
		}
		if err := dbos.Send(second.DBOS(), wfID, "succeeded", TerminalTopic(runID)); err != nil {
			t.Fatalf("send terminal status after restart: %v", err)
		}
		if _, err := resumed.GetResult(dbos.WithHandleTimeout(30 * time.Second)); err != nil {
			t.Fatalf("resumed workflow failed: %v", err)
		}

		done, err := st.GetRun(ctx, runID)
		if err != nil {
			t.Fatalf("GetRun after resume: %v", err)
		}
		if done.Status != store.StatusSucceeded || done.EndedAt == nil {
			t.Errorf("run after resume = {Status:%q EndedAt:%v}, want succeeded with ended_at", done.Status, done.EndedAt)
		}
		if !done.StartedAt.Equal(runningBefore.StartedAt) {
			t.Errorf("started_at moved across restart: got %v, want %v", done.StartedAt, runningBefore.StartedAt)
		}
	})

	t.Run("duplicate_step1_does_not_regress_terminal_run", func(t *testing.T) {
		ctx := context.Background()
		dsn, st := receiverDatabase(t)
		intent := reviewIntentForTest()
		intent.HeadSHA = "1234567"
		runID := intent.JobName()
		wfID := "wf-boop529-no-regress"

		if _, err := st.UpsertTenant(ctx, store.Tenant{
			ID:          intent.TenantID,
			DisplayName: intent.TenantID,
			Plan:        store.PlanTeam,
		}); err != nil {
			t.Fatalf("seed tenant: %v", err)
		}
		started := time.Now().UTC().Add(-2 * time.Minute).Truncate(time.Microsecond)
		ended := time.Now().UTC().Add(-1 * time.Minute).Truncate(time.Microsecond)
		if _, err := st.UpsertRun(ctx, store.Run{
			ID:             runID,
			Owner:          intent.Owner,
			Repo:           intent.Repo,
			PRNumber:       intent.PRNumber,
			CommitSHA:      intent.HeadSHA,
			BaseRef:        intent.BaseRef,
			ReviewNumber:   intent.ReviewNumber,
			Reason:         intent.Reason,
			InstallationID: intent.InstallationID,
			TenantID:       intent.TenantID,
			Status:         store.StatusSucceeded,
			StartedAt:      started,
			EndedAt:        &ended,
			WorkflowID:     wfID,
		}); err != nil {
			t.Fatalf("seed terminal run: %v", err)
		}

		submit := &duplicateSubmitEdge{}
		orchestrator := startReviewOrchestrator(t, dsn, submit, st)
		defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

		handle := enqueueReview(t, orchestrator, wfID, intent)

		deadline := time.Now().Add(20 * time.Second)
		for time.Now().Before(deadline) {
			submit.mu.Lock()
			called := submit.calls
			submit.mu.Unlock()
			if called >= 1 {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}

		// Step 1 ran and saw duplicate, then called UpdateRunStatus(running):
		// the terminal succeeded row must NOT have regressed to running.
		afterStep1, err := st.GetRun(ctx, runID)
		if err != nil {
			t.Fatalf("GetRun after step 1: %v", err)
		}
		if afterStep1.Status != store.StatusSucceeded {
			t.Fatalf("status after duplicate step 1 = %q, want succeeded (must not regress)", afterStep1.Status)
		}
		if afterStep1.EndedAt == nil || !afterStep1.EndedAt.Equal(ended) {
			t.Errorf("ended_at after duplicate step 1 = %v, want %v", afterStep1.EndedAt, ended)
		}

		if err := dbos.Send(orchestrator.DBOS(), wfID, "succeeded", TerminalTopic(runID)); err != nil {
			t.Fatalf("send terminal status: %v", err)
		}
		if _, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second)); err != nil {
			t.Fatalf("workflow did not complete: %v", err)
		}

		// After the full workflow (including project-running and reconcile)
		// completes, the seeded terminal status, started_at, and ended_at
		// must all remain intact.
		afterDone, err := st.GetRun(ctx, runID)
		if err != nil {
			t.Fatalf("GetRun after workflow completion: %v", err)
		}
		if afterDone.Status != store.StatusSucceeded {
			t.Errorf("status after completion = %q, want succeeded", afterDone.Status)
		}
		if !afterDone.StartedAt.Equal(started) {
			t.Errorf("started_at after completion = %v, want %v", afterDone.StartedAt, started)
		}
		if afterDone.EndedAt == nil || !afterDone.EndedAt.Equal(ended) {
			t.Errorf("ended_at after completion = %v, want %v", afterDone.EndedAt, ended)
		}
	})
}

// failOnceRunningStore fails the first StatusRunning UpdateRunStatus call
// and delegates all other writes to the underlying store. Used to verify B1:
// a transient store error in project-running never fails step 1 or marks a
// live Job as failed.
type failOnceRunningStore struct {
	ReviewStore
	failed bool
}

func (f *failOnceRunningStore) UpdateRunStatus(ctx context.Context, id string, status store.RunStatus, endedAt *time.Time, durationMS *int64, errMsg string) (store.Run, error) {
	if status == store.StatusRunning && !f.failed {
		f.failed = true
		return store.Run{}, errors.New("transient store timeout")
	}
	return f.ReviewStore.UpdateRunStatus(ctx, id, status, endedAt, durationMS, errMsg)
}

func TestBOOP529_TransientRunningProjectionErrorDoesNotFailLiveJob(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)
	intent := reviewIntentForTest()
	intent.HeadSHA = "7654321"
	runID := intent.JobName()
	wfID := "wf-boop529-running-proj-transient"

	seedQueuedRunForProjection(t, ctx, st, intent, wfID)

	submit := newFakeSubmitEdge(1800)
	wrapped := &failOnceRunningStore{ReviewStore: st}
	runner := NewRunner(submit, wrapped, false)
	runner.logger = quietLogger()
	orchestrator := startOrchestratorWithRunner(t, dsn, runner)
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	handle := enqueueReview(t, orchestrator, wfID, intent)
	waitForSubmit(t, submit, 1)

	// Send terminal status: the workflow must still be waiting on dbos.Recv
	// (not failed by project-submit-failure) and reconcile succeeded.
	if err := dbos.Send(orchestrator.DBOS(), wfID, "succeeded", TerminalTopic(runID)); err != nil {
		t.Fatalf("send terminal status: %v", err)
	}
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("workflow failed after transient running projection error: %v", err)
	}
	if outcome.Status != string(store.StatusSucceeded) {
		t.Errorf("outcome.Status = %q, want succeeded", outcome.Status)
	}

	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("GetRun: %v", err)
	}
	if got.Status != store.StatusSucceeded || got.EndedAt == nil {
		t.Errorf("run = {Status:%q EndedAt:%v}, want succeeded with ended_at", got.Status, got.EndedAt)
	}
}
