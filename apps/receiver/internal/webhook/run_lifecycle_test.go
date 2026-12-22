package webhook

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

func TestBuildRunLifecycle_QueuedRun(t *testing.T) {
	t0 := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	enqueued := t0.Add(2 * time.Second)
	run := store.Run{
		ID:         "boop-acme-boop-1-q1",
		TenantID:   "acme",
		Owner:      "acme",
		Repo:       "boop",
		PRNumber:   1,
		CommitSHA:  "abc1234",
		Reason:     "pull_request.opened",
		Status:     store.StatusQueued,
		WorkflowID: "wf-123",
		CreatedAt:  t0,
		EnqueuedAt: &enqueued,
	}

	resp := buildAdminRunLifecycle(run, nil, nil)
	if resp.RunId != run.ID || resp.Status != openapi.RunStatus("queued") {
		t.Fatalf("unexpected header: run_id=%q status=%q", resp.RunId, resp.Status)
	}
	wantKeys := []string{"received", "routed", "enqueued"}
	if len(resp.Waypoints) != len(wantKeys) {
		t.Fatalf("waypoints = %d, want %d: %+v", len(resp.Waypoints), len(wantKeys), resp.Waypoints)
	}
	for i, key := range wantKeys {
		if resp.Waypoints[i].Key != key {
			t.Errorf("waypoint[%d].key = %q, want %q", i, resp.Waypoints[i].Key, key)
		}
	}
	if resp.Waypoints[len(resp.Waypoints)-1].State != openapi.RunLifecycleWaypointState("current") {
		t.Errorf("enqueued state = %q, want current", resp.Waypoints[len(resp.Waypoints)-1].State)
	}
}

func TestBuildRunLifecycle_RunningWithWebhookAndStages(t *testing.T) {
	t0 := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	enqueued := t0.Add(2 * time.Second)
	jobSub := t0.Add(3 * time.Second)
	started := t0.Add(5 * time.Second)
	hb := t0.Add(25 * time.Second)
	dur := int64(150)

	ev := &store.WebhookEvent{
		ID:             "deliv-42",
		EventType:      "pull_request",
		TenantID:       "acme",
		InstallationID: 99,
		HMACOutcome:    store.WebhookHMACVerified,
		Outcome:        store.WebhookEventCompleted,
		ReceivedAt:     t0,
	}
	stages := []store.RunStage{
		{Stage: "hmac_verify", Status: "passed", StartedAt: t0.Add(10 * time.Millisecond)},
		{Stage: "dedup", Status: "passed", StartedAt: t0.Add(50 * time.Millisecond), DurationMS: &dur},
		{Stage: "job_submit", Status: "passed", StartedAt: jobSub, Meta: `{"job":"boop-acme-boop-1-r1"}`},
		{Stage: "clone", Status: "running", StartedAt: started},
	}
	run := store.Run{
		ID:              "boop-acme-boop-1-r1",
		TenantID:        "acme",
		Owner:           "acme",
		Repo:            "boop",
		PRNumber:        1,
		CommitSHA:       "def5678",
		Reason:          "pull_request.synchronize",
		Status:          store.StatusRunning,
		CreatedAt:       t0.Add(1 * time.Second),
		EnqueuedAt:      &enqueued,
		StartedAt:       started,
		LastHeartbeatAt: &hb,
	}

	adminResp := buildAdminRunLifecycle(run, stages, ev)
	wantKeys := []string{"received", "routed", "enqueued", "job_submitted", "running"}
	if len(adminResp.Waypoints) != len(wantKeys) {
		t.Fatalf("waypoints = %d, want %d", len(adminResp.Waypoints), len(wantKeys))
	}
	for i, key := range wantKeys {
		if adminResp.Waypoints[i].Key != key {
			t.Errorf("waypoint[%d].key = %q, want %q", i, adminResp.Waypoints[i].Key, key)
		}
		if i > 0 && adminResp.Waypoints[i-1].At != nil && adminResp.Waypoints[i].At != nil {
			if adminResp.Waypoints[i].At.Before(*adminResp.Waypoints[i-1].At) {
				t.Errorf("waypoints not chronological at index %d: %v < %v", i, adminResp.Waypoints[i].At, adminResp.Waypoints[i-1].At)
			}
		}
	}
	// Received carries webhook delivery_id in admin payload.
	if adminResp.Waypoints[0].Payload == nil || (*adminResp.Waypoints[0].Payload)["delivery_id"] != "deliv-42" {
		t.Fatalf("received payload missing delivery_id: %+v", adminResp.Waypoints[0].Payload)
	}
	// Running is current.
	if adminResp.Waypoints[4].State != openapi.RunLifecycleWaypointState("current") {
		t.Errorf("running state = %q, want current", adminResp.Waypoints[4].State)
	}

	// Tenant projection must strip all payloads.
	tenantResp := tenantRunLifecycle(adminResp)
	raw, err := json.Marshal(tenantResp)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), `"payload"`) || strings.Contains(string(raw), "deliv-42") {
		t.Fatalf("tenant lifecycle leaked admin payload: %s", string(raw))
	}
}

