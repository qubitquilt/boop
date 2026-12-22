package webhook

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// recordingWorkflowNotifier is a test double for WorkflowNotifier that
// records every terminal wake call and can inject a failure on demand.
type recordingWorkflowNotifier struct {
	mu      sync.Mutex
	calls   []workflowNotifyCall
	failErr error
}

type workflowNotifyCall struct {
	WorkflowID string
	RunID      string
	Status     store.RunStatus
}

func (r *recordingWorkflowNotifier) NotifyRunTerminal(_ context.Context, workflowID, runID string, status store.RunStatus) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, workflowNotifyCall{
		WorkflowID: workflowID,
		RunID:      runID,
		Status:     status,
	})
	return r.failErr
}

func (r *recordingWorkflowNotifier) snapshot() []workflowNotifyCall {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]workflowNotifyCall, len(r.calls))
	copy(out, r.calls)
	return out
}

func TestBOOP527_RecordStatusWakesWorkflowOnTerminal(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name        string
		stage       string
		wantStatus  store.RunStatus
		wantAttempt string
	}{
		{
			name:        "succeeded",
			stage:       "succeeded",
			wantStatus:  store.StatusSucceeded,
			wantAttempt: store.RunAttemptPassed,
		},
		{
			name:        "done_alias",
			stage:       "done",
			wantStatus:  store.StatusSucceeded,
			wantAttempt: store.RunAttemptPassed,
		},
		{
			name:        "failed",
			stage:       "failed",
			wantStatus:  store.StatusFailed,
			wantAttempt: store.RunAttemptFailed,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newTestHandlerWithStore(t)
			h.cfg.OrchestratorDBOS = true
			notifier := &recordingWorkflowNotifier{}
			h.SetWorkflowNotifier(notifier)

			const runID = "boop-review-acme-widgets-0001037a"
			const wfID = "wf-boop527-" + "run1"
			const oldSHA = "1111111111111111111111111111111111111111"
			const newSHA = "2222222222222222222222222222222222222222"

			if _, err := h.store.UpsertTenant(ctx, store.Tenant{
				ID:          "acme",
				DisplayName: "acme",
				Plan:        store.PlanTeam,
			}); err != nil {
				t.Fatalf("seed tenant: %v", err)
			}
			if _, err := h.store.UpsertRun(ctx, store.Run{
				ID:             runID,
				Owner:          "acme",
				Repo:           "widgets",
				PRNumber:       7,
				CommitSHA:      oldSHA,
				BaseRef:        "main",
				InstallationID: 12345,
				TenantID:       "acme",
				Status:         store.StatusRunning,
				WorkflowID:     wfID,
				StartedAt:      time.Now().UTC(),
			}); err != nil {
				t.Fatalf("seed run: %v", err)
			}
			if _, _, err := h.store.AcquireRunAttempt(ctx, runID, store.AttemptDigests{
				ConfigurationDigest: strings.Repeat("a", 64),
				CodeDigest:          strings.Repeat("b", 64),
			}); err != nil {
				t.Fatalf("seed run attempt: %v", err)
			}

			// Non-terminal stage must not wake the workflow.
			rr := postTerminalStatusBody(t, h, runID, `{"stage":"running"}`)
			if rr.Code != http.StatusNoContent {
				t.Fatalf("running status = %d, want 204; body=%s", rr.Code, rr.Body.String())
			}
			if got := len(notifier.snapshot()); got != 0 {
				t.Fatalf("running stage triggered %d workflow wakes, want 0", got)
			}

			// Terminal stage must wake the workflow and keep all existing side effects.
			rr = postTerminalStatusBody(t, h, runID, `{"stage":"`+tc.stage+`","latest_head_sha":"`+newSHA+`"}`)
			if rr.Code != http.StatusNoContent {
				t.Fatalf("terminal status = %d, want 204; body=%s", rr.Code, rr.Body.String())
			}

			calls := notifier.snapshot()
			if len(calls) != 1 {
				t.Fatalf("notifier calls = %d, want 1", len(calls))
			}
			if calls[0].WorkflowID != wfID || calls[0].RunID != runID || calls[0].Status != tc.wantStatus {
				t.Errorf("notifier call = %+v, want {WorkflowID:%s RunID:%s Status:%s}", calls[0], wfID, runID, tc.wantStatus)
			}

			// Side effect 1: UpdateRunStatus stamped status and ended_at.
			gotRun, err := h.store.GetRun(ctx, runID)
			if err != nil {
				t.Fatalf("get run: %v", err)
			}
			if gotRun.Status != tc.wantStatus {
				t.Errorf("run status = %q, want %q", gotRun.Status, tc.wantStatus)
			}
			if gotRun.EndedAt == nil {
				t.Error("run ended_at was not stamped")
			}

			// Side effect 2: FinishLatestRunAttempt finished the running attempt.
			attempts, err := h.store.ListRunAttempts(ctx, runID)
			if err != nil {
				t.Fatalf("list attempts: %v", err)
			}
			if len(attempts) != 1 || attempts[0].Status != tc.wantAttempt {
				t.Errorf("attempts = %+v, want 1 attempt with status %q", attempts, tc.wantAttempt)
			}

			// Side effect 3: outcome counter incremented.
			c := h.CounterAccess()
			c.mu.RLock()
			gotCount := c.runsByLens["orchestrator"][string(tc.wantStatus)]
			c.mu.RUnlock()
			if gotCount != 1 {
				t.Errorf("outcome counter = %d, want 1", gotCount)
			}

			// Side effect 4: recordPendingHead captured the runner's latest_head_sha.
			pending, err := h.store.GetPendingReview(ctx, "acme", "widgets", 7)
			if err != nil {
				t.Fatalf("get pending review: %v", err)
			}
			if pending.HeadSHA != newSHA {
				t.Errorf("pending head_sha = %q, want %q", pending.HeadSHA, newSHA)
			}
		})
	}
}

