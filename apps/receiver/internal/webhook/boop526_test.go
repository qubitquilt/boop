package webhook

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// recordingEnqueuer is a test double for ReviewEnqueuer that records
// every enqueued (workflowID, ReviewIntent) pair and every canceled
// workflow id, and can inject a failure on demand.
type recordingEnqueuer struct {
	mu        sync.Mutex
	calls     []enqueuedCall
	cancels   []string
	failErr   error
	cancelErr error
}

type enqueuedCall struct {
	WorkflowID string
	Intent     ReviewIntent
}

func (r *recordingEnqueuer) EnqueueReview(_ context.Context, workflowID string, intent ReviewIntent) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.failErr != nil {
		return "", r.failErr
	}
	if workflowID == "" {
		workflowID = intent.WorkflowID()
	}
	r.calls = append(r.calls, enqueuedCall{WorkflowID: workflowID, Intent: intent})
	return workflowID, nil
}

func (r *recordingEnqueuer) len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.calls)
}

// CancelReview records the canceled workflow id, then returns the
// injected error (#1602). The attempt is recorded first so a test can
// tell "the handler called the seam" from "the handler skipped it",
// even on the failure path.
func (r *recordingEnqueuer) CancelReview(_ context.Context, workflowID string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.cancels = append(r.cancels, workflowID)
	return r.cancelErr
}

// canceledIDs returns the workflow ids CancelReview saw, in order.
func (r *recordingEnqueuer) canceledIDs() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.cancels...)
}

func (r *recordingEnqueuer) last() enqueuedCall {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls[len(r.calls)-1]
}

func signTestWebhook(secret string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func newBOOP526Handler(t *testing.T, st *store.Store, kube *kubefake.Clientset, ghServer *httptest.Server) (*Handler, *recordingEnqueuer) {
	t.Helper()
	h := newSubmitCoreTestHandler(st, kube)
	h.cfg.OrchestratorDBOS = true
	h.cfg.WebhookSecret = "test-secret"
	h.cfg.BotLogin = "booppr[bot]"
	h.cfg.JobTokenSecret = "job-token-secret"
	h.kmsProvider = kms.NewNoop()
	if ghServer != nil {
		endpoints, err := boopgithub.FromBase(ghServer.URL)
		if err != nil {
			t.Fatalf("github endpoints: %v", err)
		}
		priv, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatalf("rsa.GenerateKey: %v", err)
		}
		h.ghClient = boopgithub.NewManager(boopgithub.AppConfig{
			AppID:      1,
			PrivateKey: priv,
			Endpoints:  endpoints,
		})
	}
	enq := &recordingEnqueuer{}
	h.SetReviewEnqueuer(enq)
	return h, enq
}

func seedBOOP526Tenant(t *testing.T, st *store.Store, slug string, installID int64) {
	t.Helper()
	ctx := context.Background()
	id := installID
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:               slug,
		DisplayName:      slug,
		GitHubAppID:      &id,
		WebhookSecretEnc: []byte("test-secret"),
		Plan:             "team",
	}); err != nil {
		t.Fatalf("seed tenant %s: %v", slug, err)
	}
}

func assertNoJobsCreated(t *testing.T, kube *kubefake.Clientset) {
	t.Helper()
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Fatalf("expected 0 K8s Jobs under BOOP_ORCHESTRATOR_DBOS=1, got %d (%s)", len(jobs.Items), jobs.Items[0].Name)
	}
}

func newFakeGitHubForBOOP526(t *testing.T, headSHA, baseRef string, commitMsg, committerLogin string) (*httptest.Server, *int) {
	t.Helper()
	reactions := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && bytes.Contains([]byte(r.URL.Path), []byte("/access_tokens")):
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"token":      "ghs_test_token",
				"expires_at": time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
			})
		case r.Method == http.MethodGet && bytes.HasSuffix([]byte(r.URL.Path), []byte("/comments")):
			_ = json.NewEncoder(w).Encode([]any{})
		case r.Method == http.MethodGet && bytes.Contains([]byte(r.URL.Path), []byte("/pulls/")):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"number": 42,
				"title":  "Test PR",
				"body":   "Body",
				"state":  "open",
				"user":   map[string]any{"login": "alice", "id": 1001},
				"head":   map[string]any{"sha": headSHA},
				"base":   map[string]any{"ref": baseRef, "sha": "base000", "repo": map[string]any{"default_branch": "main"}},
			})
		case r.Method == http.MethodGet && bytes.Contains([]byte(r.URL.Path), []byte("/commits/")):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sha":       headSHA,
				"commit":    map[string]any{"message": commitMsg},
				"committer": map[string]any{"login": committerLogin},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/app":
			_ = json.NewEncoder(w).Encode(map[string]any{"slug": "booppr"})
		case r.Method == http.MethodPost && bytes.Contains([]byte(r.URL.Path), []byte("/reactions")):
			reactions++
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": 1, "content": "eyes"})
		default:
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{})
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &reactions
}

