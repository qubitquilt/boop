package auth

// BOOP-337: the admin sign-in flow tests. The GitHub side is
// the same fakeGitHubOAuth the tenant flow uses, so the tests
// pin the receiver's half of the contract: the state CSRF
// check, the org-ownership admission rule, the 403 page for
// non-owners, the boop_admin_session cookie, the
// RequireSession fallback that admits it for /api/admin/*,
// and the logout revocation.

import (
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// adminFixture bundles a fully wired auth.Handler over a
// real store + a tenant session manager + an admin session
// manager + the fake GitHub.
type adminFixture struct {
	h             *Handler
	store         *store.Store
	sessions      *SessionManager
	adminSessions *SessionManager
	gh            *fakeGitHubOAuth
}

func (f *adminFixture) mux() *http.ServeMux {
	m := http.NewServeMux()
	m.HandleFunc("GET /auth/admin/login", f.h.AdminLogin)
	m.HandleFunc("GET /auth/admin/callback", f.h.AdminCallback)
	m.HandleFunc("POST /auth/admin/logout", f.h.AdminLogout)
	m.HandleFunc("GET /api/admin/tenants", f.h.RequireSession(f.h.RequirePlatformAdmin(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("tenants-list"))
	})))
	return m
}

// serve runs one request through the mux the way main.go
// wires it. Recorders (not httptest servers) so the 302s
// are observed, not followed.
func (f *adminFixture) serve(t *testing.T, req *http.Request) *http.Response {
	t.Helper()
	rec := httptest.NewRecorder()
	f.mux().ServeHTTP(rec, req)
	return rec.Result()
}

// get is a convenience for cookie-less GETs.
func (f *adminFixture) get(t *testing.T, path string) *http.Response {
	t.Helper()
	return f.serve(t, httptest.NewRequest(http.MethodGet, path, nil))
}

// adminFixtureConfig is the wired admin config. PublicBaseURL
// is deliberately the TENANT origin (app.booppr.com) and
// AdminUIURL the ADMIN one (admin.booppr.com) — the pair
// BOOP-337 has to tell apart. A test that leaks the admin
// redirect_uri onto PublicBaseURL is the bug the ticket
// names.
func adminFixtureConfig(sessions, adminSessions *SessionManager, st *store.Store) Config {
	return Config{
		Sessions:                sessions,
		AdminSessions:           adminSessions,
		Store:                   st,
		PublicBaseURL:           "https://app.booppr.com",
		AdminUIURL:              "https://admin.booppr.com",
		AdminGitHubClientID:     "Iv1.adminclient",
		AdminGitHubClientSecret: "admin-client-secret",
	}
}

