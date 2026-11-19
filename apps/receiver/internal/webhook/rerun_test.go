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

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

// newTestHandlerWithStoreAndKube builds a Handler with the
// same shape main.go builds: a fake kube client, a real
// (file-backed) store. Used by the rerun tests so the K8s
// jobbuilder half can be exercised end-to-end.
func newTestHandlerWithStoreAndKube(t *testing.T) *Handler {
	t.Helper()
	s := storetest.Open(t)
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-config",
			Namespace: "dev-tools",
		},
		Data: map[string]string{
			"JOB_IMAGE": "ghcr.io/qubitquilt/boop-runner@sha256:test",
		},
	}
	client := fake.NewSimpleClientset(cm)
	return &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobTokenSecret:  "test-job-token-secret",
			LLMProvider:     "openrouter",
			OpenRouterModel: "test-model",
			// QUB-<identity>: the app identity fields must
			// survive the rerun path's handler.Config →
			// templateVars copy. Pin all three populated so
			// a future refactor that drops one of them from
			// the copy (or from buildJob's env list) trips
			// the buildJobForwardsAppIdentity assertion below.
			OpenRouterHTTPReferer:   "https://qubitquilt.dev/boop",
			OpenRouterAppTitle:      "BoopPr",
			OpenRouterAppCategories: "cloud-agent",
			// BOOP-307: the rerun path must forward the configured
			// artifact path; the assertion below pins it on the Job.
			CIArtifactPath: ".boop/ci/build.log",
		},
		logger:         slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:          s,
		kube:           client,
		jobTokenMinter: stubJobInstallationToken,
	}
}

func seedTestRun(t *testing.T, h *Handler, status store.RunStatus) store.Run {
	t.Helper()
	ctx := context.Background()
	run := store.Run{
		ID:             "boop-a-b-1-aaaaaaa",
		Owner:          "a",
		Repo:           "b",
		PRNumber:       1,
		CommitSHA:      "aaaaaaa1234567",
		BaseRef:        "main",
		ReviewNumber:   1,
		Reason:         "pull_request.opened",
		InstallationID: 12345,
		Status:         status,
		StartedAt:      time.Now().UTC(),
	}
	if _, err := h.store.UpsertRun(ctx, run); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	return run
}

// TestCreateRerunJob_PersistsLineage covers the load-bearing
// QUB-110 invariants: the new run row has parent_run_id set,
// superseded_by_id is backfilled on the prior, and the new
// run's id follows the {original}-r1 convention.
func TestCreateRerunJob_PersistsLineage(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	prior := seedTestRun(t, h, store.StatusFailed)

	ctx := context.Background()
	newID, err := h.CreateRerunJob(ctx, prior, "exception dock requeue", RerunTarget{})
	if err != nil {
		t.Fatalf("CreateRerunJob: %v", err)
	}
	if newID != rerunID(1) {
		t.Errorf("new id = %q, want rerunID(1)", newID)
	}
	updated, err := h.store.GetRun(ctx, prior.ID)
	if err != nil {
		t.Fatalf("get prior: %v", err)
	}
	if updated.SupersededByID != newID {
		t.Errorf("prior.superseded_by_id = %q, want %q", updated.SupersededByID, newID)
	}
	child, err := h.store.GetRun(ctx, newID)
	if err != nil {
		t.Fatalf("get child: %v", err)
	}
	if child.ParentRunID != prior.ID {
		t.Errorf("child.parent_run_id = %q, want %q", child.ParentRunID, prior.ID)
	}
	if child.Status != store.StatusPending {
		t.Errorf("child.status = %q, want pending", child.Status)
	}
	if child.ReviewNumber != prior.ReviewNumber+1 {
		t.Errorf("child.review_number = %d, want %d", child.ReviewNumber, prior.ReviewNumber+1)
	}
	if !strings.HasPrefix(child.Reason, "rerun: ") {
		t.Errorf("child.reason = %q, want rerun: prefix", child.Reason)
	}
}