func TestBOOP526_PullRequestWebhookEnqueuesAndDedupesRedelivery(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBOOP526Tenant(t, st, "acme", 12345)
	kube := kubefake.NewSimpleClientset()
	ghSrv, _ := newFakeGitHubForBOOP526(t, "abcdef1234567890", "main", "feat: add widget", "alice")
	h, enq := newBOOP526Handler(t, st, kube, ghSrv)

	payload := []byte(`{
		"action": "opened",
		"number": 42,
		"installation": {"id": 12345},
		"repository": {"name": "widgets", "owner": {"login": "acme"}, "default_branch": "main"},
		"pull_request": {
			"number": 42,
			"title": "Add widget",
			"body": "desc",
			"state": "open",
			"user": {"login": "alice", "id": 1001},
			"head": {"sha": "abcdef1234567890"},
			"base": {"ref": "main", "sha": "0000000000000000"}
		}
	}`)

	sendDelivery := func(deliveryID string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/webhook/acme", bytes.NewReader(payload))
		req.SetPathValue("slug", "acme")
		req.Header.Set("X-GitHub-Event", "pull_request")
		req.Header.Set("X-GitHub-Delivery", deliveryID)
		req.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", payload))
		rec := httptest.NewRecorder()
		h.HandleTenantWebhook(rec, req)
		return rec
	}

	rec := sendDelivery("deliv-pr-1")
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202 (body=%s)", rec.Code, rec.Body.String())
	}
	var ack map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	if ack["status"] != "accepted" {
		t.Fatalf("ack status = %v, want accepted", ack["status"])
	}
	runID, _ := ack["run_id"].(string)
	wfID, _ := ack["workflow_id"].(string)
	if runID == "" || wfID == "" {
		t.Fatalf("expected run_id and workflow_id in webhook ack, got %v", ack)
	}
	if enq.len() != 1 {
		t.Fatalf("enqueued = %d, want 1", enq.len())
	}
	assertNoJobsCreated(t, kube)

	run, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("GetRun(%s): %v", runID, err)
	}
	if run.Status != store.StatusQueued {
		t.Errorf("run.Status = %q, want queued", run.Status)
	}
	if run.WorkflowID != wfID {
		t.Errorf("run.WorkflowID = %q, want %q", run.WorkflowID, wfID)
	}
	if run.EnqueuedAt == nil {
		t.Errorf("run.EnqueuedAt is nil, want timestamp")
	}
	if !run.StartedAt.IsZero() {
		t.Errorf("run.StartedAt = %v, want zero while queued", run.StartedAt)
	}

	// Redelivery of the same GitHub delivery ID must not create a second run or workflow.
	rec2 := sendDelivery("deliv-pr-1")
	if rec2.Code != http.StatusAccepted {
		t.Fatalf("redelivery status = %d, want 202", rec2.Code)
	}
	var ack2 map[string]any
	_ = json.Unmarshal(rec2.Body.Bytes(), &ack2)
	if ack2["status"] != "duplicate" {
		t.Errorf("redelivery status = %v, want duplicate", ack2["status"])
	}
	if enq.len() != 1 {
		t.Errorf("redelivery enqueued a second workflow: calls=%d", enq.len())
	}
}

