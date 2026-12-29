package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// #1140 observability half: a failed PVC or init Job on the admin
// resume pass must produce an audit row and a visible indicator on
// the admin surface (tenant detail repos + audit, and the system
// health failed-provisioning tenant count), without changing what
// resume returns or its sync-vs-async semantics.

// boop1140Fixture wires a deactivated tenant from the legacy signup
// path, an authenticated admin mux covering the resume, tenant
// detail, audit, and system-health endpoints, and the fake kube
// clientset so a failure can be forced.
func boop1140Fixture(t *testing.T) (*Handler, *httptest.Server, string, *fake.Clientset) {
	t.Helper()
	h, kube := legacyHandlerWithKube(t, "Iv23li-platform-client", "platform-client-secret")
	ctx := context.Background()
	w := httptest.NewRecorder()
	h.handleLegacyInstallation(ctx, w, "boop1140-install", []byte(stockInstallationCreatedBody))
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("install: status = %d; body=%s", w.Code, w.Body.String())
	}

	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: h.store}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/admin/tenants/{id}/resume", authH.RequireSession(authH.RequirePlatformAdmin(h.AdminTenantResume)))
	mux.HandleFunc("GET /api/admin/tenants/{id}/repos", authH.RequireSession(authH.RequirePlatformAdmin(h.AdminTenantRepos)))
	mux.HandleFunc("GET /api/admin/tenants/{id}/audit", authH.RequireSession(authH.RequirePlatformAdmin(h.AdminTenantAudit)))
	mux.HandleFunc("GET /api/admin/system/health", authH.RequireSession(authH.RequirePlatformAdmin(h.AdminSystemHealth)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return h, srv, adminRunsFixtureToken(t), kube
}

func boop1140AuditEvents(t *testing.T, h *Handler, tenantID string) []store.AuditEvent {
	t.Helper()
	events, _, err := h.store.ListAuditEventsForTenantAdmin(context.Background(), tenantID, store.ListAuditEventsFilter{}, "", 100)
	if err != nil {
		t.Fatalf("list audit events: %v", err)
	}
	return events
}

func boop1140FindAction(t *testing.T, events []store.AuditEvent, action string) store.AuditEvent {
	t.Helper()
	for _, ev := range events {
		if ev.Action == action {
			return ev
		}
	}
	t.Fatalf("no audit row for action %q in %+v", action, events)
	return store.AuditEvent{}
}

func boop1140HasAction(events []store.AuditEvent, action string) bool {
	for _, ev := range events {
		if ev.Action == action {
			return true
		}
	}
	return false
}

func boop1140Details(t *testing.T, ev store.AuditEvent) map[string]any {
	t.Helper()
	var details map[string]any
	if err := json.Unmarshal([]byte(ev.Details), &details); err != nil {
		t.Fatalf("decode details of %q: %v", ev.Action, err)
	}
	return details
}

func boop1140HealthTenants(t *testing.T, srv *httptest.Server, tok string) int {
	t.Helper()
	code, body := tenantAPIGet(t, srv, tok, "/api/admin/system/health")
	if code != http.StatusOK {
		t.Fatalf("health status = %d, want 200; body=%s", code, body)
	}
	var got AdminSystemHealthResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode health: %v", err)
	}
	return int(got.Now.FailedProvisioningTenants)
}