func TestBuildRunLifecycle_TerminalAndParkedStates(t *testing.T) {
	t0 := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	started := t0.Add(3 * time.Second)
	ended := t0.Add(63 * time.Second)
	dur := int64(60000)

	t.Run("parked", func(t *testing.T) {
		run := store.Run{
			ID: "r-parked", Status: store.StatusParked, WorkflowID: "wf-park",
			CreatedAt: t0, StartedAt: started, UpdatedAt: ended,
		}
		resp := buildAdminRunLifecycle(run, nil, nil)
		last := resp.Waypoints[len(resp.Waypoints)-1]
		if last.Key != "parked" || last.State != openapi.RunLifecycleWaypointState("current") {
			t.Fatalf("last = %+v, want parked/current", last)
		}
	})

	t.Run("succeeded", func(t *testing.T) {
		run := store.Run{
			ID: "r-ok", Status: store.StatusSucceeded,
			CreatedAt: t0, StartedAt: started, EndedAt: &ended, DurationMS: &dur,
		}
		resp := buildAdminRunLifecycle(run, nil, nil)
		last := resp.Waypoints[len(resp.Waypoints)-1]
		if last.Key != "completed" || last.State != openapi.RunLifecycleWaypointState("completed") {
			t.Fatalf("last = %+v, want completed/completed", last)
		}
	})

	t.Run("failed", func(t *testing.T) {
		run := store.Run{
			ID: "r-fail", Status: store.StatusFailed,
			FailureClass: "oom", Error: "exit 137",
			CreatedAt: t0, StartedAt: started, EndedAt: &ended,
		}
		resp := buildAdminRunLifecycle(run, nil, nil)
		last := resp.Waypoints[len(resp.Waypoints)-1]
		if last.Key != "failed" || last.State != openapi.RunLifecycleWaypointState("failed") {
			t.Fatalf("last = %+v, want failed/failed", last)
		}
		if last.Payload == nil || (*last.Payload)["failure_class"] != "oom" {
			t.Fatalf("failed payload missing failure_class: %+v", last.Payload)
		}
	})

	t.Run("canceled", func(t *testing.T) {
		run := store.Run{
			ID: "r-cancel", Status: store.StatusCanceled,
			CancelRequestedBy: "alice", CancelRequestedAt: &ended,
			CreatedAt: t0, StartedAt: started, EndedAt: &ended,
		}
		resp := buildAdminRunLifecycle(run, nil, nil)
		last := resp.Waypoints[len(resp.Waypoints)-1]
		if last.Key != "canceled" || last.State != openapi.RunLifecycleWaypointState("canceled") {
			t.Fatalf("last = %+v, want canceled/canceled", last)
		}
		if last.Payload == nil || (*last.Payload)["cancel_requested_by"] != "alice" {
			t.Fatalf("canceled payload missing cancel_requested_by: %+v", last.Payload)
		}
	})
}

func TestRunLifecycleStoreDisabledAndBadRequest(t *testing.T) {
	h := &Handler{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}

	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/api/admin/runs/r1/lifecycle", nil)
	r.SetPathValue("id", "r1")
	h.AdminRunLifecycle(w, r)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("nil store admin status = %d, want 503", w.Code)
	}

	w = httptest.NewRecorder()
	r = httptest.NewRequest(http.MethodGet, "/api/tenants//runs/r1/lifecycle", nil)
	r.SetPathValue("runID", "r1")
	h.TenantRunLifecycle(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("missing tenant id status = %d, want 400", w.Code)
	}
}