func TestBOOP527_RecordStatusEmptyWorkflowIDIsLoggedNoOp(t *testing.T) {
	ctx := context.Background()
	h := newTestHandlerWithStore(t)
	h.cfg.OrchestratorDBOS = true
	var logBuf bytes.Buffer
	h.logger = slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	notifier := &recordingWorkflowNotifier{}
	h.SetWorkflowNotifier(notifier)

	const runID = "boop-review-acme-widgets-prephase1"
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "acme",
		Repo:      "widgets",
		PRNumber:  9,
		CommitSHA: "aaaaaaa",
		Status:    store.StatusRunning,
		StartedAt: time.Now().UTC(),
		// WorkflowID intentionally empty (pre-Phase-1 / non-DBOS run).
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	rr := postTerminalStatusBody(t, h, runID, `{"stage":"succeeded"}`)
	if rr.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body=%s", rr.Code, rr.Body.String())
	}
	if got := len(notifier.snapshot()); got != 0 {
		t.Errorf("notifier calls = %d, want 0 for empty workflow_id", got)
	}
	if !strings.Contains(logBuf.String(), "no workflow_id") {
		t.Errorf("expected logged no-op mentioning 'no workflow_id', got logs: %s", logBuf.String())
	}
}

func TestBOOP527_RecordStatusNotifierErrorIsLoggedNoOp(t *testing.T) {
	ctx := context.Background()
	h := newTestHandlerWithStore(t)
	h.cfg.OrchestratorDBOS = true
	var logBuf bytes.Buffer
	h.logger = slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	notifier := &recordingWorkflowNotifier{failErr: errors.New("workflow does not exist")}
	h.SetWorkflowNotifier(notifier)

	const runID = "boop-review-acme-widgets-missingwf"
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID:         runID,
		Owner:      "acme",
		Repo:       "widgets",
		PRNumber:   10,
		CommitSHA:  "bbbbbbb",
		Status:     store.StatusRunning,
		WorkflowID: "wf-gone",
		StartedAt:  time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	rr := postTerminalStatusBody(t, h, runID, `{"stage":"failed"}`)
	if rr.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body=%s", rr.Code, rr.Body.String())
	}
	if got := len(notifier.snapshot()); got != 1 {
		t.Errorf("notifier calls = %d, want 1", got)
	}
	if !strings.Contains(logBuf.String(), "treating as no-op") {
		t.Errorf("expected logged warning mentioning 'treating as no-op', got logs: %s", logBuf.String())
	}
}