// A forced PVC failure during resume keeps the existing 500 response
// and paused tenant, writes provision.resume.pvc.failed with the repo
// and error, marks the repo failed so the admin tenant detail shows
// it, and increments the system-health failed-provisioning count.
func TestBOOP1140_ResumeFailedPVCVisible(t *testing.T) {
	h, srv, tok, kube := boop1140Fixture(t)
	kube.PrependReactor("create", "persistentvolumeclaims",
		func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, errors.New("pvc quota exceeded")
		})

	code, body := adminAPIPost(t, srv, tok, "/api/admin/tenants/acme/resume", `{}`)
	if code != http.StatusInternalServerError {
		t.Fatalf("resume status = %d, want 500 (semantics unchanged); body=%s", code, body)
	}
	tenant, err := h.store.GetTenant(context.Background(), "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if !tenant.Paused {
		t.Error("tenant unpaused after a failed provisioning pass, want paused")
	}

	events := boop1140AuditEvents(t, h, "acme")
	ev := boop1140FindAction(t, events, "provision.resume.pvc.failed")
	// The fixture's platform-admin session travels in the tenant
	// cookie, so sessionActor stamps "github:9090" (the admin-cookie
	// path would stamp "admin:9090").
	if ev.Actor != "github:9090" || ev.TargetID != "acme" {
		t.Errorf("audit actor/target = %q/%q, want github:9090/acme", ev.Actor, ev.TargetID)
	}
	details := boop1140Details(t, ev)
	if details["owner"] != "acme" || details["name"] != "boop" || details["step"] != "pvc" {
		t.Errorf("audit repo/step = %+v", details)
	}
	if errMsg, _ := details["error"].(string); !strings.Contains(errMsg, "pvc quota exceeded") {
		t.Errorf("audit error = %q, want the PVC failure", errMsg)
	}

	// The tenant detail endpoints the operator already reads show
	// the failure without kubectl.
	code, body = tenantAPIGet(t, srv, tok, "/api/admin/tenants/acme/repos")
	if code != http.StatusOK {
		t.Fatalf("repos status = %d; body=%s", code, body)
	}
	var repos struct {
		Repos []struct {
			OnboardingState string `json:"onboarding_state"`
		} `json:"repos"`
	}
	if err := json.Unmarshal([]byte(body), &repos); err != nil {
		t.Fatalf("decode repos: %v", err)
	}
	if len(repos.Repos) != 1 || repos.Repos[0].OnboardingState != "failed" {
		t.Errorf("admin tenant repos = %+v, want onboarding_state=failed", repos.Repos)
	}

	code, body = tenantAPIGet(t, srv, tok, "/api/admin/tenants/acme/audit")
	if code != http.StatusOK || !strings.Contains(body, "provision.resume.pvc.failed") {
		t.Errorf("admin tenant audit = %d %s, want provision.resume.pvc.failed", code, body)
	}
	if got := boop1140HealthTenants(t, srv, tok); got != 1 {
		t.Errorf("failed_provisioning_tenants = %d, want 1", got)
	}

	// Removing the forced failure and retrying resume is idempotent
	// and writes the success outcome (submission, not clone success).
	kube.ClearActions()
	// Drop the prepended failure reactor, leaving the default tracker.
	kube.ReactionChain = kube.ReactionChain[1:]
	code, body = adminAPIPost(t, srv, tok, "/api/admin/tenants/acme/resume", `{}`)
	if code != http.StatusOK {
		t.Fatalf("retry resume status = %d, want 200; body=%s", code, body)
	}
	okEv := boop1140FindAction(t, boop1140AuditEvents(t, h, "acme"), "provision.resume.repo.ok")
	okDetails := boop1140Details(t, okEv)
	if okDetails["owner"] != "acme" || okDetails["name"] != "boop" || okDetails["init_job"] == "" {
		t.Errorf("provision.resume.repo.ok details = %+v", okDetails)
	}
	if got := boop1140HealthTenants(t, srv, tok); got != 0 {
		t.Errorf("failed_provisioning_tenants after recovery = %d, want 0", got)
	}
}

// A terminal init Job discovered by the reconciler after resume
// returns 200 writes provision.init_job.failed with the error reason,
// flips the repo to failed, and increments the health count.
func TestBOOP1140_FailedInitJobAuditedAndCounted(t *testing.T) {
	h, srv, tok, kube := boop1140Fixture(t)
	code, body := adminAPIPost(t, srv, tok, "/api/admin/tenants/acme/resume", `{}`)
	if code != http.StatusOK {
		t.Fatalf("resume status = %d, want 200; body=%s", code, body)
	}
	ctx := context.Background()
	row, err := h.store.GetTenantRepo(ctx, "acme", "acme", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo: %v", err)
	}
	if row.OnboardingState != store.OnboardingProvisioning {
		t.Fatalf("state after resume = %q, want provisioning", row.OnboardingState)
	}

	// Force the submitted init Job into the terminal failed state
	// with a timestamp belonging to this attempt.
	jobName := initJobNameFor("acme", "acme", "boop")
	obj, err := kube.Tracker().Get(batchv1.SchemeGroupVersion.WithResource("jobs"), "dev-tools", jobName)
	if err != nil {
		t.Fatalf("get init job from tracker: %v", err)
	}
	job := obj.(*batchv1.Job)
	job.CreationTimestamp = metav1.Time{Time: time.Now()}
	job.Status.Failed = 1
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:    batchv1.JobFailed,
		Status:  corev1.ConditionTrue,
		Reason:  "BackoffLimitExceeded",
		Message: "clone failed",
	}}
	if err := kube.Tracker().Update(batchv1.SchemeGroupVersion.WithResource("jobs"), job, "dev-tools"); err != nil {
		t.Fatalf("mark init job failed: %v", err)
	}
	h.reconcileOneOnboarding(ctx, row)

	got, err := h.store.GetTenantRepo(ctx, "acme", "acme", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo after reconcile: %v", err)
	}
	if got.OnboardingState != store.OnboardingFailed {
		t.Errorf("state = %q, want failed", got.OnboardingState)
	}
	ev := boop1140FindAction(t, boop1140AuditEvents(t, h, "acme"), "provision.init_job.failed")
	if ev.Actor != provisionSystemActor || ev.TargetID != "acme" {
		t.Errorf("audit actor/target = %q/%q, want %q/acme", ev.Actor, ev.TargetID, provisionSystemActor)
	}
	details := boop1140Details(t, ev)
	if details["owner"] != "acme" || details["name"] != "boop" || details["init_job"] != jobName {
		t.Errorf("audit repo/job = %+v", details)
	}
	if errMsg, _ := details["error"].(string); !strings.Contains(errMsg, "clone failed") {
		t.Errorf("audit error = %q, want the init Job failure reason", errMsg)
	}

	code, body = tenantAPIGet(t, srv, tok, "/api/admin/tenants/acme/audit")
	if code != http.StatusOK || !strings.Contains(body, "provision.init_job.failed") {
		t.Errorf("admin tenant audit = %d %s, want provision.init_job.failed", code, body)
	}
	if got := boop1140HealthTenants(t, srv, tok); got != 1 {
		t.Errorf("failed_provisioning_tenants = %d, want 1", got)
	}
}

