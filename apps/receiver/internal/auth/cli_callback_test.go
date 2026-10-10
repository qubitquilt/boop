package auth

// Tests for the BOOP-289 CLI loopback flow: the cli=1 login
// params, the allow-list gate, the one-time exchange code,
// the cli-callback trade, and the session refresh endpoint.

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// seedCLITenant writes a tenant with the well-known CLI
// client id allowed. With CLI false the allow-list stays
// empty so the 403 path is reachable.
func seedCLITenant(t *testing.T, st *store.Store, slug string, withCLI bool) {
	t.Helper()
	ids := []string{}
	if withCLI {
		ids = []string{store.WellKnownCLIClientID}
	}
	if _, err := st.UpsertTenant(t.Context(), store.Tenant{
		ID:                       slug,
		DisplayName:              slug,
		Plan:                     store.PlanSolo,
		GitHubAppClientID:        "Iv1.test123456",
		GitHubAppClientSecretEnc: []byte("client-secret-plaintext"),
		StorageQuotaGB:           10,
		AllowedCLIClientIDs:      ids,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
}

// runCLILogin drives GET /auth/tenant/<slug>/login with the
// cli=1 query set and returns the recorder plus the three
// cookies Login seeds: the OAuth state, the BOOP-336 tenant
// slug, and the CLI flow context.
func runCLILogin(t *testing.T, f *fixture, slug, clientID, cliState string, port int) (*httptest.ResponseRecorder, *http.Cookie, *http.Cookie, *http.Cookie) {
	t.Helper()
	q := url.Values{
		"cli":       {"1"},
		"client_id": {clientID},
		"state":     {cliState},
		"port":      {itoa(port)},
	}
	w := httptest.NewRecorder()
	f.mux().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/auth/tenant/"+slug+"/login?"+q.Encode(), nil))
	return w, cookieByName(w, oauthStateCookieName), cookieByName(w, oauthTenantCookieName), cookieByName(w, cliFlowCookieName)
}

// runCLICallback drives the static OAuth callback carrying
// every cookie Login set, as the browser would after the
// GitHub hop. BOOP-336 moved the callback off the tenant
// path, so the slug travels in the tenant cookie — the CLI
// leg rides this same route and must keep working through it.
func runCLICallback(t *testing.T, f *fixture, state, tenant, cliFlow *http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	resp := httptest.NewRecorder()
	f.mux().ServeHTTP(resp, callbackRequest(t, "code=the-code&state="+url.QueryEscape(state.Value), state, tenant, cliFlow))
	return resp
}

func itoa(i int) string {
	b, _ := json.Marshal(i)
	return string(b)
}

// The full loopback flow: login (cli=1) → GitHub → callback
// 302s to 127.0.0.1:<port>/callback with a one-time code →
// cli-callback trades {code, state} for a JWT. No session
// cookie is ever set on the browser leg.
//
// BOOP-336 moved the OAuth callback to the static
// /auth/callback and the slug into a cookie. The CLI leg
// rides that same route, so this test is the regression
// cover for the collapse: the tenant resolves from the
// cookie, not a path segment.
func TestCLILoopbackFlow_HappyPath(t *testing.T) {
	f := newFixture(t)
	seedCLITenant(t, f.store, "qubitquilt", true)
	seedMembership(t, f.store, "qubitquilt", 4242, store.RoleAdmin)

	w, state, tenant, cliFlow := runCLILogin(t, f, "qubitquilt", store.WellKnownCLIClientID, "cli-csrf-state", 49152)
	if state == nil || tenant == nil || cliFlow == nil {
		t.Fatalf("login cookies missing: state=%v tenant=%v cliFlow=%v", state != nil, tenant != nil, cliFlow != nil)
	}
	if tenant.Value != "qubitquilt" {
		t.Fatalf("tenant cookie = %q, want qubitquilt", tenant.Value)
	}
	if w.Code != http.StatusFound {
		t.Fatalf("login status = %d", w.Code)
	}

	resp := runCLICallback(t, f, state, tenant, cliFlow)
	if resp.Code != http.StatusFound {
		t.Fatalf("callback status = %d; body=%s", resp.Code, resp.Body.String())
	}
	loc := resp.Header().Get("Location")
	if !startsWith(loc, "http://127.0.0.1:49152/callback?") {
		t.Fatalf("Location = %q, want the loopback URL", loc)
	}
	u, err := url.Parse(loc)
	if err != nil {
		t.Fatalf("parse Location: %v", err)
	}
	code := u.Query().Get("code")
	if code == "" {
		t.Fatal("no exchange code on the loopback redirect")
	}
	if got := u.Query().Get("state"); got != "cli-csrf-state" {
		t.Errorf("loopback state = %q, want the CLI's csrf", got)
	}
	if cookieByName(resp, SessionCookieName) != nil {
		t.Error("CLI mode must not set the session cookie on the browser")
	}

	// Trade the code at cli-callback.
	m := f.mux()
	m.HandleFunc("POST /auth/tenant/{slug}/cli-callback", f.h.CLICallback)
	body, _ := json.Marshal(map[string]string{"code": code, "state": "cli-csrf-state"})
	ex := httptest.NewRecorder()
	m.ServeHTTP(ex, httptest.NewRequest(http.MethodPost, "/auth/tenant/qubitquilt/cli-callback", bytesReader(body)))
	if ex.Code != http.StatusOK {
		t.Fatalf("cli-callback status = %d; body=%s", ex.Code, ex.Body.String())
	}
	var payload struct {
		SessionJWT string `json:"session_jwt"`
		TenantID   string `json:"tenant_id"`
		Role       string `json:"role"`
		ExpiresAt  string `json:"expires_at"`
	}
	if err := json.Unmarshal(ex.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode: %v (%s)", err, ex.Body.String())
	}
	if payload.TenantID != "qubitquilt" || payload.Role != "admin" || payload.SessionJWT == "" || payload.ExpiresAt == "" {
		t.Errorf("payload = %+v", payload)
	}
	claims, err := f.sessions.Verify(payload.SessionJWT)
	if err != nil {
		t.Fatalf("jwt does not verify: %v", err)
	}
	if claims.Subject != "4242" || len(claims.Tenants) != 1 || claims.Tenants[0].ID != "qubitquilt" {
		t.Errorf("claims = sub %q tenants %+v", claims.Subject, claims.Tenants)
	}
}

// The exchange code is single-use: a replay gets a 400 even
// though the first exchange succeeded.
func TestCLICallback_CodeSingleUse(t *testing.T) {
	f := newFixture(t)
	seedCLITenant(t, f.store, "qubitquilt", true)
	seedMembership(t, f.store, "qubitquilt", 4242, store.RoleAdmin)

	_, state, tenant, cliFlow := runCLILogin(t, f, "qubitquilt", store.WellKnownCLIClientID, "cli-csrf-state", 49152)
	resp := runCLICallback(t, f, state, tenant, cliFlow)
	u, err := url.Parse(resp.Header().Get("Location"))
	if err != nil {
		t.Fatalf("parse Location: %v", err)
	}
	code := u.Query().Get("code")

	m := f.mux()
	m.HandleFunc("POST /auth/tenant/{slug}/cli-callback", f.h.CLICallback)
	exchange := func() int {
		body, _ := json.Marshal(map[string]string{"code": code, "state": "cli-csrf-state"})
		ex := httptest.NewRecorder()
		m.ServeHTTP(ex, httptest.NewRequest(http.MethodPost, "/auth/tenant/qubitquilt/cli-callback", bytesReader(body)))
		return ex.Code
	}
	if got := exchange(); got != http.StatusOK {
		t.Fatalf("first exchange = %d, want 200", got)
	}
	if got := exchange(); got != http.StatusBadRequest {
		t.Errorf("replayed exchange = %d, want 400", got)
	}
}

// A state mismatch at cli-callback is a 400: the code is
// bound to the CLI session that started the flow.
func TestCLICallback_StateMismatch(t *testing.T) {
	f := newFixture(t)
	seedCLITenant(t, f.store, "qubitquilt", true)
	seedMembership(t, f.store, "qubitquilt", 4242, store.RoleAdmin)

	_, state, tenant, cliFlow := runCLILogin(t, f, "qubitquilt", store.WellKnownCLIClientID, "cli-csrf-state", 49152)
	resp := runCLICallback(t, f, state, tenant, cliFlow)
	u, _ := url.Parse(resp.Header().Get("Location"))
	code := u.Query().Get("code")

	m := f.mux()
	m.HandleFunc("POST /auth/tenant/{slug}/cli-callback", f.h.CLICallback)
	body, _ := json.Marshal(map[string]string{"code": code, "state": "different-state"})
	ex := httptest.NewRecorder()
	m.ServeHTTP(ex, httptest.NewRequest(http.MethodPost, "/auth/tenant/qubitquilt/cli-callback", bytesReader(body)))
	if ex.Code != http.StatusBadRequest {
		t.Errorf("state mismatch = %d, want 400", ex.Code)
	}
}

// A client id outside tenants.allowed_cli_client_ids is
// refused at login, before the GitHub round trip.
func TestCLILogin_ClientNotAllowed(t *testing.T) {
	f := newFixture(t)
	seedCLITenant(t, f.store, "qubitquilt", false)
	seedMembership(t, f.store, "qubitquilt", 4242, store.RoleAdmin)

	w, state, tenant, cliFlow := runCLILogin(t, f, "qubitquilt", store.WellKnownCLIClientID, "cli-csrf-state", 49152)
	if w.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", w.Code)
	}
	if cliFlow != nil {
		t.Error("no cli flow cookie should be set on a rejected client")
	}
	// The tenant cookie is part of the same rejection: a
	// refused client leaves no callback context behind.
	if state != nil || tenant != nil {
		t.Errorf("flow cookies set on a rejected client: state=%v tenant=%v", state != nil, tenant != nil)
	}
}

// A revoked allow-list also blocks the exchange: the code
// exists but the tenant re-read at cli-callback time wins.
func TestCLICallback_ClientRevokedMidFlow(t *testing.T) {
	f := newFixture(t)
	seedCLITenant(t, f.store, "qubitquilt", true)
	seedMembership(t, f.store, "qubitquilt", 4242, store.RoleAdmin)

	_, state, tenant, cliFlow := runCLILogin(t, f, "qubitquilt", store.WellKnownCLIClientID, "cli-csrf-state", 49152)
	resp := runCLICallback(t, f, state, tenant, cliFlow)
	u, _ := url.Parse(resp.Header().Get("Location"))
	code := u.Query().Get("code")

	// Revoke: the tenant row's allow-list drops the CLI.
	row, err := f.store.GetTenant(t.Context(), "qubitquilt")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	row.AllowedCLIClientIDs = nil
	if _, err := f.store.UpsertTenant(t.Context(), row); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}

	m := f.mux()
	m.HandleFunc("POST /auth/tenant/{slug}/cli-callback", f.h.CLICallback)
	body, _ := json.Marshal(map[string]string{"code": code, "state": "cli-csrf-state"})
	ex := httptest.NewRecorder()
	m.ServeHTTP(ex, httptest.NewRequest(http.MethodPost, "/auth/tenant/qubitquilt/cli-callback", bytesReader(body)))
	if ex.Code != http.StatusForbidden {
		t.Errorf("revoked exchange = %d, want 403", ex.Code)
	}
}

