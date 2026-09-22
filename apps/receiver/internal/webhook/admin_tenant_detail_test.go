package webhook

// BOOP-286: the admin tenant-detail surface tests. Covers
// the repos / members mirrors, the offboard endpoint (K8s
// cleanup via the fake clientset, the in-flight refusal, the
// offboarded-webhook ack), and the pause-ack split (tenant
// pause = rate_limited class, installation mute = ignored).

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// newDetailFixture wires a real store + kubefake handler +
// admin-gated routes the way main.go does. The admin session
// cookie authenticates through RequireSession's BOOP-279a
// fallback.
type detailFixture struct {
	h      *Handler
	store  *store.Store
	sessions *auth.SessionManager
	mux    *http.ServeMux
}

func newDetailFixture(t *testing.T) *detailFixture {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "boop.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "Acme Corp", Plan: store.PlanPowerSolo, StorageQuotaGB: 10,
		WebhookSecretEnc: []byte("acme-webhook-secret"),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID: "acme", Owner: "acme", Name: "boop",
		PVCName: "boop-acme-acme-boop", LeaseName: "boop-acme-acme-boop-lock",
		DefaultBranch: "main", OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed repo: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed membership: %v", err)
	}

	kube := fake.NewSimpleClientset()
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(
		newIngressRouteScheme(),
		map[schema.GroupVersionResource]string{ingressRouteGVR: "IngressRouteList"},
	)
	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobTokenSecret:  "test-job-token-secret",
		},
		kube:        kube,
		dyn:         dyn,
		store:       st,
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kmsProvider: kms.NewNoop(),
		dedup:       newDeliveryDedup(16),
	}
	sessions, err := auth.NewSessionManager("test-admin-session-jwt-secret")
	if err != nil {
		t.Fatalf("admin session manager: %v", err)
	}
	adminSessions, err := auth.NewSessionManager("test-admin-session-jwt-secret")
	if err != nil {
		t.Fatalf("admin session manager: %v", err)
	}
	authH, err := auth.NewHandler(auth.Config{
		Sessions:      sessions,
		AdminSessions: adminSessions,
		Store:         st,
	}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/admin/tenants/{id}", authH.RequireSession(authH.RequirePlatformAdmin(h.TenantSummary)))
	mux.HandleFunc("GET /api/admin/tenants/{id}/repos", authH.RequireSession(authH.RequirePlatformAdmin(h.AdminTenantRepos)))
	mux.HandleFunc("GET /api/admin/tenants/{id}/members", authH.RequireSession(authH.RequirePlatformAdmin(h.AdminTenantMembers)))
	mux.HandleFunc("GET /api/admin/tenants/{id}/audit", authH.RequireSession(authH.RequirePlatformAdmin(h.AdminTenantAudit)))
	mux.HandleFunc("DELETE /api/admin/tenants/{id}", authH.RequireSession(authH.RequirePlatformAdmin(h.AdminTenantOffboard)))
	return &detailFixture{h: h, store: st, sessions: adminSessions, mux: mux}
}

func adminCookie(t *testing.T, sessions *auth.SessionManager) string {
	t.Helper()
	tok, err := sessions.MintAdminSession("smoke-admin-sub")
	if err != nil {
		t.Fatalf("mint admin session: %v", err)
	}
	return tok
}

func detailGet(t *testing.T, f *detailFixture, token, method, path string) (int, string) {
	t.Helper()
	req := httptest.NewRequest(method, path, nil)
	if token != "" {
		req.AddCookie(&http.Cookie{Name: auth.AdminSessionCookieName, Value: token})
	}
	w := httptest.NewRecorder()
	f.mux.ServeHTTP(w, req)
	return w.Code, w.Body.String()
}

