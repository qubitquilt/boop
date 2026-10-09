package auth

// BOOP-337: the admin OAuth round trip, driven the way a
// browser drives it.
//
// admin_test.go exercises the handlers directly, which is the
// right level for each rule in isolation. It cannot catch a
// disagreement between the redirect_uri the login handler
// advertises and the route the callback is actually served on,
// because it hands the callback its own path. That
// disagreement is invisible to a unit test and fatal in
// production: GitHub calls back exactly the redirect_uri it was
// given, so a path the receiver does not serve as the admin
// callback never completes a sign-in.
//
// These tests therefore take the redirect_uri off the wire and
// replay it against the FULL route table main.go registers —
// tenant callback and admin callback both — which is the only
// shape that reproduces the collision.

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

// fullAuthMux mirrors the auth route registrations in
// cmd/receiver/main.go, including the TENANT callback on
// /auth/callback. Registering both is the point: the admin
// redirect_uri must not collide with the tenant one.
func (f *adminFixture) fullAuthMux() *http.ServeMux {
	m := http.NewServeMux()
	m.HandleFunc("GET /auth/tenant/{slug}/login", f.h.Login)
	m.HandleFunc("GET /auth/callback", f.h.Callback)
	m.HandleFunc("POST /auth/logout", f.h.Logout)
	m.HandleFunc("GET /auth/admin/login", f.h.AdminLogin)
	m.HandleFunc("GET /auth/admin/callback", f.h.AdminCallback)
	m.HandleFunc("POST /auth/admin/logout", f.h.AdminLogout)
	return m
}

// adminRedirectURIFromLogin drives GET /auth/admin/login and
// returns the redirect_uri the receiver asked GitHub to call
// back, parsed.
func (f *adminFixture) adminRedirectURIFromLogin(t *testing.T) *url.URL {
	t.Helper()
	rec := httptest.NewRecorder()
	f.fullAuthMux().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/auth/admin/login", nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("admin login status = %d, want 302; body=%s", rec.Code, rec.Body.String())
	}
	target, err := url.Parse(rec.Header().Get("Location"))
	if err != nil {
		t.Fatalf("parse authorize target: %v", err)
	}
	raw := target.Query().Get("redirect_uri")
	if raw == "" {
		t.Fatalf("no redirect_uri in authorize target %q", target)
	}
	callback, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("parse redirect_uri %q: %v", raw, err)
	}
	return callback
}

// The admin callback path must be the one main.go routes to
// AdminCallback. Sending GitHub to the admin flow's own
// /auth/callback would land on the TENANT callback, which reads
// boop_oauth_state — a cookie the admin flow never sets — and
// answers 400, so no admin could ever sign in.
func TestAdminLogin_RedirectURIPointsAtTheAdminCallbackRoute(t *testing.T) {
	f := newAdminFixture(t)

	callback := f.adminRedirectURIFromLogin(t)

	if callback.Host != "admin.booppr.com" {
		t.Errorf("redirect_uri host = %q, want the admin origin", callback.Host)
	}
	if callback.Path != "/auth/admin/callback" {
		t.Fatalf("redirect_uri path = %q, want /auth/admin/callback — that is the route main.go serves AdminCallback on; /auth/callback is the tenant flow", callback.Path)
	}
	// Guard the collision explicitly: the tenant callback owns
	// this path, so an admin redirect_uri naming it is a bug
	// even if a future mux happens to answer.
	if callback.Path == "/auth/callback" {
		t.Fatal("admin redirect_uri must not reuse the tenant callback path")
	}
}