// TestCreateRerunJob_CreatesK8sJob pins the K8s half
// (Phase 4). The fake clientset records every Create; the
// test asserts the Job exists with the new name and that
// the parent-run id lands in BOTH the annotation and the
// env var (two surfaces because future readers — operator
// via kubectl describe, runner via process env — may pick
// different ones).
func TestCreateRerunJob_CreatesK8sJob(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	prior := seedTestRun(t, h, store.StatusFailed)

	newID, err := h.CreateRerunJob(context.Background(), prior, "test rerun", RerunTarget{})
	if err != nil {
		t.Fatalf("CreateRerunJob: %v", err)
	}
	job, err := h.kube.BatchV1().Jobs("dev-tools").Get(context.Background(), newID, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	if job.Name != newID {
		t.Errorf("job.Name = %q, want %q", job.Name, newID)
	}
	ann := job.Spec.Template.ObjectMeta.Annotations
	if ann["boop/parent-run-id"] != prior.ID {
		t.Errorf("annotation parent = %q, want %q", ann["boop/parent-run-id"], prior.ID)
	}
	var found bool
	for _, env := range job.Spec.Template.Spec.Containers[0].Env {
		if env.Name == "BOOP_PARENT_RUN_ID" {
			if env.Value != prior.ID {
				t.Errorf("BOOP_PARENT_RUN_ID = %q, want %q", env.Value, prior.ID)
			}
			found = true
		}
	}
	if !found {
		t.Error("BOOP_PARENT_RUN_ID env var missing from Job")
	}
	var artifactFound bool
	for _, env := range job.Spec.Template.Spec.Containers[0].Env {
		if env.Name == "BOOP_CI_ARTIFACT_PATH" {
			artifactFound = true
			if env.Value != ".boop/ci/build.log" {
				t.Errorf("BOOP_CI_ARTIFACT_PATH = %q, want %q", env.Value, ".boop/ci/build.log")
			}
		}
	}
	if !artifactFound {
		t.Error("BOOP_CI_ARTIFACT_PATH env var missing from rerun Job")
	}
	// QUB-126: OPENROUTER_MODEL must be forwarded on
	// re-runs. The main submit path (handler.go) sets it
	// from h.cfg.OpenRouterModel; the rerun path missed
	// this in PR #135 and every dashboard requeue has
	// landed the runner with OPENROUTER_MODEL="" since,
	// tripping the runner's `model is required` guard.
	// A unit test that fails on the current code keeps
	// the regression from coming back.
	var modelEnv *corev1.EnvVar
	for i, env := range job.Spec.Template.Spec.Containers[0].Env {
		if env.Name == "OPENROUTER_MODEL" {
			modelEnv = &job.Spec.Template.Spec.Containers[0].Env[i]
		}
	}
	if modelEnv == nil {
		t.Error("OPENROUTER_MODEL env var missing from Job")
	} else if modelEnv.Value != "test-model" {
		t.Errorf("OPENROUTER_MODEL = %q, want %q (QUB-126: rerun path must forward the receiver's OPENROUTER_MODEL)", modelEnv.Value, "test-model")
	}

	// QUB-<identity>: the OpenRouter app identity (HTTP-Referer,
	// X-OpenRouter-Title, X-OpenRouter-Categories) must survive the rerun path.
	// Without these, the runner's sdk.ts falls back to the SDK's
	// env-fill behaviour (anonymous), which silently breaks the
	// OpenRouter-side attribution on every dashboard requeue.
	expected := map[string]string{
		"OPENROUTER_HTTP_REFERER":   "https://qubitquilt.dev/boop",
		"OPENROUTER_APP_TITLE":      "BoopPr",
		"OPENROUTER_APP_CATEGORIES": "cloud-agent",
	}
	for name, want := range expected {
		var got string
		var found bool
		for _, env := range job.Spec.Template.Spec.Containers[0].Env {
			if env.Name == name {
				got = env.Value
				found = true
				break
			}
		}
		if !found {
			t.Errorf("%s env var missing from Job", name)
			continue
		}
		if got != want {
			t.Errorf("%s = %q, want %q (rerun path must forward OpenRouter app identity)", name, got, want)
		}
	}
}

// TestCreateRerunJob_NumberedAcrossCalls asserts the
// -r{N} counter increments across multiple re-runs of
// the same prior run. A -r3 must actually be -r3 even
// if the prior was already superseded once.
func TestCreateRerunJob_NumberedAcrossCalls(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	prior := seedTestRun(t, h, store.StatusFailed)
	ctx := context.Background()

	r1, err := h.CreateRerunJob(ctx, prior, "first", RerunTarget{})
	if err != nil {
		t.Fatalf("r1: %v", err)
	}
	if r1 != rerunID(1) {
		t.Errorf("r1 = %q, want rerunID(1)", r1)
	}
	r2, err := h.CreateRerunJob(ctx, prior, "second", RerunTarget{})
	if err != nil {
		t.Fatalf("r2: %v", err)
	}
	if r2 != rerunID(2) {
		t.Errorf("r2 = %q, want ...-r2", r2)
	}
	r3, err := h.CreateRerunJob(ctx, prior, "third", RerunTarget{})
	if err != nil {
		t.Fatalf("r3: %v", err)
	}
	if r3 != rerunID(3) {
		t.Errorf("r3 = %q, want ...-r3", r3)
	}
}

// TestCreateRerunJob_NonTerminalRejected guards against
// the failure mode where an operator's stale tab
// schedules a re-run against a still-running prior
// Job. We reject at the boundary instead of letting
// the count flip.
func TestCreateRerunJob_NonTerminalRejected(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	prior := seedTestRun(t, h, store.StatusRunning)

	_, err := h.CreateRerunJob(context.Background(), prior, "stale tab", RerunTarget{})
	if err == nil {
		t.Fatal("expected error for non-terminal prior")
	}
}

// TestRerun_RejectsEmptyConfirm pins the CSRF defense.
// A missing or false confirm returns 400 without
// touching the K8s client or the store.
func TestRerun_RejectsEmptyConfirm(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusFailed)

	rr := httptest.NewRecorder()
	// BOOP-144: the RUNNER_TOKEN gate is gone — the auth is
	// the middleware composition in main.go, and the handler
	// sees only authenticated requests. A malformed body is
	// a 400 at the handler.
	req := httptest.NewRequest("POST", "/api/runs/boop-a-b-1-aaaaaaa/rerun", strings.NewReader(`{"reason":"x"}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.AdminRerun(rr, req)
	if rr.Code != 400 {
		t.Errorf("status = %d, want 400 (confirm required)", rr.Code)
	}
}

func TestAdminRerun_RejectsEmptyConfirm(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusFailed)

	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/runs/boop-a-b-1-aaaaaaa/rerun", strings.NewReader(`{"reason":"x"}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.AdminRerun(rr, req)
	if rr.Code != 400 {
		t.Errorf("status = %d, want 400 (confirm required)", rr.Code)
	}
}

// CQ-005: RerunPreview is the diff endpoint the
// dashboard shows before the operator confirms a
// requeue. Returns 200 with a prior/new run pair, 404
// for an unknown run, 409 for a non-terminal prior.
// The new.name follows the {original}-r{N} convention.
func TestRerunPreview_HappyPath(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusFailed)

	rr := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/runs/boop-a-b-1-aaaaaaa/rerun-preview", nil)
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.RerunPreview(rr, req)
	if rr.Code != 200 {
		t.Fatalf("status = %d, body = %s", rr.Code, rr.Body.String())
	}
	var resp rerunPreviewResponse
	if err := jsonDecode(rr, &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Prior.RunID != "boop-a-b-1-aaaaaaa" {
		t.Errorf("prior.run_id = %q", resp.Prior.RunID)
	}
	if resp.New.RunID != rerunID(1) {
		t.Errorf("new.run_id = %q, want ...-r1", resp.New.RunID)
	}
	if resp.New.Status != string(store.StatusPending) {
		t.Errorf("new.status = %q, want pending", resp.New.Status)
	}
}

func TestRerunPreview_UnknownRunReturns404(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/runs/no-such/rerun-preview", nil)
	req.SetPathValue("id", "no-such")
	h.RerunPreview(rr, req)
	if rr.Code != 404 {
		t.Errorf("status = %d, want 404", rr.Code)
	}
}

func TestRerunPreview_NonTerminalPriorReturns409(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusRunning)
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/runs/boop-a-b-1-aaaaaaa/rerun-preview", nil)
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.RerunPreview(rr, req)
	if rr.Code != 409 {
		t.Errorf("status = %d, want 409", rr.Code)
	}
	// The legacy alias keeps the plain-text body callers built
	// against before the BOOP-144 cutover — the split from the
	// admin JSON shape is deliberate (boop review on the wave).
	if ct := rr.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
		t.Errorf("content-type = %q, want text/plain", ct)
	}
	if got := rr.Body.String(); got != "can only re-run a terminal run\n" {
		t.Errorf("body = %q, want the legacy plain text", got)
	}
}

