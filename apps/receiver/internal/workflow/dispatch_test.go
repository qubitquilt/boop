package workflow

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

type recordingDispatchExecutor struct {
	mu      sync.Mutex
	calls   int
	intents []webhook.DispatchIntent
}

func (r *recordingDispatchExecutor) ExecuteDispatch(_ context.Context, intent webhook.DispatchIntent) (DispatchSubmission, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls++
	r.intents = append(r.intents, intent)
	return DispatchSubmission{
		RunID:   intent.RunID(),
		Outcome: "accepted",
	}, nil
}

func (r *recordingDispatchExecutor) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls
}

func waitForDispatchExecutions(t *testing.T, exec *recordingDispatchExecutor, want int) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if exec.count() >= want {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d dispatch execution(s), got %d", want, exec.count())
}

func postDispatchHTTP(t *testing.T, h *webhook.Handler, runID, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/dispatch", strings.NewReader(body))
	req.SetPathValue("id", runID)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-BOOP-Runner-Token", mintTestJobToken(testJobTokenSecret, runID, time.Now().Add(30*time.Minute)))
	rec := httptest.NewRecorder()
	h.DispatchWorkflow(rec, req)
	return rec
}

func seedDispatchProfileAndRuns(t *testing.T, ctx context.Context, st *store.Store) (foremanRunID, reviewRunID string) {
	t.Helper()
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:          "acme",
		DisplayName: "acme",
		Plan:        store.PlanTeam,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	// Seed a foreman profile holding explicit workflow:dispatch scope.
	if _, err := st.DB().ExecContext(ctx, `
		INSERT INTO profiles (
			name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		) VALUES (
			'coding-foreman',
			'{"contents":"read","issues":"write"}',
			'repo',
			'["workflow:dispatch"]'::jsonb,
			'opencode',
			0,
			'standard'
		) ON CONFLICT (name) DO UPDATE SET enabled_tools = EXCLUDED.enabled_tools
	`); err != nil {
		t.Fatalf("seed coding-foreman profile: %v", err)
	}

	foremanRunID = "boop-coding-foreman-acme-widgets-1080abcdef"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             foremanRunID,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "widgets",
		AnchorType:     string(store.AnchorTypeTicket),
		AnchorRef:      "BOOP-570",
		CommitSHA:      "1111111222222233333334444444555555566666",
		BaseRef:        "main",
		Facet:          store.ProfileCodingForeman,
		Status:         store.StatusRunning,
		InstallationID: 42,
	}); err != nil {
		t.Fatalf("seed foreman run: %v", err)
	}

	reviewRunID = "boop-review-acme-widgets-1080fedcba"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             reviewRunID,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "widgets",
		PRNumber:       7,
		AnchorType:     string(store.AnchorTypePR),
		AnchorRef:      "7",
		CommitSHA:      "1111111222222233333334444444555555566666",
		BaseRef:        "main",
		Facet:          store.ProfileReview,
		Status:         store.StatusRunning,
		InstallationID: 42,
	}); err != nil {
		t.Fatalf("seed review run: %v", err)
	}
	return foremanRunID, reviewRunID
}

func TestBOOP570_DispatchPartitionKey(t *testing.T) {
	in := webhook.DispatchIntent{
		TenantID: "acme",
		Owner:    "AcmeCorp",
		Repo:     "Widgets",
	}
	if got, want := DispatchPartitionKey(in), "acme/acmecorp/widgets"; got != want {
		t.Errorf("DispatchPartitionKey() = %q, want %q", got, want)
	}
}