func TestBOOP526_IssueCommentWebhookEnqueuesWorkflow(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBOOP526Tenant(t, st, "acme", 12345)
	kube := kubefake.NewSimpleClientset()
	ghSrv, reactions := newFakeGitHubForBOOP526(t, "1234567890abcdef", "main", "msg", "alice")
	h, enq := newBOOP526Handler(t, st, kube, ghSrv)

	payload := []byte(`{
		"action": "created",
		"installation": {"id": 12345},
		"repository": {"name": "widgets", "owner": {"login": "acme"}, "default_branch": "main"},
		"issue": {"number": 42, "pull_request": {"url": "https://api.github.com/repos/acme/widgets/pulls/42"}},
		"comment": {"id": 999, "body": "@BoopPr review", "user": {"login": "bob", "id": 2002}},
		"sender": {"login": "bob", "id": 2002}
	}`)

	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", bytes.NewReader(payload))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", "issue_comment")
	req.Header.Set("X-GitHub-Delivery", "deliv-ic-1")
	req.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", payload))
	rec := httptest.NewRecorder()
	h.HandleTenantWebhook(rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202 (body=%s)", rec.Code, rec.Body.String())
	}
	var ack map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &ack)
	runID, _ := ack["run_id"].(string)
	if runID == "" {
		t.Fatalf("expected run_id in issue_comment ack, got %v", ack)
	}
	if enq.len() != 1 {
		t.Fatalf("enqueued = %d, want 1", enq.len())
	}
	if !enq.last().Intent.ExplicitRerun {
		t.Errorf("issue_comment intent should set ExplicitRerun=true")
	}
	if *reactions != 1 {
		t.Errorf("eyes reactions = %d, want 1", *reactions)
	}
	assertNoJobsCreated(t, kube)

	run, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("GetRun: %v", err)
	}
	if run.Status != store.StatusQueued || run.WorkflowID == "" || run.EnqueuedAt == nil {
		t.Errorf("run row = %+v, want queued with workflow_id and enqueued_at", run)
	}
}

func TestBOOP526_SynchronizeAutoFixEnqueuesAndHumanPushCoalesces(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBOOP526Tenant(t, st, "acme", 12345)
	kube := kubefake.NewSimpleClientset()
	ghSrv, _ := newFakeGitHubForBOOP526(t, "fedcba9876543210", "main", "fix: lint\n\nAuto-fix: boop", "booppr[bot]")
	h, enq := newBOOP526Handler(t, st, kube, ghSrv)

	autoFixPayload := []byte(`{
		"action": "synchronize",
		"number": 42,
		"installation": {"id": 12345},
		"sender": {"login": "booppr[bot]"},
		"repository": {"name": "widgets", "owner": {"login": "acme"}, "default_branch": "main"},
		"pull_request": {
			"number": 42,
			"title": "Add widget",
			"state": "open",
			"user": {"login": "alice", "id": 1001},
			"head": {"sha": "fedcba9876543210"},
			"base": {"ref": "main", "sha": "0000000000000000"}
		}
	}`)
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", bytes.NewReader(autoFixPayload))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", "pull_request")
	req.Header.Set("X-GitHub-Delivery", "deliv-sync-autofix")
	req.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", autoFixPayload))
	rec := httptest.NewRecorder()
	h.HandleTenantWebhook(rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("autofix sync status = %d, want 202 (body=%s)", rec.Code, rec.Body.String())
	}
	if enq.len() != 1 {
		t.Fatalf("autofix sync enqueued = %d, want 1", enq.len())
	}
	assertNoJobsCreated(t, kube)

	// Now a human push arrives while that review is still queued (no K8s Job yet).
	// It must coalesce into pr_pending_reviews rather than being ignored.
	ghSrv2, _ := newFakeGitHubForBOOP526(t, "9999999999999999", "main", "human commit", "alice")
	endpoints2, _ := boopgithub.FromBase(ghSrv2.URL)
	priv2, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	h.ghClient = boopgithub.NewManager(boopgithub.AppConfig{
		AppID:      1,
		PrivateKey: priv2,
		Endpoints:  endpoints2,
	})
	humanPayload := []byte(`{
		"action": "synchronize",
		"number": 42,
		"installation": {"id": 12345},
		"sender": {"login": "alice"},
		"repository": {"name": "widgets", "owner": {"login": "acme"}, "default_branch": "main"},
		"pull_request": {
			"number": 42,
			"title": "Add widget",
			"state": "open",
			"user": {"login": "alice", "id": 1001},
			"head": {"sha": "9999999999999999"},
			"base": {"ref": "main", "sha": "0000000000000000"}
		}
	}`)
	req2 := httptest.NewRequest(http.MethodPost, "/webhook/acme", bytes.NewReader(humanPayload))
	req2.SetPathValue("slug", "acme")
	req2.Header.Set("X-GitHub-Event", "pull_request")
	req2.Header.Set("X-GitHub-Delivery", "deliv-sync-human")
	req2.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", humanPayload))
	rec2 := httptest.NewRecorder()
	h.HandleTenantWebhook(rec2, req2)

	if rec2.Code != http.StatusAccepted {
		t.Fatalf("human sync status = %d, want 202", rec2.Code)
	}
	pending, err := st.GetPendingReview(ctx, "acme", "widgets", 42)
	if err != nil {
		t.Fatalf("expected coalesced pr_pending_reviews row while review is queued: %v", err)
	}
	if pending.HeadSHA != "9999999999999999" {
		t.Errorf("pending.HeadSHA = %q, want 9999999999999999", pending.HeadSHA)
	}
}