func TestBOOP527_RecordStatusUnknownRunStillReturns202(t *testing.T) {
	h := newTestHandlerWithStore(t)
	h.cfg.OrchestratorDBOS = true
	notifier := &recordingWorkflowNotifier{}
	h.SetWorkflowNotifier(notifier)

	rr := postTerminalStatusBody(t, h, "nonexistent-run", `{"stage":"succeeded"}`)
	if rr.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", rr.Code, rr.Body.String())
	}
	if got := len(notifier.snapshot()); got != 0 {
		t.Errorf("notifier calls = %d, want 0 for unknown run", got)
	}
}

func TestBOOP527_RecordStatusGatesDispatchPendingReview(t *testing.T) {
	t.Run("dbos_on_skips_http_dispatch_and_keeps_pending_row", func(t *testing.T) {
		ctx := context.Background()
		h := coalesceHandler(t)
		h.cfg.OrchestratorDBOS = true
		notifier := &recordingWorkflowNotifier{}
		h.SetWorkflowNotifier(notifier)
		enq := &recordingEnqueuer{}
		h.SetReviewEnqueuer(enq)

		if _, err := h.store.UpsertTenant(ctx, store.Tenant{
			ID:          "acme",
			DisplayName: "acme",
			Plan:        store.PlanTeam,
		}); err != nil {
			t.Fatalf("seed tenant: %v", err)
		}
		run := store.Run{
			ID:             reviewJobName("acme", "acme", "boop", 7, coalesceOldSHA, 0),
			Owner:          "acme",
			Repo:           "boop",
			PRNumber:       7,
			CommitSHA:      coalesceOldSHA,
			BaseRef:        "main",
			ReviewNumber:   1,
			Reason:         "pull_request.opened",
			InstallationID: 12345,
			TenantID:       "acme",
			Status:         store.StatusRunning,
			WorkflowID:     "wf-coalesce-1",
		}
		if _, err := h.store.UpsertRun(ctx, run); err != nil {
			t.Fatalf("seed run: %v", err)
		}
		if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
			TenantID:       "acme",
			Owner:          "acme",
			Repo:           "boop",
			PRNumber:       7,
			HeadSHA:        coalesceNewSHA,
			BaseRef:        "main",
			InstallationID: 12345,
		}); err != nil {
			t.Fatalf("seed pending: %v", err)
		}

		rr := postTerminalStatus(t, h, run.ID)
		if rr.Code != http.StatusNoContent {
			t.Fatalf("status = %d, want 204; body=%s", rr.Code, rr.Body.String())
		}
		// Workflow was woken.
		if got := len(notifier.snapshot()); got != 1 {
			t.Fatalf("notifier calls = %d, want 1", got)
		}
		// Neither a K8s Job nor a follow-up enqueue happened on the HTTP path.
		jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
		if err != nil {
			t.Fatalf("list jobs: %v", err)
		}
		if len(jobs.Items) != 0 {
			t.Errorf("jobs = %d, want 0 under BOOP_ORCHESTRATOR_DBOS=1", len(jobs.Items))
		}
		if enq.len() != 0 {
			t.Errorf("enqueued follow-ups = %d, want 0 on HTTP path under BOOP_ORCHESTRATOR_DBOS=1", enq.len())
		}
		// Pending review row stays intact for the workflow / follow-up.
		pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 7)
		if err != nil {
			t.Fatalf("pending review should remain intact under BOOP_ORCHESTRATOR_DBOS=1: %v", err)
		}
		if pending.HeadSHA != coalesceNewSHA {
			t.Errorf("pending head_sha = %q, want %q", pending.HeadSHA, coalesceNewSHA)
		}
	})

	t.Run("dbos_off_preserves_http_dispatch", func(t *testing.T) {
		ctx := context.Background()
		h := coalesceHandler(t)
		h.cfg.OrchestratorDBOS = false

		run := seedCoalesceRun(t, h)
		rr := postTerminalStatus(t, h, run.ID)
		if rr.Code != http.StatusNoContent {
			t.Fatalf("status = %d, want 204; body=%s", rr.Code, rr.Body.String())
		}
		jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
		if err != nil {
			t.Fatalf("list jobs: %v", err)
		}
		if len(jobs.Items) != 1 {
			t.Fatalf("jobs = %d, want 1 follow-up when BOOP_ORCHESTRATOR_DBOS is off", len(jobs.Items))
		}
	})
}
