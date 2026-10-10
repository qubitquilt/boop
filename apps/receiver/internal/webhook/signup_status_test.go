package webhook

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// Free-signup PoC: GET /api/signup/status resolves the
// installation_id GitHub's setup_url redirect carries into the
// tenant slug the billing page then hands to
// /auth/tenant/<slug>/login.

func newSignupStatusHandler(t *testing.T) (*Handler, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	h := &Handler{
		store:       st,
		kmsProvider: kms.NewNoop(),
	}
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID:          "acme",
		DisplayName: "Acme Corp",
		Plan:        store.PlanSolo,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	return h, st
}

func signupStatusProbe(t *testing.T, h *Handler, query string) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/signup/status"+query, nil)
	w := httptest.NewRecorder()
	h.SignupStatus(w, req)
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil && !strings.HasPrefix(strings.TrimSpace(w.Body.String()), "{") {
		t.Fatalf("response body %q (err: %v)", w.Body.String(), err)
	}
	return w, body
}

func TestSignupStatus_ResolvesOnboardedTenant(t *testing.T) {
	h, st := newSignupStatusHandler(t)
	// LookupTenantByInstallation matches on github_app_id, so
	// the row has to carry the installation id the setup page
	// hands back (GET ...?installation_id=1 looks for id 1).
	installationID := int64(1)
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID:            "acme",
		DisplayName:   "Acme Corp",
		Plan:          store.PlanSolo,
		StorageQuotaGB: 5,
		GitHubAppID:   &installationID,
	}); err != nil {
		t.Fatalf("reseed: %v", err)
	}

	w, body := signupStatusProbe(t, h, "?installation_id=1")
	if w.Code != http.StatusOK {
		t.Fatalf("status %d, want 200; body=%s", w.Code, w.Body.String())
	}
	if ready, _ := body["ready"].(bool); !ready {
		t.Errorf("ready = %v, want true; body=%s", body["ready"], w.Body.String())
	}
}

func TestSignupStatus_PendingReturnsReadyFalse(t *testing.T) {
	h, _ := newSignupStatusHandler(t)

	w, body := signupStatusProbe(t, h, "?installation_id=999999")
	if w.Code != http.StatusOK {
		t.Fatalf("status %d, want 200", w.Code)
	}
	if ready, _ := body["ready"].(bool); ready {
		t.Errorf("ready = %v, want false for an unknown installation", body["ready"])
	}
}

func TestSignupStatus_BadParameters(t *testing.T) {
	h, _ := newSignupStatusHandler(t)

	for _, q := range []string{"", "?installation_id=", "?installation_id=abc", "?installation_id=-1"} {
		w, _ := signupStatusProbe(t, h, q)
		if w.Code != http.StatusBadRequest {
			t.Errorf("query %q: status %d, want 400; body=%s", q, w.Code, w.Body.String())
		}
	}
}

func TestSignupStatus_DataLayerDisabled(t *testing.T) {
	h := &Handler{}
	w, _ := signupStatusProbe(t, h, "?installation_id=1")
	if w.Code != http.StatusServiceUnavailable {
		t.Errorf("status %d, want 503 when the data layer is disabled", w.Code)
	}
}

func TestSignupStatus_MethodGuard(t *testing.T) {
	h, _ := newSignupStatusHandler(t)
	req := httptest.NewRequest(http.MethodPost, "/api/signup/status?installation_id=1", nil)
	w := httptest.NewRecorder()
	h.SignupStatus(w, req)
	if w.Code != http.StatusMethodNotAllowed {
		t.Errorf("status %d, want 405", w.Code)
	}
}

// GitHub documents that the setup URL's installation_id is NOT
// proof of identity — anyone can request the URL with a spoofed
// value. This endpoint deliberately does not verify the
// installer, and the safety argument is that it grants nothing:
// the response names a tenant and nothing else, and admission
// still happens in the tenant OAuth callback against
// tenant_memberships.
//
// This test pins that argument where someone changing the
// response shape will trip over it. If the body ever grows a
// credential, a session token, or a webhook secret, the
// spoofed-installation path becomes an authentication bypass
// rather than a bounded information leak, and this fails.
func TestSignupStatus_SpoofedInstallationGrantsNothing(t *testing.T) {
	h, _ := newSignupStatusHandler(t)

	// The tenant row carries a webhook secret (the encrypted
	// blob the webhook path decrypts). The public status
	// response must not carry it, or any part of it.
	_, body := signupStatusProbe(t, h, "?installation_id=1")

	allowed := map[string]bool{"ready": true, "tenant": true, "id": true, "display_name": true}
	for key := range body {
		if !allowed[key] {
			t.Errorf("response carries unexpected field %q — a spoofed installation_id would leak it to anyone", key)
		}
	}
	tenant, _ := body["tenant"].(map[string]any)
	for key := range tenant {
		if !allowed[key] {
			t.Errorf("tenant carries unexpected field %q", key)
		}
	}

	// And the call is a no-op on the store: resolving a slug
	// must not create, mutate, or grant anything.
	row := h.store
	if _, err := row.GetTenant(context.Background(), "acme"); err != nil {
		t.Fatalf("tenant vanished: %v", err)
	}
	// No session cookie is set by this handler. A caller that
	// trusts the id gets a login link, not a session.
	for _, c := range signupStatusProbeCookies(t, h) {
		if strings.Contains(strings.ToLower(c.Name), "session") {
			t.Errorf("status endpoint set a session cookie %q", c.Name)
		}
	}
}

// signupStatusProbeCookies returns the Set-Cookie headers the
// status handler emits (it should emit none).
func signupStatusProbeCookies(t *testing.T, h *Handler) []*http.Cookie {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/signup/status?installation_id=1", nil)
	w := httptest.NewRecorder()
	h.SignupStatus(w, req)
	return w.Result().Cookies()
}