func newAdminFixture(t *testing.T) *adminFixture {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	sessions, err := NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	adminSessions, err := NewSessionManager("test-admin-session-jwt-secret")
	if err != nil {
		t.Fatalf("admin session manager: %v", err)
	}
	h, err := NewHandler(adminFixtureConfig(sessions, adminSessions, st), slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	gh := &fakeGitHubOAuth{
		authorizeBase: "https://github.com/login/oauth/authorize",
		token:         "gho_admin-token",
		user:          GitHubUser{ID: 90210, Login: "ada", AvatarURL: "https://avatars.example.com/ada.png"},
		orgRole:       adminOrgRoleAdmin,
	}
	h.SetGitHubClient(gh)
	return &adminFixture{h: h, store: st, sessions: sessions, adminSessions: adminSessions, gh: gh}
}

func respCookieByName(t *testing.T, resp *http.Response, name string) *http.Cookie {
	t.Helper()
	for _, c := range resp.Cookies() {
		if c.Name == name {
			return c
		}
	}
	t.Fatalf("cookie %q not set in response", name)
	return nil
}

// runAdminCallback drives login → callback with the fake
// GitHub and returns the callback response + the minted
// admin session token ("" when none was set).
func (f *adminFixture) runAdminCallback(t *testing.T, returnPath string) (*http.Response, string) {
	t.Helper()
	login := f.get(t, "/auth/admin/login?return="+url.QueryEscape(returnPath))
	if login.StatusCode != http.StatusFound {
		t.Fatalf("login status = %d, want 302", login.StatusCode)
	}
	// A browser replays EVERY cookie the login set (state and
	// — when a ?return= was seeded — the return flow cookie);
	// the callback consumes both.
	var state *http.Cookie
	cbReq := httptest.NewRequest(http.MethodGet,
		"/auth/admin/callback?code=abc&state="+url.QueryEscape(login.Cookies()[0].Value), nil)
	for _, c := range login.Cookies() {
		cbReq.AddCookie(c)
		if c.Name == adminStateCookieName {
			state = c
		}
	}
	if state == nil {
		t.Fatalf("no %s cookie from login", adminStateCookieName)
	}
	resp := f.serve(t, cbReq)
	token := ""
	for _, c := range resp.Cookies() {
		if c.Name == AdminSessionCookieName {
			token = c.Value
		}
	}
	return resp, token
}

func TestAdminLogin_RedirectsToGitHub(t *testing.T) {
	f := newAdminFixture(t)

	resp := f.get(t, "/auth/admin/login?return=/tenants")
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("login status = %d, want 302", resp.StatusCode)
	}
	target, err := url.Parse(resp.Header.Get("Location"))
	if err != nil {
		t.Fatalf("parse location: %v", err)
	}
	if target.Host != "github.com" || target.Path != "/login/oauth/authorize" {
		t.Fatalf("authorize target = %s, want github.com/login/oauth/authorize", target)
	}
	stateCookie := respCookieByName(t, resp, adminStateCookieName)
	if target.Query().Get("state") != stateCookie.Value {
		t.Fatal("authorize state != state cookie")
	}
	// The admin flow uses the BoopPr App's OAuth client, the
	// same pair the tenant flow and the signup install use.
	if got := target.Query().Get("client_id"); got != "Iv1.adminclient" {
		t.Errorf("client_id = %q, want the App's OAuth client id", got)
	}
	// BOOP-337: the redirect_uri comes from the ADMIN origin on
	// the ADMIN path. Pointing it at PublicBaseURL (the tenant
	// origin) is the bug the ticket calls out — GitHub would call
	// the admin console back on app.booppr.com. Pointing it at
	// the tenant path /auth/callback is the same class of bug on
	// the same host: GitHub would deliver the admin callback to
	// the tenant Callback handler, which answers 400. See
	// admin_route_test.go, which drives the round trip off the
	// wire rather than hardcoding the path.
	if got := target.Query().Get("redirect_uri"); got != "https://admin.booppr.com"+AdminCallbackPath {
		t.Fatalf("redirect_uri = %q, want the admin-origin admin callback", got)
	}
	// No nonce: GitHub OAuth has no ID token to check one
	// against, so a nonce cookie would be unread.
	for _, c := range resp.Cookies() {
		if strings.Contains(c.Name, "nonce") {
			t.Errorf("unexpected nonce cookie %q", c.Name)
		}
	}
}

// Without BOOP_ADMIN_UI_URL the admin redirect_uri falls back
// to the request's own host, honouring X-Forwarded-Proto.
func TestAdminLogin_RedirectURIFallsBackToRequestHost(t *testing.T) {
	f := newAdminFixture(t)
	f.h.cfg.AdminUIURL = ""

	req := httptest.NewRequest(http.MethodGet, "http://boop.local/auth/admin/login", nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	resp := f.serve(t, req)
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("login status = %d, want 302", resp.StatusCode)
	}
	target, err := url.Parse(resp.Header.Get("Location"))
	if err != nil {
		t.Fatalf("parse location: %v", err)
	}
	if got := target.Query().Get("redirect_uri"); got != "https://boop.local"+AdminCallbackPath {
		t.Errorf("redirect_uri = %q, want the request-host fallback", got)
	}
}

func TestAdminLogin_UnsafeReturnRejected(t *testing.T) {
	f := newAdminFixture(t)
	if resp := f.get(t, "/auth/admin/login?return=https://evil.example"); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unsafe return status = %d, want 400", resp.StatusCode)
	}
}

// BOOP-337: the OIDC coordinates are gone. An unconfigured
// flow is missing the GitHub client id/secret or the admin
// session signer, and each of those 503s the login route —
// without an IdP to discover and without any IdP-specific
// configuration in the picture.
func TestAdminLogin_Unconfigured(t *testing.T) {
	cases := map[string]func(*Handler){
		"no github client id": func(h *Handler) { h.cfg.AdminGitHubClientID = "" },
		"no github secret":    func(h *Handler) { h.cfg.AdminGitHubClientSecret = "" },
		"no admin sessions":   func(h *Handler) { h.cfg.AdminSessions = nil },
	}
	for name, break_ := range cases {
		t.Run(name, func(t *testing.T) {
			f := newAdminFixture(t)
			break_(f.h)
			if resp := f.get(t, "/auth/admin/login"); resp.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("unconfigured login status = %d, want 503", resp.StatusCode)
			}
			if resp := f.get(t, "/auth/admin/callback?code=abc"); resp.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("unconfigured callback status = %d, want 503", resp.StatusCode)
			}
		})
	}
}

