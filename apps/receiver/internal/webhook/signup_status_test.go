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
