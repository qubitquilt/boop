package webhook

// BOOP-394: the cancel endpoint end to end through the same
// middleware composition main.go wires. The happy path deletes
// the Job through the injectable K8s client (fake clientset),
// records the cancel request, and lands the run.cancel audit
// row with the admin sub + reason; the reconciler's transition
// is the store test's job. Terminal runs are 409 with the
// fresh status; the confirm/reason discipline is 400.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newRunCancelFixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-live-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1,
		CommitSHA: "aaaaaaa", Status: store.StatusRunning, StartedAt: now, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed running: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-done-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 2,
		CommitSHA: "bbbbbbb", Status: store.StatusSucceeded, StartedAt: now, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed done: %v", err)
	}

	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret", TargetNamespace: "dev-tools"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kube:   fake.NewSimpleClientset(),
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/admin/runs/{id}/cancel", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminCancelRun)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func TestAdminCancelRun(t *testing.T) {
	srv, st := newRunCancelFixture(t)
	pa := adminRunsFixtureToken(t)

	// Anonymous → 401; member → 403.
	code, _ := adminAPIPost(t, srv, "", "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{}`)
	if code != http.StatusUnauthorized {
		t.Errorf("anonymous status = %d, want 401", code)
	}
	code, _ = adminAPIPost(t, srv, memberRunsFixtureToken(t), "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"x"}`)
	if code != http.StatusForbidden {
		t.Errorf("member status = %d, want 403", code)
	}

	// confirm/reason discipline.
	code, _ = adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":false,"reason":"x"}`)
	if code != http.StatusBadRequest {
		t.Errorf("no-confirm status = %d, want 400", code)
	}
	code, _ = adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"  "}`)
	if code != http.StatusBadRequest {
		t.Errorf("no-reason status = %d, want 400", code)
	}

	// Unknown run → 404.
	code, _ = adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-nope-zzzzzzz/cancel", `{"confirm":true,"reason":"x"}`)
	if code != http.StatusNotFound {
		t.Errorf("unknown status = %d, want 404", code)
	}

	// Terminal run → 409 with the current status.
	code, body := adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-done-bbbbbbb/cancel", `{"confirm":true,"reason":"x"}`)
	if code != http.StatusConflict {
		t.Fatalf("terminal status = %d, want 409; body=%s", code, body)
	}
	var conflict struct {
		Reason string `json:"reason"`
		Status string `json:"status"`
	}
	if err := json.Unmarshal([]byte(body), &conflict); err != nil || conflict.Reason != "run_already_terminal" || conflict.Status != "succeeded" {
		t.Errorf("conflict body = %s", body)
	}

	// Happy path → 202, cancel request recorded, audit row
	// landed with the admin sub + reason. Status stays
	// running until the reconciler's tick.
	code, body = adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"runaway repo size"}`)
	if code != http.StatusAccepted {
		t.Fatalf("happy status = %d, want 202; body=%s", code, body)
	}
	// The 202 body carries exactly {run_id, requested_by} —
	// the constant `note` the first draft added is gone (the
	// review flagged it as a value that never changes), and
	// requested_by is snake_case like every neighbor.
	var accepted map[string]string
	if err := json.Unmarshal([]byte(body), &accepted); err != nil {
		t.Fatalf("decode 202: %v", err)
	}
	if len(accepted) != 2 || accepted["run_id"] != "boop-acme-live-aaaaaaa" || accepted["requested_by"] != "github:9090" {
		t.Errorf("202 body = %s, want exactly {run_id, requested_by: github:9090}", body)
	}
	r, err := st.GetRun(context.Background(), "boop-acme-live-aaaaaaa")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if r.Status != store.StatusRunning {
		t.Errorf("status = %q, want running (the reconciler owns the transition)", r.Status)
	}
	events, err := st.ListAuditEvents(context.Background(), 200)
	if err != nil {
		t.Fatalf("list audit: %v", err)
	}
	found := false
	for _, ev := range events {
		if ev.Action == "run.cancel" && ev.Actor == "github:9090" && ev.TargetID == "boop-acme-live-aaaaaaa" {
			var details map[string]any
			if json.Unmarshal([]byte(ev.Details), &details) == nil && details["reason"] == "runaway repo size" {
				found = true
			}
		}
	}
	if !found {
		t.Errorf("run.cancel audit row with the admin sub + reason not found")
	}
}

// TestReconcileRunLifecycleOnce_CancelTransition drives the
// reconciler's store-side half directly: the cancel-requested
// run transitions to `canceled` (never failed — the deleted
// Job's pod is gone and the failure-class backfill must not
// label it a failure), and the un-requested orphan past the
// grace still lands as failed.
func TestReconcileRunLifecycleOnce_CancelTransition(t *testing.T) {
	srv, st := newRunCancelFixture(t)
	_ = srv
	ctx := context.Background()
	now := time.Now().UTC()
	old := now.Add(-2 * time.Hour)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-orph-ccccccc", Owner: "acme", Repo: "boop", PRNumber: 3,
		CommitSHA: "ccccccc", Status: store.StatusRunning, StartedAt: old, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed orphan: %v", err)
	}
	if _, err := st.RequestRunCancel(ctx, "boop-acme-live-aaaaaaa", "github:9090"); err != nil {
		t.Fatalf("request cancel: %v", err)
	}

	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret", TargetNamespace: "dev-tools"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kube:   fake.NewSimpleClientset(),
	}
	wh.reconcileRunLifecycleOnce(ctx)

	live, err := st.GetRun(ctx, "boop-acme-live-aaaaaaa")
	if err != nil {
		t.Fatalf("get canceled: %v", err)
	}
	if live.Status != store.StatusCanceled {
		t.Errorf("canceled run status = %q, want canceled", live.Status)
	}
	if live.FailureClass != "" {
		t.Errorf("failure_class = %q, want empty (a cancel is not a failure)", live.FailureClass)
	}
	orph, err := st.GetRun(ctx, "boop-acme-orph-ccccccc")
	if err != nil {
		t.Fatalf("get orphan: %v", err)
	}
	if orph.Status != store.StatusFailed {
		t.Errorf("orphan status = %q, want failed", orph.Status)
	}
}
