package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/auth"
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

// Beta gate (2026-10-07): with BOOP_SIGNUP_MODE=closed, a NEW
// installation from a sender NOT on the allowlist is acked
// "ignored: signup closed" (2xx — no GitHub retry storm), no
// tenant row is created. An allowlisted sender passes.
func TestHandleLegacyInstallation_SignupClosedGate(t *testing.T) {
	ctx := context.Background()
	h, st := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")
	h.cfg.SignupMode = "closed"
	h.cfg.SignupAllowIDs = []int64{195849}

	// 1. Non-invited sender → ignored ack, no tenant row.
	w := httptest.NewRecorder()
	h.handleLegacyInstallation(ctx, w, "closed-001", []byte(stockInstallationCreatedBody))
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx (no retry)", w.Code)
	}
	if !strings.Contains(w.Body.String(), "signup closed") {
		t.Fatalf("body = %q, want the closed-beta ack", w.Body.String())
	}
	if _, err := st.GetTenant(ctx, "acme"); !errors.Is(err, store.ErrUnknownTenant) {
		t.Errorf("err = %v, want ErrUnknownTenant (no row)", err)
	}

	// 2. Invited sender → the normal provisioning path.
	invited := strings.Replace(stockInstallationCreatedBody,
		`"sender": {
		"id": 4242,
		"login": "alice"
	}`, `"sender": {
		"id": 195849,
		"login": "michaelruelas"
	}`, 1)
	w = httptest.NewRecorder()
	h.handleLegacyInstallation(ctx, w, "closed-002", []byte(invited))
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("invited sender status = %d, want 2xx; body=%s", w.Code, w.Body.String())
	}
	if _, err := st.GetTenant(ctx, "acme"); err != nil {
		t.Errorf("invited sender tenant: %v", err)
	}
}

// The gate never re-gates an EXISTING tenant: with signup closed,
// a `created` (re-install) for an already-onboarded account still
// upserts normally, so the beta cutover cannot lock an invited
// tenant mid-funnel.
func TestHandleLegacyInstallation_ClosedGateDoesNotLockExisting(t *testing.T) {
	ctx := context.Background()
	h, st := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")
	// Pre-seed the acme row (as an invited install would have).
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanSolo, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	h.cfg.SignupMode = "closed"
	h.cfg.SignupAllowIDs = nil // nobody invited, acme still updates fine

	w := httptest.NewRecorder()
	h.handleLegacyInstallation(ctx, w, "closed-003", []byte(stockInstallationCreatedBody))
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx for existing-tenant update; body=%s", w.Code, w.Body.String())
	}
	if _, err := st.GetTenant(ctx, "acme"); err != nil {
		t.Errorf("existing tenant after gated update: %v", err)
	}
}

// TestHandleLegacyInstallation_CreatesTenantWithPlatformCreds
// pins the PoC happy path: a stock-shaped `installation.created`
// creates the tenant row keyed by the account login with the
// platform App's OAuth credentials stamped in (noop KMS keeps
// the ciphertext equal to the plaintext), plan Solo, the admin
// membership for the sender, the per-repo K8s object, and — the
// B1 contract — the webhook secret its future deliveries
// verify against. No X-Boop-Session-Setup: the legacy ack goes
// to GitHub, never to a browser (F2); the /signup/done page
// picks the flow up through /api/signup/status.
func TestHandleLegacyInstallation_CreatesTenantWithPlatformCreds(t *testing.T) {
	ctx := context.Background()
	h, st := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")

	w := httptest.NewRecorder()
	h.handleLegacyInstallation(ctx, w, "legacy-delivery-001", []byte(stockInstallationCreatedBody))
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx; body=%s", w.Code, w.Body.String())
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
	// B1 fix: a legacy-onboarded row MUST carry the webhook
	// secret its future deliveries verify against, or the very
	// next PR event 503s forever (verifySecretUnavailable).
	if string(tenant.WebhookSecretEnc) != "legacy-webhook-secret" {
		t.Errorf("webhook_secret_enc = %q, want the platform env secret stamped on a fresh row", string(tenant.WebhookSecretEnc))
	}
	// ...and the exact read path a future delivery hits must
	// resolve to verifyOK with that secret.
	secret, tenantID, status := h.resolveVerifySecret(ctx, 1234567)
	if status != verifyOK {
		t.Errorf("resolveVerifySecret status = %d, want verifyOK", status)
	}
	if secret != "legacy-webhook-secret" || tenantID != "acme" {
		t.Errorf("resolved (%q, %q), want the stamped secret and the account slug", secret, tenantID)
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

// TestComposition_InstallWebhookToSignupStatus is the B2 leg:
// the PoC funnel's middle hop — install webhook onboards the
// row, then /api/signup/status resolves the SAME row through
// LookupTenantByInstallation. A field/column misalignment
// between what the legacy branch stamps and what the status
// endpoint matches would break the /signup/done page while this
// suite stayed green.
func TestComposition_InstallWebhookToSignupStatus(t *testing.T) {
	h, _ := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")

	body := []byte(stockInstallationCreatedBody)
	req := httptest.NewRequest(http.MethodPost, "/webhook/legacy", bytes.NewReader(body))
	req.Header.Set("X-GitHub-Delivery", "legacy-composition-001")
	req.Header.Set("X-GitHub-Event", "installation")
	req.Header.Set("X-Hub-Signature-256", signedPayload(h.cfg.WebhookSecret, body))
	w := httptest.NewRecorder()
	h.HandleWebhook(w, req)
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("install webhook: status %d; body=%s", w.Code, w.Body.String())
	}

	status := httptest.NewRecorder()
	h.SignupStatus(status, httptest.NewRequest(http.MethodGet, "/api/signup/status?installation_id=1234567", nil))
	if status.Code != http.StatusOK {
		t.Fatalf("status endpoint: %d; body=%s", status.Code, status.Body.String())
	}
	var parsed struct {
		Ready  bool `json:"ready"`
		Tenant struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
		} `json:"tenant"`
	}
	if err := json.Unmarshal(status.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("decode status body %q: %v", status.Body.String(), err)
	}
	if !parsed.Ready || parsed.Tenant.ID != "acme" {
		t.Errorf("composition: %+v, want ready + the onboarding slug", parsed)
	}
}