// The admin preview's not-terminal 409 is the JSON shape the
// spec enums (run_not_terminal + the current status) — the
// same shape the sibling cancel/logs conflicts use.
func TestAdminRerunPreview_NonTerminalReturnsJSONConflict(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusRunning)
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/admin/runs/boop-a-b-1-aaaaaaa/rerun-preview", nil)
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.AdminRerunPreview(rr, req)
	if rr.Code != 409 {
		t.Fatalf("status = %d, want 409", rr.Code)
	}
	var conflict struct {
		Reason string `json:"reason"`
		Status string `json:"status"`
	}
	if err := jsonDecode(rr, &conflict); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if conflict.Reason != "run_not_terminal" || conflict.Status != "running" {
		t.Errorf("conflict = %+v, want run_not_terminal/running", conflict)
	}
}

// jsonDecode is a tiny helper that decodes a ResponseRecorder
// body as JSON. The dashboards_test.go file has the same
// helper locally; the rerun tests don't pull that file in
// to keep the test surface narrow.
func jsonDecode(rr *httptest.ResponseRecorder, v any) error {
	return json.Unmarshal(rr.Body.Bytes(), v)
}

// BOOP-144 removed the token gate tests: the legacy
// X-BOOP-Runner-Token authenticates nothing anymore (the
// env read is deleted), and the middleware composition is
// pinned by the admin-API fixture tests. The 400 paths are
// covered by TestRerun_RejectsEmptyConfirm above; the happy
// path below covers the write itself.

