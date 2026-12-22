package workflow

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

const testJobTokenSecret = "boop527-test-job-token-secret"

// mintTestJobToken produces the per-Job HMAC token matching
// webhook.validateJobToken (base64url(hmac_sha256(secret, jobName|deadlineUnix)).deadlineUnix).
func mintTestJobToken(secret, jobName string, deadline time.Time) string {
	deadlineUnix := deadline.Unix()
	mac := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(mac, "%s|%d", jobName, deadlineUnix)
	return fmt.Sprintf("%s.%d", base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), deadlineUnix)
}

func newWebhookHandlerForDBOS(t *testing.T, dsn string, logger *slog.Logger) *webhook.Handler {
	t.Helper()
	stub := filepath.Join(t.TempDir(), "kubeconfig")
	body := "apiVersion: v1\n" +
		"kind: Config\n" +
		"clusters:\n" +
		"- cluster:\n" +
		"    server: https://127.0.0.1:1\n" +
		"  name: test\n" +
		"contexts:\n" +
		"- context:\n" +
		"    cluster: test\n" +
		"    user: test\n" +
		"  name: test\n" +
		"current-context: test\n" +
		"users:\n" +
		"- name: test\n" +
		"  user:\n" +
		"    token: test\n"
	if err := os.WriteFile(stub, []byte(body), 0o600); err != nil {
		t.Fatalf("write stub kubeconfig: %v", err)
	}
	t.Setenv("KUBECONFIG", stub)
	sessions, err := auth.NewSessionManager("boop527-session-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	h, err := webhook.NewHandler(webhook.Config{
		DBPath:           dsn,
		KMSProvider:      kms.NewNoop(),
		Sessions:         sessions,
		JobTokenSecret:   testJobTokenSecret,
		OrchestratorDBOS: true,
	}, nil, logger)
	if err != nil {
		t.Fatalf("new webhook handler: %v", err)
	}
	t.Cleanup(func() {
		if h.Store() != nil {
			_ = h.Store().Close()
		}
	})
	return h
}

func postStatusHTTP(t *testing.T, h *webhook.Handler, runID, stage string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(
		http.MethodPost,
		"/api/runs/"+runID+"/status",
		strings.NewReader(`{"stage":"`+stage+`"}`),
	)
	req.SetPathValue("id", runID)
	req.Header.Set("X-BOOP-Runner-Token", mintTestJobToken(testJobTokenSecret, runID, time.Now().Add(30*time.Minute)))
	rec := httptest.NewRecorder()
	h.RecordStatus(rec, req)
	return rec
}

// TestBOOP527_TerminalPostWakesParkedWorkflow drives a real terminal
// POST /api/runs/{id}/status through webhook.Handler.RecordStatus
// against a parked workflow.Runner workflow in Postgres + DBOS, and
// asserts the workflow resumes, reconciles, and returns TerminalOutcome.
func TestBOOP527_TerminalPostWakesParkedWorkflow(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)

	intent := reviewIntentForTest()
	runID := intent.JobName()
	wfID := intent.WorkflowID()

	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:          intent.TenantID,
		DisplayName: intent.TenantID,
		Plan:        store.PlanTeam,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	// Seed the queued run row with workflow_id and a matching pending
	// review row for intent.HeadSHA, matching what enqueueIntent writes.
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
		Status:         store.StatusRunning,
		WorkflowID:     wfID,
		StartedAt:      time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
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

	submit := newFakeSubmitEdge(1800)
	orchestrator := startReviewOrchestrator(t, dsn, submit, st)
	t.Cleanup(func() {
		drainCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = orchestrator.Shutdown(drainCtx, 5*time.Second)
	})

	h := newWebhookHandlerForDBOS(t, dsn, quietLogger())
	h.SetWorkflowNotifier(orchestrator)

	if _, err := orchestrator.EnqueueReview(ctx, wfID, intent); err != nil {
		t.Fatalf("EnqueueReview: %v", err)
	}
	// Wait until step 1 completes and the workflow is parked on dbos.Recv.
	waitForSubmit(t, submit, 1)

	// Drive the runner's terminal POST through RecordStatus.
	rec := postStatusHTTP(t, h, runID, "succeeded")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("RecordStatus status = %d, want 204; body=%s", rec.Code, rec.Body.String())
	}

	// The parked workflow must resume immediately, reconcile, and return TerminalOutcome.
	handle, err := dbos.RetrieveWorkflow[TerminalOutcome](orchestrator.DBOS(), wfID)
	if err != nil {
		t.Fatalf("RetrieveWorkflow: %v", err)
	}
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("workflow did not complete after terminal POST: %v", err)
	}
	if outcome.RunID != runID || outcome.Status != string(store.StatusSucceeded) {
		t.Errorf("outcome = %+v, want {RunID:%s Status:succeeded}", outcome, runID)
	}

	// Reconcile step recorded terminal status and cleared the pending row.
	gotRun, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if gotRun.Status != store.StatusSucceeded || gotRun.EndedAt == nil {
		t.Errorf("run = {Status:%q EndedAt:%v}, want succeeded with non-nil ended_at", gotRun.Status, gotRun.EndedAt)
	}
	if _, err := st.GetPendingReview(ctx, intent.Owner, intent.Repo, intent.PRNumber); err == nil {
		t.Error("pending review row was not cleared by workflow reconcile step")
	}
}