// BOOP-337: an owner of the admin org signs in, gets the
// boop_admin_session cookie, and lands on the ?return= path.
// Admission is the org membership check alone — no
// platform_admins row is read or written.
func TestAdminCallback_OrgOwnerSignsIn(t *testing.T) {
	f := newAdminFixture(t)

	resp, token := f.runAdminCallback(t, "/tenants/acme")
	if resp.StatusCode != http.StatusFound {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("callback status = %d, want 302 (body %s)", resp.StatusCode, body)
	}
	// The ?return= round trip rides a flow cookie (GitHub
	// never echoes the param): login seeds it, the callback
	// consumes it. A distinctive path proves the transport.
	if loc := resp.Header.Get("Location"); loc != "/tenants/acme" {
		t.Fatalf("landing = %q, want /tenants/acme", loc)
	}
	for _, c := range resp.Cookies() {
		if c.Name == adminReturnCookieName && c.MaxAge > 0 {
			t.Fatal("return flow cookie not cleared")
		}
	}
	cookie := respCookieByName(t, resp, AdminSessionCookieName)
	if cookie.MaxAge != int(SessionJWTTTL.Seconds()) {
		t.Fatalf("admin cookie MaxAge = %d, want %d", cookie.MaxAge, int(SessionJWTTTL.Seconds()))
	}
	// The admin cookie is host-only: no Domain, or it would
	// reach api. / app. / the marketing site.
	if cookie.Domain != "" {
		t.Errorf("admin cookie must be host-only, got Domain = %q", cookie.Domain)
	}
	claims, err := f.adminSessions.Verify(token)
	if err != nil {
		t.Fatalf("admin cookie verify: %v", err)
	}
	// The sub is the GitHub user id — the same identity shape
	// the tenant session carries.
	if claims.Subject != "90210" {
		t.Fatalf("admin sub = %q, want the GitHub user id 90210", claims.Subject)
	}
	if !claims.PlatformAdmin {
		t.Fatal("platform_admin claim not stamped")
	}
	// The exchange and the membership check both ran on the
	// fresh token, against the admin org, for the signed-in
	// user.
	if f.gh.gotOrg != adminOrg {
		t.Errorf("org checked = %q, want %q", f.gh.gotOrg, adminOrg)
	}
	if f.gh.gotOrgUser != "ada" {
		t.Errorf("membership checked for %q, want ada", f.gh.gotOrgUser)
	}
	if f.gh.gotAccessToken != "gho_admin-token" {
		t.Errorf("org check token = %q, want the fresh access token", f.gh.gotAccessToken)
	}
}

// Without a ?return= the landing is the admin UI's /tenants.
func TestAdminCallback_DefaultLanding(t *testing.T) {
	f := newAdminFixture(t)
	resp, _ := f.runAdminCallback(t, "")
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("callback status = %d, want 302", resp.StatusCode)
	}
	if got := resp.Header.Get("Location"); got != "https://admin.booppr.com/tenants" {
		t.Fatalf("landing = %q, want the admin UI's /tenants", got)
	}

	// With no BOOP_ADMIN_UI_URL configured the landing stays
	// same-origin, which is what the BOOP-279d proxy shape
	// expects.
	f.h.cfg.AdminUIURL = ""
	resp, _ = f.runAdminCallback(t, "")
	if got := resp.Header.Get("Location"); got != "/tenants" {
		t.Fatalf("same-origin landing = %q, want /tenants", got)
	}
}

// A GitHub user who does not own the admin org gets the 403
// page, and the admin UI is never reached.
func TestAdminCallback_NonOwnerGets403Page(t *testing.T) {
	f := newAdminFixture(t)
	f.gh.orgRole = "member"
	resp, _ := f.runAdminCallback(t, "")
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("callback status = %d, want 403", resp.StatusCode)
	}
	body, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(body), "Not a platform admin") {
		t.Fatalf("403 page missing title: %s", body)
	}
	for _, c := range resp.Cookies() {
		if c.Name == AdminSessionCookieName {
			t.Fatal("403 page must not set the admin session cookie")
		}
	}
}

// A signed-in user with NO membership at all (GitHub answers
// 404, which the client reports as role "") is denied the same
// way.
func TestAdminCallback_NoOrgMembershipGets403(t *testing.T) {
	f := newAdminFixture(t)
	f.gh.orgRole = ""
	resp, _ := f.runAdminCallback(t, "")
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("callback status = %d, want 403 for a non-member", resp.StatusCode)
	}
}