// Happy path (BOOP-144 shape): confirm + reason through
// AdminRerun returns 202. EH-009: pins the response shape so
// a future refactor cannot quietly add a `note` field or
// rename the existing keys.
func TestAdminRerun_HappyPath(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusFailed)

	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/runs/boop-a-b-1-aaaaaaa/rerun", strings.NewReader(`{"reason":"exception dock requeue","confirm":true}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.AdminRerun(rr, req)
	if rr.Code != 202 {
		t.Fatalf("status = %d, body = %s", rr.Code, rr.Body.String())
	}
	var resp rerunResponse
	if err := jsonDecode(rr, &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.NewRunID != rerunID(1) {
		t.Errorf("new_run_id = %q, want ...-r1", resp.NewRunID)
	}
	if resp.PriorRunID != "boop-a-b-1-aaaaaaa" {
		t.Errorf("prior_run_id = %q", resp.PriorRunID)
	}
	if resp.ParentRunID != "boop-a-b-1-aaaaaaa" {
		t.Errorf("parent_run_id = %q", resp.ParentRunID)
	}
	// No extra fields in the response. (EH-009: the
	// earlier shape was a free-form map[string]any and
	// any caller had to guess the contract; a future
	// refactor that adds a `note` field would slip
	// through clients that decoded into a struct.)
	var raw map[string]any
	if err := jsonDecode(rr, &raw); err != nil {
		t.Fatalf("decode raw: %v", err)
	}
	if len(raw) != 3 {
		t.Errorf("response keys = %d (%v), want exactly 3", len(raw), raw)
	}
}

// The admin rerun's not-terminal 409 is the JSON {reason,
// status} shape the sibling cancel/logs conflicts use (the
// boop review flagged the old plain-text body as the odd one
// out once the spec froze the siblings' shapes).
func TestAdminRerun_NonTerminalReturnsJSONConflict(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusRunning)

	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/admin/runs/boop-a-b-1-aaaaaaa/rerun", strings.NewReader(`{"confirm":true,"reason":"x"}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.AdminRerun(rr, req)
	if rr.Code != 409 {
		t.Fatalf("status = %d, want 409", rr.Code)
	}
	var conflict struct {
		Reason string `json:"reason"`
		Status string `json:"status"`
	}
	if err := jsonDecode(rr, &conflict); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if conflict.Reason != "run_not_terminal" || conflict.Status != "running" {
		t.Errorf("conflict = %+v, want run_not_terminal/running", conflict)
	}
}

// The legacy alias keeps its plain-text 409 — the wire shape
// callers built against before the BOOP-144 cutover.
func TestLegacyRerun_NonTerminalKeepsPlainTextConflict(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusRunning)

	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/runs/boop-a-b-1-aaaaaaa/rerun", strings.NewReader(`{"confirm":true,"reason":"x"}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.LegacyRerun(rr, req)
	if rr.Code != 409 {
		t.Fatalf("status = %d, want 409", rr.Code)
	}
	if ct := rr.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
		t.Errorf("content-type = %q, want text/plain", ct)
	}
	if got := rr.Body.String(); got != "can only re-run a terminal run\n" {
		t.Errorf("body = %q, want the legacy plain text", got)
	}
}