func TestBOOP526_EnqueueFailureRollsBackQueuedRun(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBOOP526Tenant(t, st, "acme", 12345)
	kube := kubefake.NewSimpleClientset()
	ghSrv, _ := newFakeGitHubForBOOP526(t, "aaaaaaa1111111", "main", "msg", "alice")
	h, enq := newBOOP526Handler(t, st, kube, ghSrv)
	enq.failErr = errors.New("dbos unavailable")

	payload := []byte(`{
		"action": "opened",
		"number": 42,
		"installation": {"id": 12345},
		"repository": {"name": "widgets", "owner": {"login": "acme"}, "default_branch": "main"},
		"pull_request": {
			"number": 42,
			"title": "Rollback test",
			"state": "open",
			"user": {"login": "alice", "id": 1001},
			"head": {"sha": "aaaaaaa1111111"},
			"base": {"ref": "main", "sha": "0000000000000000"}
		}
	}`)
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", bytes.NewReader(payload))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", "pull_request")
	req.Header.Set("X-GitHub-Delivery", "deliv-rollback-1")
	req.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", payload))
	rec := httptest.NewRecorder()
	h.HandleTenantWebhook(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500 on enqueue failure", rec.Code)
	}
	wantID := reviewJobName("acme", "acme", "widgets", 42, "aaaaaaa1111111", 0)
	if _, err := st.GetRun(ctx, wantID); !errors.Is(err, store.ErrUnknownRun) {
		t.Fatalf("expected queued run %s to be rolled back on enqueue failure, got err=%v", wantID, err)
	}
	assertNoJobsCreated(t, kube)
}

func TestBOOP526_CoalescingDispatcherEnqueuesWithoutDeletingPendingRow(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBOOP526Tenant(t, st, "acme", 12345)
	kube := kubefake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)

	priorID := reviewJobName("acme", "acme", "widgets", 42, "1111111", 0)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             priorID,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "widgets",
		PRNumber:       42,
		CommitSHA:      "1111111",
		BaseRef:        "main",
		ReviewNumber:   1,
		InstallationID: 12345,
		Status:         store.StatusSucceeded,
		StartedAt:      time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed prior run: %v", err)
	}
	if err := st.UpsertPendingReview(ctx, store.PendingReview{
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "widgets",
		PRNumber:       42,
		HeadSHA:        "2222222",
		BaseRef:        "main",
		InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending review: %v", err)
	}

	dispatched := h.dispatchPendingReview(ctx, priorID)
	if !dispatched {
		t.Fatalf("dispatchPendingReview = false, want true")
	}
	if enq.len() != 1 {
		t.Fatalf("enqueued = %d, want 1", enq.len())
	}
	assertNoJobsCreated(t, kube)

	// Exit criterion: pr_pending_reviews row MUST remain intact; workflow.Runner.reconcile owns its delete.
	pending, err := st.GetPendingReview(ctx, "acme", "widgets", 42)
	if err != nil {
		t.Fatalf("expected pr_pending_reviews row to survive enqueue under BOOP_ORCHESTRATOR_DBOS=1, got err=%v", err)
	}
	if pending.HeadSHA != "2222222" {
		t.Errorf("pending.HeadSHA = %q, want 2222222", pending.HeadSHA)
	}

	nextID := enq.last().Intent.JobName()
	nextRun, err := st.GetRun(ctx, nextID)
	if err != nil {
		t.Fatalf("GetRun(%s): %v", nextID, err)
	}
	if nextRun.Status != store.StatusQueued || nextRun.WorkflowID != enq.last().WorkflowID || nextRun.EnqueuedAt == nil {
		t.Errorf("queued run = %+v, want status=queued with workflow_id and enqueued_at", nextRun)
	}
}