// TestComposition_InstallWebhookToTenantLogin is the B3 leg:
// after the install webhook stamps the OAuth surface, the
// LOGIN route must redirect to GitHub with that stamped
// client_id — the headline PoC promise (sign-up → sign-in
// works from day one) wired end to end at the exact two
// surfaces the tenant sees.
func TestComposition_InstallWebhookToTenantLogin(t *testing.T) {
	h, st := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")

	body := []byte(stockInstallationCreatedBody)
	req := httptest.NewRequest(http.MethodPost, "/webhook/legacy", bytes.NewReader(body))
	req.Header.Set("X-GitHub-Delivery", "legacy-composition-002")
	req.Header.Set("X-GitHub-Event", "installation")
	req.Header.Set("X-Hub-Signature-256", signedPayload(h.cfg.WebhookSecret, body))
	w := httptest.NewRecorder()
	h.HandleWebhook(w, req)
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("install webhook: status %d; body=%s", w.Code, w.Body.String())
	}

	sessions, err := auth.NewSessionManager("composition-session-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	authHandler, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, nil)
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	// PathValue("slug") is mux-populated — the handler cannot
	// be invoked bare. The same registration main.go wires.
	mux := http.NewServeMux()
	mux.HandleFunc("GET /auth/tenant/{slug}/login", authHandler.Login)

	login := httptest.NewRecorder()
	mux.ServeHTTP(login, httptest.NewRequest(http.MethodGet, "http://boop.local/auth/tenant/acme/login", nil))
	if login.Code != http.StatusFound {
		t.Fatalf("login: status %d, want 302; body=%s", login.Code, login.Body.String())
	}
	loc, err := url.Parse(login.Header().Get("Location"))
	if err != nil {
		t.Fatalf("parse location: %v", err)
	}
	q := loc.Query()
	if q.Get("client_id") != "Iv23li-platform-client" {
		t.Errorf("authorize client_id = %q, want the stamped platform value", q.Get("client_id"))
	}
	// BOOP-336: the callback path is the static /auth/callback;
	// the slug rides a cookie instead.
	if got := q.Get("redirect_uri"); got != "http://boop.local/auth/callback" {
		t.Errorf("redirect_uri = %q, want the request-host derivation", got)
	}
	var statePresent, tenantPresent bool
	for _, c := range login.Result().Cookies() {
		if c.Value == "" {
			continue
		}
		switch c.Name {
		case "boop_oauth_state":
			statePresent = true
		case "boop_oauth_tenant":
			tenantPresent = c.Value == "acme"
		}
	}
	if !statePresent {
		t.Error("boop_oauth_state cookie missing on the composed login")
	}
	if !tenantPresent {
		t.Error("boop_oauth_tenant cookie missing or wrong on the composed login")
	}
}

// BOOP-363: the legacy-secret fallback is opt-in now. With
// BOOP_KEEP_LEGACY_WEBHOOK_SECRET unset the fallback is closed,
// so a legacy-path delivery for an unknown installation fails
// closed (401) even though WEBHOOK_SECRET is set — before the
// wiring the flag was read by a boot log line and nothing else,
// and the fallback verified anyway while the log claimed the
// opposite.
func TestHandleWebhook_LegacyFallbackClosedWithoutFlag(t *testing.T) {
	h, st := legacyHandler(t, "Iv23li-platform-client", "platform-client-secret")
	h.cfg.KeepLegacyWebhookSecret = false

	body := []byte(stockInstallationCreatedBody)
	req := httptest.NewRequest(http.MethodPost, "/webhook/legacy", bytes.NewReader(body))
	req.Header.Set("X-GitHub-Delivery", "legacy-fallback-closed-001")
	req.Header.Set("X-GitHub-Event", "installation")
	req.Header.Set("X-Hub-Signature-256", signedPayload(h.cfg.WebhookSecret, body))
	w := httptest.NewRecorder()
	h.HandleWebhook(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401; body=%s", w.Code, w.Body.String())
	}
	if _, err := st.GetTenant(context.Background(), "acme"); !errors.Is(err, store.ErrUnknownTenant) {
		t.Errorf("err = %v, want ErrUnknownTenant (nothing onboarded)", err)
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