// EH-006: every successful rerun must append an audit
// row. BOOP-144: the actor is the session sub via
// sessionActor (a bare test request has no claims, so
// "github:unknown" is the honest fallback — the composed
// middleware always carries claims in production). The
// action type stays the same so historical audit rows
// keep their shape.
func TestAdminRerun_WritesAuditEvent(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusFailed)

	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/runs/boop-a-b-1-aaaaaaa/rerun", strings.NewReader(`{"reason":"admin rerun","confirm":true}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.AdminRerun(rr, req)
	if rr.Code != 202 {
		t.Fatalf("status = %d, body = %s", rr.Code, rr.Body.String())
	}
	events, err := h.store.ListAuditEvents(context.Background(), 10)
	if err != nil {
		t.Fatalf("list audit: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("audit events = %d, want 1", len(events))
	}
	if events[0].Action != "rerun.create" {
		t.Errorf("action = %q, want rerun.create", events[0].Action)
	}
	if !strings.HasPrefix(events[0].Actor, "github:") {
		t.Errorf("actor = %q, want the github: sub shape (BOOP-144)", events[0].Actor)
	}
	if !strings.Contains(events[0].Details, `"source":"admin"`) {
		t.Errorf("details = %q, want to contain source=admin", events[0].Details)
	}
}