// The health count is distinct tenants, not failed repo rows: two
// failed repos in one tenant plus one failed repo in another count
// as 2.
func TestBOOP1140_HealthCountsDistinctFailedTenants(t *testing.T) {
	h, srv, tok, _ := boop1140Fixture(t)
	ctx := context.Background()
	for _, key := range []struct{ tenant, owner, name string }{
		{"acme", "acme", "extra"},
		{"beta", "beta", "boop"},
	} {
		if _, err := h.store.UpsertTenant(ctx, store.Tenant{ID: key.tenant, DisplayName: key.tenant, Plan: store.PlanTeam}); err != nil {
			t.Fatalf("seed tenant %s: %v", key.tenant, err)
		}
		if _, err := h.store.UpsertTenantRepo(ctx, store.TenantRepo{
			TenantID: key.tenant, Owner: key.owner, Name: key.name,
			OnboardingState: store.OnboardingFailed,
		}); err != nil {
			t.Fatalf("seed failed repo: %v", err)
		}
	}
	if err := h.store.MarkOnboardingState(ctx, "acme", "acme", "boop", store.OnboardingFailed); err != nil {
		t.Fatalf("mark acme/boop failed: %v", err)
	}
	if got := boop1140HealthTenants(t, srv, tok); got != 2 {
		t.Errorf("failed_provisioning_tenants = %d, want 2 distinct tenants", got)
	}
}

// B1 + F4 + TRAP-1: OnboardTenantRepo restamps provisioning_since
// before the init Job create fails, so a CAS against the pre-pass
// clock misses and leaves the repo looking forever "provisioning".
// The step must come from the typed error even when the message is
// reworded, and the action must not collide with the reconciler's
// provision.init_job.failed verdict row.
func TestBOOP1140_ResumeFailedInitJobWithRestampedClockVisible(t *testing.T) {
	h, srv, tok, kube := boop1140Fixture(t)
	ctx := context.Background()
	staleSince := time.Now().UTC().Add(-time.Hour)
	if _, err := h.store.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:          "acme",
		Owner:             "acme",
		Name:              "boop",
		OnboardingState:   store.OnboardingProvisioning,
		ProvisioningSince: &staleSince,
	}); err != nil {
		t.Fatalf("seed stale provisioning row: %v", err)
	}
	before, err := h.store.GetTenantRepo(ctx, "acme", "acme", "boop")
	if err != nil {
		t.Fatalf("get seeded row: %v", err)
	}
	if before.ProvisioningSince == nil || before.ProvisioningSince.After(time.Now().UTC().Add(-30*time.Minute)) {
		t.Fatalf("seeded provisioning_since = %v, want a stale clock", before.ProvisioningSince)
	}

	kube.PrependReactor("create", "jobs",
		func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, errors.New("totally reworded init failure")
		})

	code, body := adminAPIPost(t, srv, tok, "/api/admin/tenants/acme/resume", `{}`)
	if code != http.StatusInternalServerError {
		t.Fatalf("resume status = %d, want 500; body=%s", code, body)
	}
	got, err := h.store.GetTenantRepo(ctx, "acme", "acme", "boop")
	if err != nil {
		t.Fatalf("get row after resume: %v", err)
	}
	if got.OnboardingState != store.OnboardingFailed {
		t.Errorf("state = %q, want failed (stale-clock CAS missed)", got.OnboardingState)
	}
	if got.ProvisioningSince != nil {
		t.Errorf("provisioning_since = %v after failed, want nil", got.ProvisioningSince)
	}

	events := boop1140AuditEvents(t, h, "acme")
	if boop1140HasAction(events, reconcilerInitJobFailedAction) {
		t.Errorf("admin resume emitted the reconciler-reserved action %q", reconcilerInitJobFailedAction)
	}
	ev := boop1140FindAction(t, events, "provision.resume.init_job.failed")
	if ev.Actor != "github:9090" || ev.TargetID != "acme" {
		t.Errorf("audit actor/target = %q/%q, want github:9090/acme", ev.Actor, ev.TargetID)
	}
	details := boop1140Details(t, ev)
	if details["owner"] != "acme" || details["name"] != "boop" || details["step"] != "init_job" {
		t.Errorf("audit repo/step = %+v, want step=init_job", details)
	}
	if errMsg, _ := details["error"].(string); !strings.Contains(errMsg, "totally reworded init failure") {
		t.Errorf("audit error = %q, want the init Job failure", errMsg)
	}
	if got := boop1140HealthTenants(t, srv, tok); got != 1 {
		t.Errorf("failed_provisioning_tenants = %d, want 1", got)
	}
}

