package webhook

// Free-signup PoC: the post-install landing page needs the
// tenant slug GitHub's setup_url redirect leaves behind as an
// installation_id (the platform App's setup URL carries
// ?installation_id=<n>&setup_action=install). This read-only
// endpoint resolves that id against the tenants table so the
// web app can route the freshly-installed tenant to
// /auth/tenant/<slug>/login without asking the user to retype
// their org name.
//
// It is unauthenticated by design: the only information it
// answers with is the tenant id string (a public account
// login) that a caller who already guessed/known the
// installation id could also read off GitHub. The rate
// limit on the public api host (rate-limit-api, QUB-134) is
// the hammer on scraping attempts; no enumeration-by-id
// calendar exists below ~10^9 ids.
//
// GitHub's setup-URL docs warn that installation_id is NOT
// proof of identity — "bad actors can hit this URL with a
// spoofed installation_id", and recommend minting a user
// access token for the installer and checking the
// installation belongs to them. That check is deliberately
// NOT done here, and this endpoint must never grow into one
// that grants access on the strength of the query param
// alone.
//
// The reason is that this endpoint grants nothing. It is a
// read-only name resolution used to prefill the next screen:
// the caller still has to complete the tenant OAuth flow
// (Callback), which verifies the user against
// tenant_memberships before any session exists. A spoofed id
// therefore buys a slug that is already public and a login
// link that rejects them — it is an information leak bounded
// by the rate limit, not an authentication bypass. The
// webhook path shows the correct pattern for anything that
// must trust an installation id: take it from the
// HMAC-verified X-GitHub-Installation-ID header, never from
// a query string.
//
// If this endpoint ever needs to do more than name a tenant,
// the identity check GitHub describes has to come first.

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// signupStatusResponse is the JSON body of
// GET /api/signup/status. ready=true carries the resolved
// tenant slug; ready=false means the installation has not
// onboarded (yet) — the caller keeps polling.
type signupStatusResponse struct {
	Ready bool   `json:"ready"`
	Tenant struct {
		ID          string `json:"id"`
		DisplayName string `json:"display_name"`
	} `json:"tenant,omitempty"`
}

// SignupStatus answers GET /api/signup/status.
// Query: installation_id (positive GitHub installation id).
//
//	200 {"ready":true,"tenant":{"id":"acme","display_name":"Acme"}}  — onboarded
//	200 {"ready":false}                                             — not yet (keeps polling)
//	400 missing/invalid installation_id
//	503 data layer disabled or store error
func (h *Handler) SignupStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	enc := func(status int, body any) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}
	rawID := r.URL.Query().Get("installation_id")
	if rawID == "" {
		enc(http.StatusBadRequest, map[string]string{"error": "installation_id query param required"})
		return
	}
	id, err := strconv.ParseInt(rawID, 10, 64)
	if err != nil || id <= 0 {
		enc(http.StatusBadRequest, map[string]string{"error": "installation_id must be a positive integer"})
		return
	}
	if h.store == nil {
		enc(http.StatusServiceUnavailable, map[string]string{"error": "data layer disabled"})
		return
	}
	tenant, err := h.store.LookupTenantByInstallation(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenant) {
			enc(http.StatusOK, signupStatusResponse{Ready: false})
			return
		}
		h.logger.Warn("signup status lookup", "installation", id, "err", err)
		enc(http.StatusServiceUnavailable, map[string]string{"error": "store unavailable"})
		return
	}
	resp := signupStatusResponse{Ready: true}
	resp.Tenant.ID = tenant.ID
	resp.Tenant.DisplayName = tenant.DisplayName
	enc(http.StatusOK, resp)
}