// A GitHub API failure on the membership check is a 502, not a
// 403 and never a pass: the receiver cannot admit or deny from
// an unknown answer, and failing open would hand the admin
// console to anyone GitHub would not confirm.
func TestAdminCallback_OrgLookupFailsClosed(t *testing.T) {
	f := newAdminFixture(t)
	f.gh.orgErr = errors.New("github down")
	resp, _ := f.runAdminCallback(t, "")
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("callback status = %d, want 502", resp.StatusCode)
	}
	for _, c := range resp.Cookies() {
		if c.Name == AdminSessionCookieName {
			t.Fatal("no admin session may be minted when the org check is unknown")
		}
	}
}

// BOOP-337: platform_admins is no longer the admission source.
// An owner with no row at all signs in, and a stale row does
// not grant access to a non-owner.
func TestAdminCallback_PlatformAdminsTableNotConsumed(t *testing.T) {
	t.Run("owner needs no row", func(t *testing.T) {
		f := newAdminFixture(t)
		resp, token := f.runAdminCallback(t, "")
		if resp.StatusCode != http.StatusFound || token == "" {
			t.Fatalf("owner with no platform_admins row: status %d, token_minted %v", resp.StatusCode, token != "")
		}
	})
	t.Run("row does not admit a non-owner", func(t *testing.T) {
		f := newAdminFixture(t)
		// A leftover row from the old OIDC flow grants
		// nothing on its own.
		if _, err := f.store.UpsertPlatformAdmin(t.Context(), store.PlatformAdmin{
			OIDCSub: "999999", Email: "eve@example.com", AddedBy: "manual",
		}); err != nil {
			t.Fatalf("seed stale admin row: %v", err)
		}
		f.gh.user = GitHubUser{ID: 999999, Login: "eve"}
		f.gh.orgRole = "member"
		resp, _ := f.runAdminCallback(t, "")
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("stale row admitted a non-owner: status %d, want 403", resp.StatusCode)
		}
	})
}

func TestAdminCallback_BadState(t *testing.T) {
	f := newAdminFixture(t)
	req := httptest.NewRequest(http.MethodGet, "/auth/admin/callback?code=abc&state=wrong", nil)
	req.AddCookie(&http.Cookie{Name: adminStateCookieName, Value: "right"})
	if resp := f.serve(t, req); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad state status = %d, want 400", resp.StatusCode)
	}
	// A tampered state never reaches GitHub.
	if f.gh.gotCode != "" {
		t.Errorf("code exchanged despite the bad state: %q", f.gh.gotCode)
	}
}

func TestAdminCallback_MissingCode(t *testing.T) {
	f := newAdminFixture(t)
	req := httptest.NewRequest(http.MethodGet, "/auth/admin/callback?state=right", nil)
	req.AddCookie(&http.Cookie{Name: adminStateCookieName, Value: "right"})
	if resp := f.serve(t, req); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing code status = %d, want 400", resp.StatusCode)
	}
}

func TestAdminCallback_GitHubFailures(t *testing.T) {
	t.Run("token exchange fails", func(t *testing.T) {
		f := newAdminFixture(t)
		f.gh.tokenErr = errors.New("github down")
		if resp, _ := f.runAdminCallback(t, ""); resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502", resp.StatusCode)
		}
	})
	t.Run("user fetch fails", func(t *testing.T) {
		f := newAdminFixture(t)
		f.gh.userErr = errors.New("user fetch failed")
		if resp, _ := f.runAdminCallback(t, ""); resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502", resp.StatusCode)
		}
	})
	t.Run("zero user id", func(t *testing.T) {
		f := newAdminFixture(t)
		f.gh.user = GitHubUser{Login: "ada"}
		if resp, _ := f.runAdminCallback(t, ""); resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502", resp.StatusCode)
		}
	})
}

func TestRequireSession_AdminCookieFallsBack(t *testing.T) {
	f := newAdminFixture(t)

	_, adminToken := f.runAdminCallback(t, "/tenants")
	if adminToken == "" {
		t.Fatal("no admin session token minted")
	}

	// The admin cookie alone admits the /api/admin/* surface.
	req := httptest.NewRequest(http.MethodGet, "/api/admin/tenants", nil)
	req.AddCookie(&http.Cookie{Name: AdminSessionCookieName, Value: adminToken})
	if resp := f.serve(t, req); resp.StatusCode != http.StatusOK {
		t.Fatalf("admin api with admin cookie status = %d, want 200", resp.StatusCode)
	}

	// No cookie at all → 401.
	if resp := f.get(t, "/api/admin/tenants"); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("admin api anonymous status = %d, want 401", resp.StatusCode)
	}

	// A tenant cookie that verifies but carries no
	// platform_admin claim → 403 (the tenant cookie
	// verified, so the admin fallback never runs).
	tok, err := f.sessions.Mint("acme", 4242, store.RoleMember)
	if err != nil {
		t.Fatalf("mint tenant token: %v", err)
	}
	req3 := httptest.NewRequest(http.MethodGet, "/api/admin/tenants", nil)
	req3.AddCookie(&http.Cookie{Name: SessionCookieName, Value: tok})
	if resp := f.serve(t, req3); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("admin api with tenant cookie status = %d, want 403", resp.StatusCode)
	}
}