// F2: a completion callback landing during the pass moves the row to
// ready before markRepoProvisioningFailed runs. The pre-pass snapshot
// has a nil provisioning_since; the unconditional failed mark used to
// overwrite the successful callback.
func TestBOOP1140_ResumeCompletionCallbackNotOverwritten(t *testing.T) {
	h, srv, tok, kube := boop1140Fixture(t)
	ctx := context.Background()
	before, err := h.store.GetTenantRepo(ctx, "acme", "acme", "boop")
	if err != nil {
		t.Fatalf("get row before resume: %v", err)
	}
	if before.ProvisioningSince != nil {
		t.Fatalf("provisioning_since = %v, want nil to exercise the nil-since arm", before.ProvisioningSince)
	}

	kube.PrependReactor("create", "jobs",
		func(k8stesting.Action) (bool, runtime.Object, error) {
			if err := h.CompleteTenantRepoOnboarding(ctx, "acme", "acme", "boop", ""); err != nil {
				return true, nil, fmt.Errorf("completion callback: %w", err)
			}
			return true, nil, errors.New("submission lost the race")
		})

	code, body := adminAPIPost(t, srv, tok, "/api/admin/tenants/acme/resume", `{}`)
	if code != http.StatusInternalServerError {
		t.Fatalf("resume status = %d, want 500; body=%s", code, body)
	}
	got, err := h.store.GetTenantRepo(ctx, "acme", "acme", "boop")
	if err != nil {
		t.Fatalf("get row after resume: %v", err)
	}
	if got.OnboardingState != store.OnboardingReady {
		t.Errorf("state = %q, want ready (completion callback won)", got.OnboardingState)
	}
	if got.ProvisioningSince != nil {
		t.Errorf("provisioning_since = %v after ready, want nil", got.ProvisioningSince)
	}
	if got := boop1140HealthTenants(t, srv, tok); got != 0 {
		t.Errorf("failed_provisioning_tenants = %d, want 0", got)
	}
}

// TRAP-1 + F4: pin the disjoint audit action vocabularies and the
// typed step extraction so message wording cannot degrade an action
// or make a resume row impersonate a reconciler verdict.
func TestBOOP1140_AuditActionVocabularies(t *testing.T) {
	steps := []string{"pvc", "lease", "init_job", "token", "tenant", "repo"}
	resumeActions := []string{resumeReposFailedAction, resumeRepoOKAction}
	for _, step := range steps {
		action := resumeStepFailedAction(step)
		resumeActions = append(resumeActions, action)
		if !strings.HasPrefix(action, resumeProvisionAuditPrefix) {
			t.Errorf("resume step action %q lacks prefix %q", action, resumeProvisionAuditPrefix)
		}
		if action == reconcilerInitJobFailedAction {
			t.Errorf("resume step action %q collides with the reconciler verdict", action)
		}
		err := &provisionStepError{step: step, err: errors.New("arbitrary wording")}
		if got := provisionStepOf(fmt.Errorf("wrapped: %w", err)); got != step {
			t.Errorf("provisionStepOf(%q) = %q, want %q", step, got, step)
		}
	}
	for _, action := range resumeActions {
		if action == reconcilerInitJobFailedAction {
			t.Errorf("resume action %q collides with the reconciler verdict", action)
		}
	}
	// A bare error with init-Job wording gets the generic step: the
	// step no longer comes from substring matching.
	if got := provisionStepOf(errors.New("create init job failed")); got != "repo" {
		t.Errorf("provisionStepOf(bare init job error) = %q, want repo", got)
	}
}