func TestAdminTenantRepos_Mirror(t *testing.T) {
	f := newDetailFixture(t)
	tok := adminCookie(t, f.sessions)
	code, body := detailGet(t, f, tok, http.MethodGet, "/api/admin/tenants/acme/repos")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got struct {
		Repos []struct {
			Owner           string `json:"owner"`
			Name            string `json:"name"`
			OnboardingState string `json:"onboarding_state"`
			PVCName         string `json:"pvc_name"`
		} `json:"repos"`
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Repos) != 1 || got.Repos[0].Owner != "acme" || got.Repos[0].PVCName != "boop-acme-acme-boop" {
		t.Fatalf("repos = %+v", got.Repos)
	}
}

func TestAdminTenantMembers_Mirror(t *testing.T) {
	f := newDetailFixture(t)
	tok := adminCookie(t, f.sessions)
	code, body := detailGet(t, f, tok, http.MethodGet, "/api/admin/tenants/acme/members")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got struct {
		Members []struct {
			UserID      int64  `json:"user_id"`
			Role        string `json:"role"`
			GitHubLogin string `json:"github_login"`
		} `json:"members"`
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Members) != 1 || got.Members[0].UserID != 4242 || got.Members[0].Role != "admin" {
		t.Fatalf("members = %+v", got.Members)
	}
}

func TestAdminTenantOffboard_Success(t *testing.T) {
	f := newDetailFixture(t)
	tok := adminCookie(t, f.sessions)
	var body2 string
	code, body := detailGet(t, f, tok, http.MethodDelete, "/api/admin/tenants/acme")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got AdminTenantOffboardResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !got.Offboarded || got.TenantID != "acme" {
		t.Fatalf("echo = %+v", got)
	}
	if len(got.DeletedPVCs) != 1 || got.DeletedPVCs[0] != "boop-acme-acme-boop" {
		t.Fatalf("deleted pvcs = %v", got.DeletedPVCs)
	}
	if len(got.CleanupErrors) != 0 {
		t.Fatalf("cleanup errors on a clean pass = %v", got.CleanupErrors)
	}
	if len(got.DeletedCRs) != 1 || got.DeletedCRs[0] != "boop-webhook-acme" {
		t.Fatalf("deleted crs = %v", got.DeletedCRs)
	}
	// The PVC + Lease are gone from the fake clientset.
	if _, err := f.h.kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(context.Background(), "boop-acme-acme-boop", metav1.GetOptions{}); err == nil {
		t.Fatal("PVC still exists after offboard")
	}
	// The tenant is stamped + paused, and the audit row exists.
	ctx := context.Background()
	tenant, err := f.store.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if tenant.OffboardedAt == nil || !tenant.Paused || tenant.OffboardedBy == "" {
		t.Fatalf("tenant = %+v, want offboarded + paused + actor", tenant)
	}
	events, err := f.store.ListAuditEvents(ctx, 10)
	if err != nil {
		t.Fatalf("audit list: %v", err)
	}
	found := false
	for _, ev := range events {
		if ev.Action == "tenant.offboard" {
			found = true
		}
	}
	if !found {
		t.Fatalf("no tenant.offboard audit row in %+v", events)
	}
	// Idempotent: a second offboard is a JSON 409 (the
	// spec's 409 shape — not text/plain).
	code, body2 = detailGet(t, f, tok, http.MethodDelete, "/api/admin/tenants/acme")
	if code != http.StatusConflict {
		t.Fatalf("second offboard status = %d, want 409", code)
	}
	var conflict struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal([]byte(body2), &conflict); err != nil {
		t.Fatalf("409 body not JSON: %v (%s)", err, body2)
	}
	if !strings.Contains(conflict.Error, "already offboarded") {
		t.Fatalf("409 error = %q", conflict.Error)
	}
}

func TestAdminTenantOffboard_UnknownTenant(t *testing.T) {
	f := newDetailFixture(t)
	tok := adminCookie(t, f.sessions)
	code, _ := detailGet(t, f, tok, http.MethodDelete, "/api/admin/tenants/ghost")
	if code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", code)
	}
}

