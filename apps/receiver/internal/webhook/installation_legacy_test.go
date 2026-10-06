package webhook

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// Free-signup PoC: stock GitHub never delivers client_id /
// client_secret / webhook_secret inside an installation
// webhook — those ride the app-manifest conversion, which the
// per-tenant path is not yet using. The legacy branch
// (handleLegacyInstallation, /webhook/legacy) therefore
// provisions a new tenant keyed by the account login, stamps
// the PLATFORM App's OAuth surface onto the row, and inserts
// the admin membership for the sender. These tests pin the
// branch's contract.

// stockInstallationCreatedBody mirrors GitHub's real payload
// shape for a first-time install: no OAuth credentials at all.
const stockInstallationCreatedBody = `{
	"action": "created",
	"installation": {
		"id": 1234567,
		"account": {
			"id": 9999,
			"login": "acme",
			"type": "Organization"
		}
	},
	"sender": {
		"id": 4242,
		"login": "alice"
	},
	"repositories": [
		{"name": "boop", "owner": {"login": "acme"}, "default_branch": "main"}
	]
}`

// legacyHandler wires newOnboardingHandler with the PoC
// platform credentials and a session manager. Shared by the
// handleLegacyInstallation tests.
func legacyHandler(t *testing.T, platformClientID, platformSecret string) (*Handler, *store.Store) {
	t.Helper()
	h, _ := newOnboardingHandler(t)
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	h.cfg.WebhookSecret = "legacy-webhook-secret"
	h.cfg.KeepLegacyWebhookSecret = true
	h.cfg.PlatformOAuthClientID = platformClientID
	h.cfg.PlatformOAuthClientSecret = platformSecret
	return h, h.store
}

// TestHandleLegacyInstallation_CreatesTenantWithPlatformCreds
// pins the PoC happy path: a stock-shaped `installation.created`
// creates the tenant row keyed by the account login with the
// platform App's OAuth credentials stamped in (noop KMS keeps
// the ciphertext equal to the plaintext), plan Solo, the admin
// membership for the sender, the per-repo K8s object, and a
// setup JWT in the X-Boop-Session-Setup header.
func TestHandleLegacyInstallation_CreatesTenantWithPlatformCreds(t *testing.T) {
	ctx := context.Background()
	h, st := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")

	w := httptest.NewRecorder()
	h.handleLegacyInstallation(ctx, w, "legacy-delivery-001", []byte(stockInstallationCreatedBody))
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx; body=%s", w.Code, w.Body.String())
	}
	if w.Header().Get("X-Boop-Session-Setup") == "" {
		t.Error("X-Boop-Session-Setup header missing on legacy created install")
	}

	tenant, err := st.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if tenant.GitHubAppID == nil || *tenant.GitHubAppID != 1234567 {
		t.Errorf("github_app_id = %v, want 1234567", tenant.GitHubAppID)
	}
	if tenant.GitHubAppClientID != "Iv23li-platform-client" {
		t.Errorf("client_id = %q, want the platform stamp", tenant.GitHubAppClientID)
	}
	if string(tenant.GitHubAppClientSecretEnc) != "platform-client-secret" {
		t.Errorf("client_secret_enc = %q, want the platform stamp (noop KMS)", string(tenant.GitHubAppClientSecretEnc))
	}
	if len(tenant.WebhookSecretEnc) != 0 {
		t.Errorf("webhook_secret_enc = %q, want empty (platform webhook secret is env-level)", string(tenant.WebhookSecretEnc))
	}
	if tenant.Plan != store.PlanSolo {
		t.Errorf("plan = %q, want solo", tenant.Plan)
	}

	mem, err := st.GetMembership(ctx, "acme", 4242)
	if err != nil {
		t.Fatalf("get membership: %v", err)
	}
	if mem.Role != store.RoleAdmin {
		t.Errorf("role = %q, want admin", mem.Role)
	}
	if mem.GitHubLogin != "alice" {
		t.Errorf("github_login = %q, want alice", mem.GitHubLogin)
	}

	repos, err := st.ListTenantRepos(ctx, "acme")
	if err != nil {
		t.Fatalf("list tenant_repos: %v", err)
	}
	if len(repos) != 1 || repos[0].Name != "boop" {
		t.Errorf("repos = %+v, want one 'boop' row", repos)
	}
}

// TestHandleLegacyInstallation_StampPreservesExistingWebhookSecret:
// the seeded legacy tenant (homelab) already carries an
// encrypted webhook blob. Its re-delivered install event lands
// on the same branch and must stamp the OAuth surface without
// blanking or rewriting the webhook secret.
func TestHandleLegacyInstallation_StampPreservesExistingWebhookSecret(t *testing.T) {
	ctx := context.Background()
	h, st := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")
	seedTenantForLegacy(t, st, "acme", "acme-webhook-secret")

	w := httptest.NewRecorder()
	h.handleLegacyInstallation(ctx, w, "legacy-delivery-002", []byte(stockInstallationCreatedBody))
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx; body=%s", w.Code, w.Body.String())
	}

	tenant, err := st.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if string(tenant.WebhookSecretEnc) != "acme-webhook-secret" {
		t.Errorf("webhook_secret_enc = %q, want the pre-existing blob untouched", string(tenant.WebhookSecretEnc))
	}
	if tenant.GitHubAppClientID != "Iv23li-platform-client" {
		t.Errorf("client_id = %q, want the platform stamp", tenant.GitHubAppClientID)
	}
}