func TestBOOP526_OnDemandReviewReturnsRunIDAndWorkflowID(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBOOP526Tenant(t, st, "acme", 12345)
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID:     "acme",
		UserID:      5001,
		GitHubLogin:  "alice",
		Role:         store.RoleMember,
	}); err != nil {
		t.Fatalf("seed membership: %v", err)
	}
	kube := kubefake.NewSimpleClientset()
	ghSrv, _ := newFakeGitHubForBOOP526(t, "deadbeef1234", "main", "msg", "alice")
	h, enq := newBOOP526Handler(t, st, kube, ghSrv)

	sessions, err := auth.NewSessionManager("test-session-secret-32-bytes-long")
	if err != nil {
		t.Fatalf("NewSessionManager: %v", err)
	}
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth.NewHandler: %v", err)
	}
	tok, err := sessions.Mint("acme", 5001, store.RoleMember)
	if err != nil {
		t.Fatalf("Mint session: %v", err)
	}
	endpoint := authH.RequireSession(h.TenantOnDemandReview)

	doPost := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/tenants/acme/prs/acme/widgets/42/review", nil)
		req.SetPathValue("id", "acme")
		req.SetPathValue("owner", "acme")
		req.SetPathValue("repo", "widgets")
		req.SetPathValue("number", "42")
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
		rec := httptest.NewRecorder()
		endpoint(rec, req)
		return rec
	}

	rec := doPost()
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202 (body=%s)", rec.Code, rec.Body.String())
	}
	var resp onDemandReviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if enq.len() != 1 {
		t.Fatalf("enqueued = %d, want 1", enq.len())
	}
	wantRunID := enq.last().Intent.JobName()
	wantWFID := enq.last().Intent.WorkflowID()
	if resp.RunID != wantRunID {
		t.Errorf("run_id = %q, want %q", resp.RunID, wantRunID)
	}
	if resp.WorkflowID != wantWFID {
		t.Errorf("workflow_id = %q, want %q", resp.WorkflowID, wantWFID)
	}
	assertNoJobsCreated(t, kube)

	// Second click while queued must return 409 Conflict without enqueueing a second workflow.
	rec2 := doPost()
	if rec2.Code != http.StatusConflict {
		t.Fatalf("second click status = %d, want 409 (body=%s)", rec2.Code, rec2.Body.String())
	}
	if enq.len() != 1 {
		t.Errorf("second click enqueued a second workflow: calls=%d", enq.len())
	}
}