func TestRunLifecycleHTTPAuthAndIsolation(t *testing.T) {
	srv, st := newTenantAPIFixture(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-1-aaaaaaa"

	prNum := 1
	if _, _, err := st.ClaimWebhookEvent(ctx, store.WebhookEvent{
		ID:             "deliv-lifecycle-1",
		EventType:      "pull_request",
		TenantID:       "acme",
		InstallationID: 1,
		SubjectType:    "pull_request",
		SubjectRef:     "1",
		PRNumber:       &prNum,
		HeadSHA:        "aaaaaaa",
		HMACOutcome:    store.WebhookHMACVerified,
		Outcome:        store.WebhookEventCompleted,
		ReceivedAt:     time.Now().UTC().Add(-2 * time.Hour),
	}); err != nil {
		t.Fatalf("seed webhook event: %v", err)
	}
	if _, err := st.UpsertRunStage(ctx, store.RunStage{
		RunID:     runID,
		Stage:     "job_submit",
		Status:    "passed",
		StartedAt: time.Now().UTC().Add(-90 * time.Minute),
		Meta:      `{"job":"boop-acme-boop-1-aaaaaaa"}`,
	}); err != nil {
		t.Fatalf("seed stage: %v", err)
	}

	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatal(err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	member := sessionToken(t, sessions, "acme", 777, store.RoleMember)
	other := sessionToken(t, sessions, "other", 888, store.RoleAdmin)
	admin := sessionToken(t, sessions, "acme", 9090, store.RoleMember)

	tenantPath := "/api/tenants/acme/runs/" + runID + "/lifecycle"
	adminPath := "/api/admin/runs/" + runID + "/lifecycle"

	for _, tc := range []struct {
		name   string
		token  string
		path   string
		status int
	}{
		{"tenant unauth", "", tenantPath, http.StatusUnauthorized},
		{"tenant wrong membership", other, tenantPath, http.StatusForbidden},
		{"tenant cross-tenant run id", member, "/api/tenants/acme/runs/boop-other-repo-1-ccccccc/lifecycle", http.StatusNotFound},
		{"tenant unknown run", member, "/api/tenants/acme/runs/does-not-exist/lifecycle", http.StatusNotFound},
		{"admin unauth", "", adminPath, http.StatusUnauthorized},
		{"admin non-admin", member, adminPath, http.StatusForbidden},
		{"admin unknown run", admin, "/api/admin/runs/does-not-exist/lifecycle", http.StatusNotFound},
		{"admin ok", admin, adminPath, http.StatusOK},
		{"tenant ok", member, tenantPath, http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, body := tenantAPIGet(t, srv, tc.token, tc.path)
			if code != tc.status {
				t.Fatalf("GET %s = %d, want %d: %s", tc.path, code, tc.status, body)
			}
		})
	}

	// Verify admin response includes diagnostic payload with webhook delivery_id.
	code, adminBody := tenantAPIGet(t, srv, admin, adminPath)
	if code != http.StatusOK {
		t.Fatalf("admin GET = %d: %s", code, adminBody)
	}
	var adminResp openapi.AdminRunLifecycleResponse
	if err := json.Unmarshal([]byte(adminBody), &adminResp); err != nil {
		t.Fatalf("decode admin response: %v", err)
	}
	if adminResp.RunId != runID || len(adminResp.Waypoints) == 0 {
		t.Fatalf("unexpected admin lifecycle: %+v", adminResp)
	}
	if !strings.Contains(adminBody, "deliv-lifecycle-1") {
		t.Fatalf("expected admin lifecycle to include linked webhook delivery_id, got: %s", adminBody)
	}

	// Verify tenant response omits admin diagnostic payload.
	code, tenantBody := tenantAPIGet(t, srv, member, tenantPath)
	if code != http.StatusOK {
		t.Fatalf("tenant GET = %d: %s", code, tenantBody)
	}
	if strings.Contains(tenantBody, `"payload"`) || strings.Contains(tenantBody, "deliv-lifecycle-1") {
		t.Fatalf("tenant lifecycle leaked admin diagnostic payload: %s", tenantBody)
	}
	var tenantResp openapi.TenantRunLifecycleResponse
	if err := json.Unmarshal([]byte(tenantBody), &tenantResp); err != nil {
		t.Fatalf("decode tenant response: %v", err)
	}
	if tenantResp.RunId != runID || len(tenantResp.Waypoints) != len(adminResp.Waypoints) {
		t.Fatalf("tenant waypoints = %d, want %d", len(tenantResp.Waypoints), len(adminResp.Waypoints))
	}
}