// TestHmacFailActor covers the actor derivation for the
// audit ledger. The two interesting cases: an X-Forwarded-For
// chain (production behind a proxy) and a direct connection
// (smoke test). The order matters because we take the
// leftmost address — a misconfigured proxy appending
// client IPs instead of prepending would silently lose the
// true peer.
func TestHmacFailActor(t *testing.T) {
	cases := []struct {
		name       string
		xff        string
		remoteAddr string
		want       string
	}{
		{"xff single", "1.2.3.4", "127.0.0.1:0", "unauthenticated:1.2.3.4"},
		{"xff chain takes leftmost", "1.2.3.4, 10.0.0.1", "127.0.0.1:0", "unauthenticated:1.2.3.4"},
		{"xff trimmed", "  1.2.3.4  , 10.0.0.1", "127.0.0.1:0", "unauthenticated:1.2.3.4"},
		{"no xff uses remoteaddr", "", "10.0.0.5:54321", "unauthenticated:10.0.0.5"},
		{"no xff no remoteaddr", "", "", "unauthenticated:unknown"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", "/webhook", nil)
			if c.xff != "" {
				r.Header.Set("X-Forwarded-For", c.xff)
			}
			r.RemoteAddr = c.remoteAddr
			got := hmacFailActor(r)
			if got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

// BOOP-354 review: the rerun call site joins prior.Owner/prior.Repo and
// resolves repo overrides. Pinned by asserting the created Job's
// BOOP_FEATURE_FLAGS_JSON reflects an override, so dropping the repo
// args at the call site (which would resolve tenant-wide) fails here.
func TestCreateRerunJob_ResolvesRepoOverride(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	ctx := context.Background()
	if _, err := h.store.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := h.store.UpsertTenantRepo(ctx, store.TenantRepo{TenantID: "acme", Owner: "a", Name: "b"}); err != nil {
		t.Fatalf("seed repo: %v", err)
	}
	// Tenant-wide on; a repo override that turns it OFF for a/b.
	if _, err := h.store.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", FlagKey: "sample", Enabled: true, RolloutPct: 100}); err != nil {
		t.Fatalf("tenant flag: %v", err)
	}
	if _, err := h.store.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", RepoFullName: "a/b", FlagKey: "sample", Enabled: false, RolloutPct: 100}); err != nil {
		t.Fatalf("override: %v", err)
	}
	prior := store.Run{
		ID:             "boop-a-b-1-aaaaaaa",
		Owner:          "a",
		Repo:           "b",
		PRNumber:       1,
		CommitSHA:      "aaaaaaa1234567",
		BaseRef:        "main",
		ReviewNumber:   1,
		InstallationID: 12345,
		TenantID:       "acme",
		Status:         store.StatusFailed,
		StartedAt:      time.Now().UTC(),
	}
	if _, err := h.store.UpsertRun(ctx, prior); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	newID, err := h.CreateRerunJob(ctx, prior, "test rerun", RerunTarget{})
	if err != nil {
		t.Fatalf("CreateRerunJob: %v", err)
	}
	job, err := h.kube.BatchV1().Jobs("dev-tools").Get(ctx, newID, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	for _, env := range job.Spec.Template.Spec.Containers[0].Env {
		if env.Name == "BOOP_FEATURE_FLAGS_JSON" {
			t.Fatalf("repo-off override emitted %s=%q; the rerun call site must resolve the override, not the tenant-wide row", env.Name, env.Value)
		}
	}
}

// jobByName returns the Job the handler created for a run id.
func jobByName(t *testing.T, h *Handler, name string) *batchv1.Job {
	t.Helper()
	job, err := h.kube.BatchV1().Jobs("dev-tools").Get(context.Background(), name, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job %s: %v", name, err)
	}
	return job
}

// assertJobEnv pins one env var on the Job's runner container.
func assertJobEnv(t *testing.T, job *batchv1.Job, name, want string) {
	t.Helper()
	for _, env := range job.Spec.Template.Spec.Containers[0].Env {
		if env.Name == name {
			if env.Value != want {
				t.Errorf("%s = %q, want %q", name, env.Value, want)
			}
			return
		}
	}
	t.Errorf("%s env var missing from Job", name)
}

// TestCreateRerunJob_Retrigger covers the BOOP-368 / BOOP-369
// retrigger: the new run inherits the prior run's stage state, and
// the Job carries the stage the operator asked to run again.
//
// The receiver does not know the runner's stage list, so the name
// rides through untouched. The runner owns the vocabulary.
func TestCreateRerunJob_Retrigger(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	prior := seedTestRun(t, h, store.StatusSucceeded)
	ctx := context.Background()

	// The prior run passed the handshake, the fetch, and the review.
	for _, stage := range []string{"handshake", "fetch", "sniff"} {
		if _, err := h.store.UpsertRunStageState(ctx, prior.ID, store.StageStateUpdate{
			Stage:  stage,
			Status: store.StageStatePassed,
		}); err != nil {
			t.Fatalf("seed stage state %s: %v", stage, err)
		}
	}

	newID, err := h.CreateRerunJob(ctx, prior, "re-review please", RerunTarget{Stage: "sniff"})
	if err != nil {
		t.Fatalf("CreateRerunJob: %v", err)
	}

	// The new run inherited the prior run's stage state: the
	// retrigger has a baseline to cascade from.
	inherited, err := h.store.ListRunStageState(ctx, newID)
	if err != nil {
		t.Fatalf("list inherited state: %v", err)
	}
	if len(inherited) != 3 {
		t.Fatalf("inherited rows = %d, want 3: %+v", len(inherited), inherited)
	}
	for _, row := range inherited {
		if row.Status != store.StageStatePassed {
			t.Errorf("inherited row %+v: status = %q, want %q", row, row.Status, store.StageStatePassed)
		}
	}

	// The Job carries the retrigger target.
	job := jobByName(t, h, newID)
	assertJobEnv(t, job, "BOOP_RETRIGGER_STAGE", "sniff")
	assertJobEnv(t, job, "BOOP_RETRIGGER_SCOPE", "")
}

// TestCreateRerunJob_WithoutRetrigger carries no retrigger env: a
// plain re-run keeps the behavior it had.
func TestCreateRerunJob_WithoutRetrigger(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	prior := seedTestRun(t, h, store.StatusSucceeded)
	ctx := context.Background()

	newID, err := h.CreateRerunJob(ctx, prior, "plain requeue", RerunTarget{})
	if err != nil {
		t.Fatalf("CreateRerunJob: %v", err)
	}
	job := jobByName(t, h, newID)
	assertJobEnv(t, job, "BOOP_RETRIGGER_STAGE", "")
	assertJobEnv(t, job, "BOOP_RETRIGGER_SCOPE", "")
}

// TestRerunPost_RetriggerStageAndScope pins the pair the runner's
// resolver reads: a stage and the scope it lives in travel to the
// Job as the two env vars, together. Half a pair is a request the
// runner cannot resolve.
func TestRerunPost_RetriggerStageAndScope(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	prior := seedTestRun(t, h, store.StatusSucceeded)
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/admin/runs/{id}/rerun", h.AdminRerun)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	body, _ := json.Marshal(map[string]any{
		"confirm": true,
		"reason":  "re-run a sub-stage",
		"stage":   "narrate",
		"scope":   "sniff",
	})
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/admin/runs/"+prior.ID+"/rerun", strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", res.StatusCode)
	}
	var out rerunResponse
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	job := jobByName(t, h, out.NewRunID)
	assertJobEnv(t, job, "BOOP_RETRIGGER_STAGE", "narrate")
	assertJobEnv(t, job, "BOOP_RETRIGGER_SCOPE", "sniff")
}