func TestAdminTenantOffboard_InFlightRunsRefused(t *testing.T) {
	f := newDetailFixture(t)
	ctx := context.Background()
	if _, err := f.store.UpsertRun(ctx, store.Run{
		ID: "boop-acme-boop-1-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1,
		CommitSHA: "aaaaaaa", Status: store.StatusRunning, StartedAt: time.Now().UTC(),
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	tok := adminCookie(t, f.sessions)
	code, body := detailGet(t, f, tok, http.MethodDelete, "/api/admin/tenants/acme")
	if code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body=%s", code, body)
	}
	if !strings.Contains(body, "in-flight") {
		t.Fatalf("body missing the in-flight reason: %s", body)
	}
	tenant, err := f.store.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if tenant.OffboardedAt != nil {
		t.Fatal("refused offboard must not stamp the tenant")
	}
}

// The offboarded tenant's webhooks ack "ignored / tenant
// offboarded" (202) after HMAC verify — GitHub stops seeing
// failures and stops retrying.
func TestOffboardedTenant_WebhookAcked(t *testing.T) {
	f := newDetailFixture(t)
	ctx := context.Background()
	if err := f.store.OffboardTenant(ctx, "acme", "oidc:smoke"); err != nil {
		t.Fatalf("offboard: %v", err)
	}
	body := []byte(`{"action":"opened","installation":{"id":1},"repository":{"name":"r","owner":{"login":"o"}},
		"pull_request":{"number":1,"head":{"sha":"aaaaaaa"},"base":{"ref":"main"}}}`)
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", bytes.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Delivery", "offboarded-1")
	req.Header.Set("X-GitHub-Event", "pull_request")
	req.Header.Set("X-Hub-Signature-256", signedPayload("acme-webhook-secret", body))
	w := httptest.NewRecorder()
	f.h.HandleTenantWebhook(w, req)
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", w.Code, w.Body.String())
	}
	var ack struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	if ack.Status != "ignored" || !strings.Contains(ack.Detail, "offboarded") {
		t.Fatalf("ack = %+v, want ignored/offboarded", ack)
	}
}

// BOOP-286 D2: the tenant pause acks with the rate_limited
// class on the webhook path (status tenant_paused, detail
// naming rate_limited), matching the submitJob path.
func TestPausedTenant_WebhookAckRateLimited(t *testing.T) {
	f := newDetailFixture(t)
	ctx := context.Background()
	if err := f.store.PauseTenant(ctx, "acme", true); err != nil {
		t.Fatalf("pause: %v", err)
	}
	body := []byte(`{"action":"opened","installation":{"id":1},"repository":{"name":"r","owner":{"login":"o"}},
		"pull_request":{"number":1,"head":{"sha":"aaaaaaa"},"base":{"ref":"main"}}}`)
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", bytes.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Delivery", "paused-1")
	req.Header.Set("X-GitHub-Event", "pull_request")
	req.Header.Set("X-Hub-Signature-256", signedPayload("acme-webhook-secret", body))
	w := httptest.NewRecorder()
	f.h.HandleTenantWebhook(w, req)
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", w.Code, w.Body.String())
	}
	var ack struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	if ack.Status != "tenant_paused" || !strings.Contains(ack.Detail, "rate_limited") {
		t.Fatalf("ack = %+v, want tenant_paused + rate_limited detail", ack)
	}
	// The installation mute keeps the ignored shape.
	f2 := newDetailFixture(t)
	ack2 := f2.pausedAckProbe(t, 777)
	if ack2.Status != "ignored" || !strings.Contains(ack2.Detail, "installation paused") {
		t.Fatalf("install mute ack = %+v", ack2)
	}
}

// pausedAckProbe drives writePausedAck for the
// installation-mute branch (unit shape — the store branch is
// covered by the tenant-pause test above).
func (f *detailFixture) pausedAckProbe(t *testing.T, installationID int64) struct {
	Status string `json:"status"`
	Detail string `json:"detail"`
} {
	t.Helper()
	w := httptest.NewRecorder()
	f.h.writePausedAck(w, "delivery-probe", "install_paused")
	var ack struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	return ack
}