func TestAdminLogout_RevokesAndClears(t *testing.T) {
	f := newAdminFixture(t)
	tok, err := f.adminSessions.MintAdminSession("90210")
	if err != nil {
		t.Fatalf("mint admin session: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/auth/admin/logout", nil)
	req.AddCookie(&http.Cookie{Name: AdminSessionCookieName, Value: tok})
	resp := f.serve(t, req)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("logout status = %d, want 200", resp.StatusCode)
	}
	// The jti is revoked: the same token no longer verifies.
	if _, err := f.adminSessions.Verify(tok); err == nil {
		t.Fatal("revoked admin token still verifies")
	}
	// The clear cookie is expired.
	cleared := false
	for _, c := range resp.Cookies() {
		if c.Name == AdminSessionCookieName && c.MaxAge < 0 {
			cleared = true
		}
	}
	if !cleared {
		t.Fatal("logout did not clear the admin cookie")
	}
}

func TestAdminSessionToken_CrossSecretRejected(t *testing.T) {
	f := newAdminFixture(t)
	tok, err := f.adminSessions.MintAdminSession("90210")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	// An admin token must not verify under the TENANT
	// manager (distinct secret) — the two surfaces never
	// cross.
	if _, err := f.sessions.Verify(tok); err == nil {
		t.Fatal("admin token verified under the tenant secret")
	}
}

func TestSafeReturnPath(t *testing.T) {
	cases := []struct{ in, want string }{
		{"/tenants", "/tenants"},
		{"/tenants/acme", "/tenants/acme"},
		{"/metrics/errors", "/metrics/errors"},
		{"https://evil.example/tenants", ""},
		{"//evil.example/tenants", ""},
		{"/etc/passwd", ""},
		{"", ""},
		{"tenants", ""},
	}
	for _, tc := range cases {
		if got := safeReturnPath(tc.in); got != tc.want {
			t.Errorf("safeReturnPath(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// OrgMembership is the admission primitive the admin flow
// depends on, so it is tested against the PRODUCTION client
// rather than only through the interface fake: an org owner
// answers "admin", a plain member answers "member", and a
// non-member (GitHub 404) answers "".
func TestOrgMembership_ProductionClient(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/orgs/"+adminOrg+"/memberships/ada", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"state":"active","role":"admin"}`)
	})
	mux.HandleFunc("/orgs/"+adminOrg+"/memberships/bob", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"state":"active","role":"member"}`)
	})
	mux.HandleFunc("/orgs/"+adminOrg+"/memberships/carol", func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "Not Found", http.StatusNotFound)
	})
	mux.HandleFunc("/orgs/"+adminOrg+"/memberships/dave", func(w http.ResponseWriter, _ *http.Request) {
		// A pending invitation is not membership.
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"state":"pending","role":"admin"}`)
	})
	mux.HandleFunc("/orgs/"+adminOrg+"/memberships/erin", func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	// The endpoint is passed in rather than assigned to a field
	// after construction — same rule the receiver follows at boot.
	eps, err := github.FromBase(srv.URL)
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	client := newGitHubOAuthClient(eps)
	client.client = srv.Client()

	for _, tc := range []struct {
		user string
		want string
	}{
		{"ada", adminOrgRoleAdmin},
		{"bob", "member"},
		{"carol", ""},
		// A pending invite must NOT answer admin.
		{"dave", ""},
	} {
		got, err := client.OrgMembership(t.Context(), "gho_tok", adminOrg, tc.user)
		if err != nil {
			t.Fatalf("%s: %v", tc.user, err)
		}
		if got != tc.want {
			t.Errorf("%s role = %q, want %q", tc.user, got, tc.want)
		}
	}
	// A real API error is an error, so the callback fails
	// closed with a 502 instead of admitting the caller.
	if _, err := client.OrgMembership(t.Context(), "gho_tok", adminOrg, "erin"); err == nil {
		t.Error("500 must surface as an error, not an empty role")
	}
}