// seedTenantForLegacy upserts a tenant row that already carries
// an encrypted webhook secret (noop KMS keeps it plaintext).
func seedTenantForLegacy(t *testing.T, s *store.Store, id, webhookSecret string) {
	t.Helper()
	if _, err := s.UpsertTenant(context.Background(), store.Tenant{
		ID:               id,
		DisplayName:      id,
		Plan:             store.PlanSolo,
		StorageQuotaGB:   5,
		WebhookSecretEnc: []byte(webhookSecret),
	}); err != nil {
		t.Fatalf("seed tenant %s: %v", id, err)
	}
}

// TestHandleLegacyInstallation_PlatformCredsMissingAck503: with
// the platform OAuth envs unset (a deployment that booted
// before the boop-secrets keys landed), the branch answers 503
// so GitHub retries once the credentials are in place. No
// partial tenant row.
func TestHandleLegacyInstallation_PlatformCredsMissingAck503(t *testing.T) {
	ctx := context.Background()
	h, st := legacyHandler(t, "", "")

	w := httptest.NewRecorder()
	h.handleLegacyInstallation(ctx, w, "legacy-delivery-003", []byte(stockInstallationCreatedBody))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503; body=%s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "platform OAuth not configured") {
		t.Errorf("body = %q, want the operator-facing reason", w.Body.String())
	}
	if _, err := st.GetTenant(ctx, "acme"); err == nil {
		t.Error("tenant row exists after a 503 ack; want no partial onboarding")
	}
}

// TestHandleLegacyInstallation_IgnoresUnhandledActions: deleted /
// suspend / unsuspend ack as ignored without touching the store.
func TestHandleLegacyInstallation_IgnoresUnhandledActions(t *testing.T) {
	ctx := context.Background()
	h, st := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")

	body := `{"action":"deleted","installation":{"id":1,"account":{"login":"acme"}}}`
	w := httptest.NewRecorder()
	h.handleLegacyInstallation(ctx, w, "legacy-delivery-004", []byte(body))
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx ignored ack", w.Code)
	}
	if _, err := st.GetTenant(ctx, "acme"); err == nil {
		t.Error("tenant row created for an unhandled action")
	}
}

// TestHandleLegacyInstallation_RejectsReservedSlug: an account
// login of "legacy" would collide with the /webhook/legacy
// route literal; the branch rejects it with 400.
func TestHandleLegacyInstallation_RejectsReservedSlug(t *testing.T) {
	ctx := context.Background()
	h, st := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")

	body := strings.Replace(stockInstallationCreatedBody, `"login": "acme"`, `"login": "legacy"`, 1)
	w := httptest.NewRecorder()
	h.handleLegacyInstallation(ctx, w, "legacy-delivery-005", []byte(body))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
	if _, err := st.GetTenant(ctx, "legacy"); err == nil {
		t.Error("tenant row created for the reserved slug")
	}
}

// TestHandleWebhook_LegacyInstallationEventCreatedEndToEnd walks
// the FULL incoming path — POST /webhook (the legacy route) with
// a valid WEBHOOK_SECRET HMAC on a stock-shaped install payload
// — asserting the tenant row + membership land through the
// real dispatch, not just the branch call.
func TestHandleWebhook_LegacyInstallationEventCreatedEndToEnd(t *testing.T) {
	h, _ := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")

	body := []byte(stockInstallationCreatedBody)
	req := httptest.NewRequest(http.MethodPost, "/webhook/legacy", bytes.NewReader(body))
	req.Header.Set("X-GitHub-Delivery", "legacy-e2e-001")
	req.Header.Set("X-GitHub-Event", "installation")
	req.Header.Set("X-Hub-Signature-256", signedPayload(h.cfg.WebhookSecret, body))
	w := httptest.NewRecorder()
	h.HandleWebhook(w, req)
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx; body=%s", w.Code, w.Body.String())
	}
	if w.Header().Get("X-Boop-Session-Setup") == "" {
		t.Error("setup JWT header missing on the end-to-end legacy install")
	}

	tenant, err := h.store.GetTenant(context.Background(), "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if tenant.GitHubAppClientID != "Iv23li-platform-client" {
		t.Errorf("client_id = %q, want the platform stamp", tenant.GitHubAppClientID)
	}
	if _, err := h.store.GetMembership(context.Background(), "acme", 4242); err != nil {
		t.Fatalf("membership: %v", err)
	}
}

// TestHandleWebhook_LegacyInstallationEventWithoutSecretRejected
// pins the HMAC gate: with WEBHOOK_SECRET empty the legacy path
// fails closed (401 "no verify secret") for a platform install
// whose account has no tenant row — the deployment must always
// carry WEBHOOK_SECRET for the signup webhook to reach the
// onboarding branch, so a regression there must be loud in the
// test suite.
func TestHandleWebhook_LegacyInstallationEventWithoutSecretRejected(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	h.store = storetest.Open(t)
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	h.cfg.WebhookSecret = ""
	h.cfg.PlatformOAuthClientID = "Iv23li-platform-client"
	h.cfg.PlatformOAuthClientSecret = "platform-client-secret"

	body := []byte(stockInstallationCreatedBody)
	req := httptest.NewRequest(http.MethodPost, "/webhook/legacy", bytes.NewReader(body))
	req.Header.Set("X-GitHub-Delivery", "legacy-e2e-002")
	req.Header.Set("X-GitHub-Event", "installation")
	req.Header.Set("X-Hub-Signature-256", signedPayload(h.cfg.WebhookSecret, body))
	w := httptest.NewRecorder()
	h.HandleWebhook(w, req)
	if w.Code != http.StatusUnauthorized && w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 4xx; body=%s", w.Code, w.Body.String())
	}
	if _, err := h.store.GetTenant(context.Background(), "acme"); err == nil {
		t.Error("tenant row created although the HMAC gate rejected the delivery")
	}
}