func TestBOOP526_RerunEnqueuesPreservingPriorMetadataAndRollsBackOnFailure(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBOOP526Tenant(t, st, "acme", 12345)
	kube := kubefake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)
	h.cfg.ModelRoutingJSON = `[{"max_lines":100,"model":"fast-model"}]`

	if _, err := st.UpsertPR(ctx, store.PR{
		TenantID:          "acme",
		Owner:             "acme",
		Repo:              "widgets",
		PRNumber:          42,
		HeadSHA:           "abc1234",
		Title:             "Stacked PR",
		State:             store.PRStateOpen,
		TriggeredByUserID: 7777,
		TriggeredByLogin:  "carol",
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	stackVec := `{"root_base_sha":"root000","ancestors":[{"pr":41,"head_sha":"anc111"}]}`
	priorID := reviewJobName("acme", "acme", "widgets", 42, "abc1234", 0)
	prior, err := st.UpsertRun(ctx, store.Run{
		ID:             priorID,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "widgets",
		PRNumber:       42,
		CommitSHA:      "abc1234",
		BaseRef:        "stack-base",
		ReviewNumber:   1,
		InstallationID: 12345,
		Status:         store.StatusFailed,
		StartedAt:      time.Now().UTC(),
		Facet:          store.ProfileReview,
		StackVector:    stackVec,
	})
	if err != nil {
		t.Fatalf("seed prior run: %v", err)
	}

	target := RerunTarget{Scope: "review", Stage: "experts"}
	newID, err := h.CreateRerunJob(ctx, prior, "operator retry", target)
	if err != nil {
		t.Fatalf("CreateRerunJob: %v", err)
	}
	if enq.len() != 1 {
		t.Fatalf("enqueued = %d, want 1", enq.len())
	}
	assertNoJobsCreated(t, kube)

	got := enq.last().Intent
	if got.CohortUserID != 7777 {
		t.Errorf("CohortUserID = %d, want 7777", got.CohortUserID)
	}
	if got.RetriggerScope != "review" || got.RetriggerStage != "experts" {
		t.Errorf("retrigger = (%q, %q), want (review, experts)", got.RetriggerScope, got.RetriggerStage)
	}
	if got.ModelRoutingJSON != h.cfg.ModelRoutingJSON {
		t.Errorf("ModelRoutingJSON = %q, want %q", got.ModelRoutingJSON, h.cfg.ModelRoutingJSON)
	}
	if got.ReviewMaxDepth != reviewMaxDepthForPlan("team") {
		t.Errorf("ReviewMaxDepth = %q, want %q", got.ReviewMaxDepth, reviewMaxDepthForPlan("team"))
	}
	if got.StackVectorJSON != stackVec {
		t.Errorf("StackVectorJSON = %q, want %q", got.StackVectorJSON, stackVec)
	}
	if !got.LineageRerun || got.ParentRunID != priorID {
		t.Errorf("lineage = (%v, %q), want (true, %q)", got.LineageRerun, got.ParentRunID, priorID)
	}

	// Verify queued run row & superseded pointer on prior.
	newRun, err := st.GetRun(ctx, newID)
	if err != nil {
		t.Fatalf("GetRun(%s): %v", newID, err)
	}
	if newRun.Status != store.StatusQueued || newRun.WorkflowID != enq.last().WorkflowID || newRun.EnqueuedAt == nil {
		t.Errorf("newRun = %+v, want queued with workflow_id and enqueued_at", newRun)
	}
	if newRun.StackVector != stackVec {
		t.Errorf("newRun.StackVector = %q, want %q", newRun.StackVector, stackVec)
	}
	updatedPrior, err := st.GetRun(ctx, priorID)
	if err != nil {
		t.Fatalf("GetRun(prior): %v", err)
	}
	if updatedPrior.SupersededByID != newID {
		t.Errorf("prior.SupersededByID = %q, want %q", updatedPrior.SupersededByID, newID)
	}

	// Now verify rollback when enqueue fails on a second rerun of a fresh terminal run.
	prior2ID := reviewJobName("acme", "acme", "widgets", 43, "def5678", 0)
	prior2, err := st.UpsertRun(ctx, store.Run{
		ID:             prior2ID,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "widgets",
		PRNumber:       43,
		CommitSHA:      "def5678",
		BaseRef:        "main",
		ReviewNumber:   1,
		InstallationID: 12345,
		Status:         store.StatusFailed,
		StartedAt:      time.Now().UTC(),
	})
	if err != nil {
		t.Fatalf("seed prior2: %v", err)
	}
	enq.failErr = errors.New("dbos down")
	failedID, err := h.CreateRerunJob(ctx, prior2, "retry fail", RerunTarget{})
	if err == nil {
		t.Fatalf("expected error on enqueue failure")
	}
	if _, gerr := st.GetRun(ctx, failedID); !errors.Is(gerr, store.ErrUnknownRun) {
		t.Errorf("expected rolled-back rerun %s to be deleted, got err=%v", failedID, gerr)
	}
	prior2After, err := st.GetRun(ctx, prior2ID)
	if err != nil {
		t.Fatalf("GetRun(prior2): %v", err)
	}
	if prior2After.SupersededByID != "" {
		t.Errorf("expected prior2.SupersededByID to be cleared on rollback, got %q", prior2After.SupersededByID)
	}
}

func TestBOOP526_PredicateGatesRunSynchronouslyBeforeEnqueue(t *testing.T) {
	ctx := context.Background()

	t.Run("tenant_paused", func(t *testing.T) {
		st := openTestStore(t)
		seedBOOP526Tenant(t, st, "acme", 12345)
		if err := st.PauseTenant(ctx, "acme", true); err != nil {
			t.Fatalf("pause tenant: %v", err)
		}
		h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)
		res, err := h.submitJobCore(ctx, submitJobArgs{
			delivery: "d-pause", owner: "acme", repo: "widgets", number: 1,
			headSHA: "aaaaaaa", baseRef: "main", installationID: 12345, verifiedTenantID: "acme",
		})
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if res.Outcome != outcomeRateLimited || res.ResetReason != "tenant_paused" {
			t.Fatalf("got (%v, %q), want (rateLimited, tenant_paused)", res.Outcome, res.ResetReason)
		}
		if enq.len() != 0 {
			t.Fatalf("expected 0 enqueues, got %d", enq.len())
		}
	})

	t.Run("repo_not_allowed", func(t *testing.T) {
		st := openTestStore(t)
		seedBOOP526Tenant(t, st, "acme", 12345)
		if _, err := st.PatchTenantConfigField(ctx, "acme", store.FieldAllowedRepos, json.RawMessage(`["acme/only-this"]`), "test", ""); err != nil {
			t.Fatalf("set allowed_repos: %v", err)
		}
		h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)
		res, err := h.submitJobCore(ctx, submitJobArgs{
			delivery: "d-allow", owner: "acme", repo: "other", number: 1,
			headSHA: "aaaaaaa", baseRef: "main", installationID: 12345, verifiedTenantID: "acme",
		})
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if res.Outcome != outcomeRefused || res.ResetReason != "repo_not_allowed" {
			t.Fatalf("got (%v, %q), want (refused, repo_not_allowed)", res.Outcome, res.ResetReason)
		}
		if enq.len() != 0 {
			t.Fatalf("expected 0 enqueues, got %d", enq.len())
		}
	})

	t.Run("skip_review_label", func(t *testing.T) {
		st := openTestStore(t)
		seedBOOP526Tenant(t, st, "acme", 12345)
		h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)
		res, err := h.submitJobCore(ctx, submitJobArgs{
			delivery: "d-skip", owner: "acme", repo: "widgets", number: 1,
			headSHA: "aaaaaaa", baseRef: "main", installationID: 12345, verifiedTenantID: "acme",
			labels: []string{skipReviewLabel},
		})
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if res.Outcome != outcomeRefused || res.ResetReason != "skip_review_label" {
			t.Fatalf("got (%v, %q), want (refused, skip_review_label)", res.Outcome, res.ResetReason)
		}
		if enq.len() != 0 {
			t.Fatalf("expected 0 enqueues, got %d", enq.len())
		}
	})

	t.Run("monthly_budget", func(t *testing.T) {
		st := openTestStore(t)
		seedBOOP526Tenant(t, st, "acme", 12345)
		if _, err := st.PatchTenantConfigField(ctx, "acme", store.FieldBudget, json.RawMessage(`{"monthly_usd_cap":1.0,"on_cap_behavior":"pause"}`), "test", ""); err != nil {
			t.Fatalf("set budget: %v", err)
		}
		priorID := reviewJobName("acme", "acme", "widgets", 99, "9999999", 0)
		if _, err := st.UpsertRun(ctx, store.Run{
			ID: priorID, TenantID: "acme", Owner: "acme", Repo: "widgets", PRNumber: 99,
			CommitSHA: "9999999", BaseRef: "main", ReviewNumber: 1, InstallationID: 12345,
			Status: store.StatusSucceeded, StartedAt: time.Now().UTC(),
		}); err != nil {
			t.Fatalf("seed run: %v", err)
		}
		if err := st.RecordTelemetry(ctx, store.Telemetry{
			RunID: priorID, Model: "test-model", CostUSD: 5.0,
		}); err != nil {
			t.Fatalf("seed telemetry: %v", err)
		}
		h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)
		res, err := h.submitJobCore(ctx, submitJobArgs{
			delivery: "d-budget", owner: "acme", repo: "widgets", number: 1,
			headSHA: "aaaaaaa", baseRef: "main", installationID: 12345, verifiedTenantID: "acme",
		})
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if res.Outcome != outcomeRateLimited {
			t.Fatalf("got (%v, %q), want rateLimited", res.Outcome, res.ResetReason)
		}
		if enq.len() != 0 {
			t.Fatalf("expected 0 enqueues, got %d", enq.len())
		}
	})

	t.Run("empty_skill_set", func(t *testing.T) {
		st := openTestStore(t)
		seedBOOP526Tenant(t, st, "acme", 12345)
		if err := st.SeedSkills(ctx, []store.SkillSeedEntry{{
			Name: "security", DisplayName: "Security", Bucket: "core", Effort: 1,
		}}); err != nil {
			t.Fatalf("seed skill: %v", err)
		}
		if _, err := st.PatchTenantConfigField(ctx, "acme", store.FieldDefaultSkillSet, json.RawMessage(`["nonexistent-skill"]`), "test", ""); err != nil {
			t.Fatalf("set empty skill allowlist: %v", err)
		}
		h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)
		rec := httptest.NewRecorder()
		created, err := h.submitJob(ctx, rec, submitJobArgs{
			delivery: "d-skills", owner: "acme", repo: "widgets", number: 1,
			headSHA: "aaaaaaa", baseRef: "main", installationID: 12345, verifiedTenantID: "acme",
		})
		if err != nil || created {
			t.Fatalf("got (created=%v, err=%v), want (false, nil) with 422 response", created, err)
		}
		if rec.Code != http.StatusUnprocessableEntity {
			t.Fatalf("status = %d, want 422 (body=%s)", rec.Code, rec.Body.String())
		}
		if enq.len() != 0 {
			t.Fatalf("expected 0 enqueues, got %d", enq.len())
		}
	})
}