// TestBOOP570_DispatchEndpointIdempotentAndAudited verifies end-to-end
// HTTP dispatch -> DBOS enqueue -> idempotent retry -> scope refusal ->
// durable audit_events against a real Postgres + DBOS instance.
func TestBOOP570_DispatchEndpointIdempotentAndAudited(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)
	foremanRunID, reviewRunID := seedDispatchProfileAndRuns(t, ctx, st)

	exec := &recordingDispatchExecutor{}
	orchestrator, err := New(ctx, FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		DispatchOptions(exec)...)
	if err != nil {
		t.Fatalf("start orchestrator: %v", err)
	}
	t.Cleanup(func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = orchestrator.Shutdown(shutCtx, 5*time.Second)
	})

	h := newWebhookHandlerForDBOS(t, dsn, quietLogger())
	h.SetWorkflowDispatcher(orchestrator)

	// 1. Standard review runner without dispatch scope is refused with 403.
	denied := postDispatchHTTP(t, h, reviewRunID,
		`{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"coding"}`)
	if denied.Code != http.StatusForbidden {
		t.Fatalf("review profile dispatch status = %d, want 403 (body=%s)", denied.Code, denied.Body.String())
	}

	// 2. Foreman runner dispatches a downstream coding workflow -> 202 Accepted.
	body := `{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"coding","payload":{"subtask":"receiver"}}`
	rec1 := postDispatchHTTP(t, h, foremanRunID, body)
	if rec1.Code != http.StatusAccepted {
		t.Fatalf("first dispatch status = %d, want 202 (body=%s)", rec1.Code, rec1.Body.String())
	}
	var resp1 struct {
		WorkflowID string `json:"workflow_id"`
		RunID      string `json:"run_id"`
		Status     string `json:"status"`
	}
	if err := json.Unmarshal(rec1.Body.Bytes(), &resp1); err != nil {
		t.Fatalf("decode first response: %v", err)
	}
	if resp1.WorkflowID == "" || resp1.RunID == "" || resp1.Status != "accepted" {
		t.Fatalf("unexpected first response: %+v", resp1)
	}

	// 3. Retrying the exact same request returns the identical workflow_id
	// and does not start a second workflow.
	rec2 := postDispatchHTTP(t, h, foremanRunID, body)
	if rec2.Code != http.StatusAccepted {
		t.Fatalf("retry dispatch status = %d, want 202 (body=%s)", rec2.Code, rec2.Body.String())
	}
	var resp2 struct {
		WorkflowID string `json:"workflow_id"`
		RunID      string `json:"run_id"`
		Status     string `json:"status"`
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &resp2); err != nil {
		t.Fatalf("decode retry response: %v", err)
	}
	if resp2.WorkflowID != resp1.WorkflowID || resp2.RunID != resp1.RunID {
		t.Fatalf("retry returned %+v, want identical workflow_id/run_id as %+v", resp2, resp1)
	}

	waitForDispatchExecutions(t, exec, 1)

	if err := orchestrator.NotifyDispatchTerminal(ctx, resp1.WorkflowID, string(store.StatusSucceeded)); err != nil {
		t.Fatalf("NotifyDispatchTerminal: %v", err)
	}
	handle, err := dbos.RetrieveWorkflow[DispatchOutcome](orchestrator.DBOS(), resp1.WorkflowID)
	if err != nil {
		t.Fatalf("RetrieveWorkflow: %v", err)
	}
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(15 * time.Second))
	if err != nil {
		t.Fatalf("GetResult: %v", err)
	}
	if outcome.WorkflowID != resp1.WorkflowID || outcome.RunID != resp1.RunID || outcome.Status != string(store.StatusSucceeded) {
		t.Errorf("outcome = %+v, want {%s %s succeeded}", outcome, resp1.WorkflowID, resp1.RunID)
	}
	if exec.count() != 1 {
		t.Errorf("ExecuteDispatch count = %d, want 1", exec.count())
	}

	// 4. Verify durable audit trail captured both denial and acceptance.
	events, err := st.ListAuditEvents(ctx, 20)
	if err != nil {
		t.Fatalf("ListAuditEvents: %v", err)
	}
	var sawDenied, sawAccepted bool
	for _, ev := range events {
		if ev.Action == "workflow.dispatch.denied" && ev.Actor == "runner:"+reviewRunID {
			sawDenied = true
		}
		if ev.Action == "workflow.dispatch.accepted" && ev.Actor == "runner:"+foremanRunID && ev.TargetID == resp1.WorkflowID {
			sawAccepted = true
		}
	}
	if !sawDenied {
		t.Errorf("expected workflow.dispatch.denied audit event for %s", reviewRunID)
	}
	if !sawAccepted {
		t.Errorf("expected workflow.dispatch.accepted audit event for %s / %s", foremanRunID, resp1.WorkflowID)
	}
}

// TestBOOP570_DispatchWorkflowSurvivesOrchestratorRestart verifies that
// a workflow started via POST /api/runs/{id}/dispatch survives a full
// Orchestrator shutdown and restart on the same Postgres database: step
// 1 is not re-executed and the recovered workflow finishes cleanly when
// its terminal completion signal arrives.
func TestBOOP570_DispatchWorkflowSurvivesOrchestratorRestart(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)
	foremanRunID, _ := seedDispatchProfileAndRuns(t, ctx, st)

	exec1 := &recordingDispatchExecutor{}
	orch1, err := New(ctx, FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		DispatchOptions(exec1)...)
	if err != nil {
		t.Fatalf("start orchestrator 1: %v", err)
	}

	h := newWebhookHandlerForDBOS(t, dsn, quietLogger())
	h.SetWorkflowDispatcher(orch1)

	rec := postDispatchHTTP(t, h, foremanRunID,
		`{"anchor_type":"ticket","anchor_ref":"BOOP-570-restart","facet":"coding","payload":{"step":"durable"}}`)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("dispatch status = %d, want 202 (body=%s)", rec.Code, rec.Body.String())
	}
	var resp struct {
		WorkflowID string `json:"workflow_id"`
		RunID      string `json:"run_id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}

	// Wait for step 1 to checkpoint and park on dbos.Recv.
	waitForDispatchExecutions(t, exec1, 1)

	// Shut down orchestrator 1 cleanly while the workflow is parked.
	shutCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := orch1.Shutdown(shutCtx, 5*time.Second); err != nil {
		t.Fatalf("shutdown orchestrator 1: %v", err)
	}

	// Start orchestrator 2 on the same Postgres DSN and ApplicationVersion.
	exec2 := &recordingDispatchExecutor{}
	orch2, err := New(ctx, FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		DispatchOptions(exec2)...)
	if err != nil {
		t.Fatalf("start orchestrator 2: %v", err)
	}
	t.Cleanup(func() {
		sCtx, sCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer sCancel()
		_ = orch2.Shutdown(sCtx, 5*time.Second)
	})

	// Wake the recovered workflow in orchestrator 2 and verify completion.
	if err := orch2.NotifyDispatchTerminal(ctx, resp.WorkflowID, string(store.StatusSucceeded)); err != nil {
		t.Fatalf("NotifyDispatchTerminal after restart: %v", err)
	}
	handle, err := dbos.RetrieveWorkflow[DispatchOutcome](orch2.DBOS(), resp.WorkflowID)
	if err != nil {
		t.Fatalf("RetrieveWorkflow after restart: %v", err)
	}
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("recovered workflow did not complete: %v", err)
	}
	if outcome.WorkflowID != resp.WorkflowID || outcome.RunID != resp.RunID || outcome.Status != string(store.StatusSucceeded) {
		t.Errorf("recovered outcome = %+v, want {%s %s succeeded}", outcome, resp.WorkflowID, resp.RunID)
	}
	if exec2.count() != 0 {
		t.Errorf("step 1 re-executed %d time(s) after restart, want 0 (checkpointed before shutdown)", exec2.count())
	}
}