// A re-run with no stage is a fresh review. It must not carry the
// prior run's passed list: the runner reads the new run's own state
// on start, finds a stage a prior run passed, and refuses to review
// — the re-run would post a failure instead of a review.
func TestAdminRerun_WithoutAStageInheritsNothing(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusFailed)

	// The prior run passed a stage.
	if _, err := h.store.UpsertRunStageState(context.Background(), "boop-a-b-1-aaaaaaa", store.StageStateUpdate{
		Stage: "handshake", Status: store.StageStatePassed, Attempts: intPtr(1),
	}); err != nil {
		t.Fatalf("seed stage state: %v", err)
	}

	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/runs/boop-a-b-1-aaaaaaa/rerun", strings.NewReader(`{"reason":"no stage","confirm":true}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.AdminRerun(rr, req)
	if rr.Code != 202 {
		t.Fatalf("status = %d, body = %s", rr.Code, rr.Body.String())
	}

	rows, err := h.store.ListRunStageState(context.Background(), rerunID(1))
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 0 {
		t.Errorf("the new run inherited %d stage rows, want 0: a re-run with no stage is a fresh review", len(rows))
	}
}

// A retrigger names the stage to run again, and the new run
// inherits the prior run's passed list so the stages before the
// retrigger point stay passed. The spent attempts are not inherited:
// the budget is per stage and per run, so a stage that spent its
// whole budget in the prior run runs again in this one.
func TestAdminRerun_WithAStageInheritsThePassedListAndNoBudget(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusFailed)

	if _, err := h.store.UpsertRunStageState(context.Background(), "boop-a-b-1-aaaaaaa", store.StageStateUpdate{
		Stage: "handshake", Status: store.StageStatePassed, Attempts: intPtr(3),
	}); err != nil {
		t.Fatalf("seed stage state: %v", err)
	}

	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/runs/boop-a-b-1-aaaaaaa/rerun", strings.NewReader(`{"reason":"re-run the summary","confirm":true,"stage":"summary"}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.AdminRerun(rr, req)
	if rr.Code != 202 {
		t.Fatalf("status = %d, body = %s", rr.Code, rr.Body.String())
	}

	rows, err := h.store.ListRunStageState(context.Background(), rerunID(1))
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1 (the retrigger inherits the passed list)", len(rows))
	}
	if rows[0].Stage != "handshake" || rows[0].Status != store.StageStatePassed {
		t.Errorf("row = %q/%q, want handshake/passed", rows[0].Stage, rows[0].Status)
	}
	if rows[0].Attempts != 0 {
		t.Errorf("attempts = %d, want 0 (the budget is per stage and per run)", rows[0].Attempts)
	}
}

// A scope names the host a sub-stage lives in. On its own it names
// nothing, and a 200 would tell the operator their re-run was
// narrowed when it was not.
func TestAdminRerun_ScopeWithoutAStageIsRejected(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	seedTestRun(t, h, store.StatusFailed)

	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/runs/boop-a-b-1-aaaaaaa/rerun", strings.NewReader(`{"reason":"scoped","confirm":true,"scope":"sniff"}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	h.AdminRerun(rr, req)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, body = %s, want 400", rr.Code, rr.Body.String())
	}
	// The spec documents a 400 on both rerun operations as the
	// param-error shape, and a generated client decodes that shape.
	var pe struct {
		Field   string `json:"field"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &pe); err != nil {
		t.Fatalf("decode the param error: %v (body=%s)", err, rr.Body.String())
	}
	if pe.Field != "scope" {
		t.Errorf("field = %q, want %q", pe.Field, "scope")
	}
}

// rerunID is the id of the re-review that takes the given attempt
// (BOOP-522). The prior run's own id stays the opaque string the API
// addresses it by; the re-review's id is the run identity.
func rerunID(attempt int) string {
	return reviewJobName("", "a", "b", 1, "aaaaaaa1234567", attempt)
}