func TestBOOP526_WorkflowIDFormat(t *testing.T) {
	in := ReviewIntent{
		TenantID: "acme", Owner: "acme", Repo: "widgets", PRNumber: 7,
		HeadSHA: "aaaaaaa", BaseRef: "main", Profile: store.ProfileReview,
	}
	want := fmt.Sprintf("review:%s", in.JobName())
	if got := in.WorkflowID(); got != want {
		t.Errorf("WorkflowID() = %q, want %q", got, want)
	}
}

func TestBOOP526_AdminRerunMapsGateRefusalsUnderDBOS(t *testing.T) {
	ctx := context.Background()

	seedFailedRun := func(t *testing.T, st *store.Store) string {
		t.Helper()
		id := reviewJobName("acme", "acme", "widgets", 42, "abc1234", 0)
		if _, err := st.UpsertRun(ctx, store.Run{
			ID:             id,
			TenantID:       "acme",
			Owner:          "acme",
			Repo:           "widgets",
			PRNumber:       42,
			CommitSHA:      "abc1234",
			BaseRef:        "main",
			ReviewNumber:   1,
			InstallationID: 12345,
			Status:         store.StatusFailed,
			StartedAt:      time.Now().UTC(),
		}); err != nil {
			t.Fatalf("seed prior run: %v", err)
		}
		return id
	}

	callAdminRerun := func(h *Handler, runID string) *httptest.ResponseRecorder {
		body := bytes.NewBufferString(`{"confirm":true,"reason":"retry"}`)
		req := httptest.NewRequest(http.MethodPost, "/api/admin/runs/"+runID+"/rerun", body)
		req.SetPathValue("id", runID)
		rec := httptest.NewRecorder()
		h.AdminRerun(rec, req)
		return rec
	}

	t.Run("paused_tenant_returns_409", func(t *testing.T) {
		st := openTestStore(t)
		seedBOOP526Tenant(t, st, "acme", 12345)
		priorID := seedFailedRun(t, st)
		if err := st.PauseTenant(ctx, "acme", true); err != nil {
			t.Fatalf("pause tenant: %v", err)
		}
		h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)

		rec := callAdminRerun(h, priorID)
		if rec.Code != http.StatusConflict {
			t.Fatalf("status = %d, want 409 (body=%s)", rec.Code, rec.Body.String())
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode body: %v", err)
		}
		if body["reason"] != "tenant_paused" {
			t.Errorf("reason = %q, want tenant_paused", body["reason"])
		}
		if enq.len() != 0 {
			t.Errorf("expected 0 enqueues, got %d", enq.len())
		}
	})

	t.Run("over_budget_tenant_returns_429", func(t *testing.T) {
		st := openTestStore(t)
		seedBOOP526Tenant(t, st, "acme", 12345)
		priorID := seedFailedRun(t, st)
		if _, err := st.PatchTenantConfigField(ctx, "acme", store.FieldBudget, json.RawMessage(`{"monthly_usd_cap":1.0,"on_cap_behavior":"pause"}`), "test", ""); err != nil {
			t.Fatalf("set budget: %v", err)
		}
		if err := st.RecordTelemetry(ctx, store.Telemetry{
			RunID: priorID, Model: "test-model", CostUSD: 5.0,
		}); err != nil {
			t.Fatalf("seed telemetry: %v", err)
		}
		h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)

		rec := callAdminRerun(h, priorID)
		if rec.Code != http.StatusTooManyRequests {
			t.Fatalf("status = %d, want 429 (body=%s)", rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Retry-After") == "" {
			t.Errorf("expected Retry-After header on 429")
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode body: %v", err)
		}
		if body["reason"] != "monthly_budget" {
			t.Errorf("reason = %q, want monthly_budget", body["reason"])
		}
		if enq.len() != 0 {
			t.Errorf("expected 0 enqueues, got %d", enq.len())
		}
	})

	t.Run("empty_skill_set_returns_422", func(t *testing.T) {
		st := openTestStore(t)
		seedBOOP526Tenant(t, st, "acme", 12345)
		priorID := seedFailedRun(t, st)
		if err := st.SeedSkills(ctx, []store.SkillSeedEntry{{
			Name: "security", DisplayName: "Security", Bucket: "core", Effort: 1,
		}}); err != nil {
			t.Fatalf("seed skill: %v", err)
		}
		if _, err := st.PatchTenantConfigField(ctx, "acme", store.FieldDefaultSkillSet, json.RawMessage(`["nonexistent-skill"]`), "test", ""); err != nil {
			t.Fatalf("set empty skill allowlist: %v", err)
		}
		h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)

		rec := callAdminRerun(h, priorID)
		if rec.Code != http.StatusUnprocessableEntity {
			t.Fatalf("status = %d, want 422 (body=%s)", rec.Code, rec.Body.String())
		}
		if enq.len() != 0 {
			t.Errorf("expected 0 enqueues, got %d", enq.len())
		}
	})
}