// TestBOOP527_TerminalPostForUnknownOrCompletedWorkflowReturns204AndLogsNoOp
// verifies that posting a terminal status for a run whose workflow ID
// does not exist (or has already finished) still returns 204 and logs
// cleanly instead of failing the runner's POST.
func TestBOOP527_TerminalPostForUnknownOrCompletedWorkflowReturns204AndLogsNoOp(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)

	submit := newFakeSubmitEdge(1800)
	orchestrator := startReviewOrchestrator(t, dsn, submit, st)
	t.Cleanup(func() {
		drainCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = orchestrator.Shutdown(drainCtx, 5*time.Second)
	})

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	h := newWebhookHandlerForDBOS(t, dsn, logger)
	h.SetWorkflowNotifier(orchestrator)

	t.Run("unknown_workflow_id", func(t *testing.T) {
		logBuf.Reset()
		const runID = "boop-review-acme-widgets-unknownwf"
		if _, err := st.UpsertRun(ctx, store.Run{
			ID:         runID,
			Owner:      "acme",
			Repo:       "widgets",
			PRNumber:   11,
			CommitSHA:  "ccccccc",
			Status:     store.StatusRunning,
			WorkflowID: "wf-does-not-exist-anywhere",
			StartedAt:  time.Now().UTC(),
		}); err != nil {
			t.Fatalf("seed run: %v", err)
		}

		rec := postStatusHTTP(t, h, runID, "failed")
		if rec.Code != http.StatusNoContent {
			t.Fatalf("status = %d, want 204; body=%s", rec.Code, rec.Body.String())
		}
		if !strings.Contains(logBuf.String(), "treating as no-op") {
			t.Errorf("expected logged no-op warning for unknown workflow, got logs: %s", logBuf.String())
		}
	})

	t.Run("already_completed_workflow_id", func(t *testing.T) {
		logBuf.Reset()
		intent := reviewIntentForTest()
		intent.HeadSHA = "ddddddd"
		runID := intent.JobName()
		wfID := intent.WorkflowID()

		if _, err := st.UpsertTenant(ctx, store.Tenant{
			ID:          intent.TenantID,
			DisplayName: intent.TenantID,
			Plan:        store.PlanTeam,
		}); err != nil {
			t.Fatalf("seed tenant: %v", err)
		}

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
			Status:         store.StatusRunning,
			WorkflowID:     wfID,
			StartedAt:      time.Now().UTC(),
		}); err != nil {
			t.Fatalf("seed run: %v", err)
		}

		if _, err := orchestrator.EnqueueReview(ctx, wfID, intent); err != nil {
			t.Fatalf("EnqueueReview: %v", err)
		}
		waitForSubmit(t, submit, 1)

		// First terminal POST completes the workflow.
		rec := postStatusHTTP(t, h, runID, "succeeded")
		if rec.Code != http.StatusNoContent {
			t.Fatalf("first POST status = %d, want 204; body=%s", rec.Code, rec.Body.String())
		}
		handle, err := dbos.RetrieveWorkflow[TerminalOutcome](orchestrator.DBOS(), wfID)
		if err != nil {
			t.Fatalf("RetrieveWorkflow: %v", err)
		}
		if _, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second)); err != nil {
			t.Fatalf("workflow did not complete: %v", err)
		}

		// Second terminal POST targeting the already-completed workflow must still return 204.
		logBuf.Reset()
		rec2 := postStatusHTTP(t, h, runID, "succeeded")
		if rec2.Code != http.StatusNoContent {
			t.Fatalf("second POST status = %d, want 204; body=%s", rec2.Code, rec2.Body.String())
		}
		if logBuf.Len() == 0 {
			t.Error("expected a log line for terminal POST against already-completed workflow")
		}
	})
}