// POST /auth/tenant/<slug>/refresh answers a fresh JWT for
// a valid session; a slug mismatch is a 403.
func TestRefresh_TenantMismatch(t *testing.T) {
	f := newFixture(t)
	seedCLITenant(t, f.store, "qubitquilt", true)
	seedMembership(t, f.store, "qubitquilt", 4242, store.RoleAdmin)
	seedCLITenant(t, f.store, "other", true)
	seedMembership(t, f.store, "other", 4242, store.RoleMember)

	h := f.h
	sessions := f.sessions
	claims, err := sessions.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	// Wire the refresh route the way main.go does.
	m := http.NewServeMux()
	m.HandleFunc("POST /auth/tenant/{slug}/refresh", h.RequireSession(h.Refresh))
	req := httptest.NewRequest(http.MethodPost, "/auth/tenant/other/refresh", nil)
	req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: claims})
	w := httptest.NewRecorder()
	m.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Errorf("mismatched slug = %d, want 403", w.Code)
	}

	req2 := httptest.NewRequest(http.MethodPost, "/auth/tenant/qubitquilt/refresh", nil)
	req2.AddCookie(&http.Cookie{Name: SessionCookieName, Value: claims})
	w2 := httptest.NewRecorder()
	m.ServeHTTP(w2, req2)
	if w2.Code != http.StatusOK {
		t.Fatalf("refresh = %d; body=%s", w2.Code, w2.Body.String())
	}
	var payload struct {
		SessionJWT string `json:"session_jwt"`
		Refreshed  bool   `json:"refreshed"`
		Role       string `json:"role"`
	}
	if err := json.Unmarshal(w2.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode: %v (%s)", err, w2.Body.String())
	}
	if payload.SessionJWT == "" || payload.Role != "admin" {
		t.Errorf("payload = %+v", payload)
	}
}

// bytesReader wraps bytes.NewReader at io.Reader so the
// request bodies read like the CLI's JSON posts.
func bytesReader(b []byte) io.Reader {
	return bytes.NewReader(b)
}

func startsWith(s, prefix string) bool { return len(s) >= len(prefix) && s[:len(prefix)] == prefix }