// The full round trip: login advertises a redirect_uri, GitHub
// calls back on exactly that path, and the caller is admitted.
// This is the acceptance criterion in test form — "an owner
// signs in and lands on /tenants" — with the callback path
// taken from the wire rather than hardcoded by the test.
func TestAdminCallback_RoundTripFromAdvertisedRedirectURI(t *testing.T) {
	f := newAdminFixture(t)

	// 1. Login: the flow seeds its state cookie and tells GitHub
	// where to come back to.
	login := httptest.NewRecorder()
	f.fullAuthMux().ServeHTTP(login, httptest.NewRequest(http.MethodGet, "/auth/admin/login", nil))
	if login.Code != http.StatusFound {
		t.Fatalf("login status = %d, want 302; body=%s", login.Code, login.Body.String())
	}
	target, err := url.Parse(login.Header().Get("Location"))
	if err != nil {
		t.Fatalf("parse authorize target: %v", err)
	}
	callback, err := url.Parse(target.Query().Get("redirect_uri"))
	if err != nil {
		t.Fatalf("parse redirect_uri: %v", err)
	}
	// The state nonce is minted server-side and travels to
	// GitHub in the authorize query; GitHub echoes it back on
	// the callback. Read the value from the authorize target so
	// the replay carries what GitHub would actually send.
	state := target.Query().Get("state")
	if state == "" {
		t.Fatal("no state in the authorize target")
	}
	stateCookie := respCookieByName(t, login.Result(), adminStateCookieName)
	if stateCookie.Value != state {
		t.Fatalf("state in authorize target = %q, cookie = %q; they must match", state, stateCookie.Value)
	}

	// 2. GitHub redirects the browser to the advertised
	// redirect_uri with ?code= and ?state= appended. Path comes
	// off the wire, cookies from the login response — exactly
	// what a browser would carry.
	req := httptest.NewRequest(http.MethodGet, callback.Path+"?code=abc&state="+url.QueryEscape(state), nil)
	req.Host = callback.Host
	for _, c := range login.Result().Cookies() {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	f.fullAuthMux().ServeHTTP(rec, req)

	if rec.Code != http.StatusFound {
		t.Fatalf("callback at %s status = %d, want 302; body=%s", callback.Path, rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Location"); got != "https://admin.booppr.com/tenants" {
		t.Errorf("landing = %q, want the admin UI's /tenants", got)
	}
	cookie := respCookieByName(t, rec.Result(), AdminSessionCookieName)
	if cookie.Value == "" {
		t.Error("no admin session cookie minted")
	}
	if cookie.Domain != "" {
		t.Errorf("admin cookie must be host-only, got Domain = %q", cookie.Domain)
	}
}

// The exchange must present the SAME redirect_uri the authorize
// step advertised. GitHub rejects the exchange when the two
// differ, so a callback that recomputes the value from a
// different host (or drops it) fails at the token call rather
// than at the receiver's own checks.
func TestAdminCallback_ExchangesTheAdvertisedRedirectURI(t *testing.T) {
	f := newAdminFixture(t)
	callback := f.adminRedirectURIFromLogin(t)

	req := httptest.NewRequest(http.MethodGet, "/auth/admin/callback?code=abc&state="+url.QueryEscape("nonce"), nil)
	req.AddCookie(&http.Cookie{Name: adminStateCookieName, Value: "nonce"})
	f.fullAuthMux().ServeHTTP(httptest.NewRecorder(), req)

	if f.gh.gotRedirectURI == "" {
		t.Fatal("no redirect_uri sent on the code exchange")
	}
	if f.gh.gotRedirectURI != callback.String() {
		t.Errorf("exchange redirect_uri = %q, want the advertised %q", f.gh.gotRedirectURI, callback.String())
	}
}

// BOOP-337's split: the tenant flow keeps its own static
// callback on the tenant origin. Collapsing the admin flow onto
// the tenant callback would not be a cosmetic overlap — it is
// the exact bug the redirect_uri test above pins — so both
// routes are asserted here to stay distinct.
func TestAuthCallbackRoutes_AreDistinct(t *testing.T) {
	f := newAdminFixture(t)

	admin := f.adminRedirectURIFromLogin(t)

	// The tenant flow's callback path, unchanged by BOOP-336.
	if got := f.h.redirectURI(httptest.NewRequest(http.MethodGet, "/auth/tenant/qubitquilt/login", nil)); got != "https://app.booppr.com/auth/callback" {
		t.Errorf("tenant redirect_uri = %q, want https://app.booppr.com/auth/callback", got)
	}
	if admin.Path == "/auth/callback" {
		t.Fatalf("admin and tenant callbacks both resolve to %q", admin.Path)
	}
	if !strings.HasPrefix(admin.Path, "/auth/admin/") {
		t.Errorf("admin redirect_uri path = %q, want it under /auth/admin/", admin.Path)
	}
}