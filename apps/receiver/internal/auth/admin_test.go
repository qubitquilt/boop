package auth

// BOOP-279a: the admin SSO flow tests. The IdP side is a
// fake adminOIDCAPI so the tests pin the receiver's half of
// the contract: state + nonce CSRF checks, the
// platform_admins gate (sub OR verified email), the 403
// page for non-admins, the boop_admin_session cookie, the
// RequireSession fallback that admits it for /api/admin/*,
// and the logout revocation.

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// fakeAdminOIDC records the calls the handlers make and
// replays canned answers.
type fakeAdminOIDC struct {
	authorizeBase string
	identity      adminOIDCIdentity
	exchangeErr   error

	gotRedirectURI string
	gotState       string
	gotNonce       string
	gotCode        string
}

func (f *fakeAdminOIDC) AuthorizeURL(redirectURI, state, nonce string) (string, error) {
	f.gotRedirectURI, f.gotState, f.gotNonce = redirectURI, state, nonce
	q := url.Values{}
	q.Set("client_id", "test-client")
	q.Set("redirect_uri", redirectURI)
	q.Set("state", state)
	q.Set("nonce", nonce)
	return f.authorizeBase + "?" + q.Encode(), nil
}

func (f *fakeAdminOIDC) ExchangeIDToken(_ context.Context, code, redirectURI, nonce string) (adminOIDCIdentity, error) {
	f.gotCode, f.gotRedirectURI = code, redirectURI
	if f.exchangeErr != nil {
		return adminOIDCIdentity{}, f.exchangeErr
	}
	return f.identity, nil
}

// adminFixture bundles a fully wired auth.Handler over a
// real store + a tenant session manager + an admin session
// manager + the fake IdP.
type adminFixture struct {
	h             *Handler
	store         *store.Store
	sessions      *SessionManager
	adminSessions *SessionManager
	oidc          *fakeAdminOIDC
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

func newAdminFixture(t *testing.T) *adminFixture {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "boop.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	sessions, err := NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	adminSessions, err := NewSessionManager("test-admin-session-jwt-secret")
	if err != nil {
		t.Fatalf("admin session manager: %v", err)
	}
	h, err := NewHandler(Config{
		Sessions:        sessions,
		AdminSessions:   adminSessions,
		Store:           st,
		PublicBaseURL:   "https://boop.example.com",
		AdminOIDCIssuer: "https://idp.example.com",
	}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	oidc := &fakeAdminOIDC{authorizeBase: "https://idp.example.com/authorize"}
	h.cfg.AdminOIDCClient = oidc
	return &adminFixture{h: h, store: st, sessions: sessions, adminSessions: adminSessions, oidc: oidc}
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

func (f *adminFixture) setIdentity(sub, email string) {
	f.oidc.identity = adminOIDCIdentity{Subject: sub, Email: email, EmailVerified: email != "", Name: "Ada Admin"}
}

// runAdminCallback drives login → callback with the fake
// IdP and returns the callback response + the minted admin
// session token ("" when none was set).
func (f *adminFixture) runAdminCallback(t *testing.T, returnPath string) (*http.Response, string) {
	t.Helper()
	login := f.get(t, "/auth/admin/login?return="+url.QueryEscape(returnPath))
	if login.StatusCode != http.StatusFound {
		t.Fatalf("login status = %d, want 302", login.StatusCode)
	}
	// A browser replays EVERY cookie the login set (state,
	// nonce, and — when a ?return= was seeded — the return
	// flow cookie); the callback consumes all three.
	cbReq := httptest.NewRequest(http.MethodGet,
		"/auth/admin/callback?code=abc&state="+url.QueryEscape(login.Cookies()[0].Value), nil)
	for _, c := range login.Cookies() {
		cbReq.AddCookie(c)
	}
	state, nonce := login.Cookies()[0], login.Cookies()[1]
	if state.Name != adminStateCookieName || nonce.Name != adminNonceCookieName {
		t.Fatalf("flow cookies = %s,%s", state.Name, nonce.Name)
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

func TestAdminLogin_RedirectsWithStateAndNonce(t *testing.T) {
	f := newAdminFixture(t)

	resp := f.get(t, "/auth/admin/login?return=/tenants")
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("login status = %d, want 302", resp.StatusCode)
	}
	target, err := url.Parse(resp.Header.Get("Location"))
	if err != nil {
		t.Fatalf("parse location: %v", err)
	}
	if target.Host != "idp.example.com" {
		t.Fatalf("authorize host = %q, want idp.example.com", target.Host)
	}
	stateCookie := respCookieByName(t, resp, adminStateCookieName)
	nonceCookie := respCookieByName(t, resp, adminNonceCookieName)
	if target.Query().Get("state") != stateCookie.Value {
		t.Fatal("authorize state != state cookie")
	}
	if target.Query().Get("nonce") != nonceCookie.Value {
		t.Fatal("authorize nonce != nonce cookie")
	}
	if f.oidc.gotRedirectURI != "https://boop.example.com/auth/admin/callback" {
		t.Fatalf("redirect_uri = %q, want the PUBLIC_API_URL-derived callback", f.oidc.gotRedirectURI)
	}
}

func TestAdminLogin_UnsafeReturnRejected(t *testing.T) {
	f := newAdminFixture(t)
	if resp := f.get(t, "/auth/admin/login?return=https://evil.example"); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unsafe return status = %d, want 400", resp.StatusCode)
	}
}

func TestAdminLogin_UnconfiguredIssuer(t *testing.T) {
	f := newAdminFixture(t)
	f.h.cfg.AdminOIDCClient = nil
	f.h.cfg.AdminOIDCIssuer = ""

	if resp := f.get(t, "/auth/admin/login"); resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured login status = %d, want 503", resp.StatusCode)
	}
}

// The email-seeded row (placeholder sub, docs/operations.md
// shape) matches on verified email; the callback mints the
// session, lands on the ?return= path, and the row adopts
// the caller's sub.
func TestAdminCallback_EmailSeededAdmin_SetsCookieAndRedirects(t *testing.T) {
	f := newAdminFixture(t)
	if _, err := f.store.UpsertPlatformAdmin(context.Background(), store.PlatformAdmin{
		OIDCSub: "email:ada@example.com", Email: "ada@example.com", AddedBy: "manual",
	}); err != nil {
		t.Fatalf("seed email admin: %v", err)
	}
	f.setIdentity("sub-123", "ada@example.com")
	// The ?return= round trip rides a flow cookie (the IdP
	// never echoes the param): login seeds it, the callback
	// consumes it. A distinctive path proves the transport.
	resp, token := f.runAdminCallback(t, "/tenants/acme")
	if resp.StatusCode != http.StatusFound {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("callback status = %d, want 302 (body %s)", resp.StatusCode, body)
	}
	if loc := resp.Header.Get("Location"); loc != "/tenants/acme" {
		t.Fatalf("landing = %q, want /tenants/acme", loc)
	}
	// The return cookie is cleared after use.
	for _, c := range resp.Cookies() {
		if c.Name == adminReturnCookieName && c.MaxAge > 0 {
			t.Fatal("return flow cookie not cleared")
		}
	}
	cookie := respCookieByName(t, resp, AdminSessionCookieName)
	if cookie.MaxAge != int(SessionJWTTTL.Seconds()) {
		t.Fatalf("admin cookie MaxAge = %d, want %d", cookie.MaxAge, int(SessionJWTTTL.Seconds()))
	}
	claims, err := f.adminSessions.Verify(token)
	if err != nil {
		t.Fatalf("admin cookie verify: %v", err)
	}
	if claims.Subject != "sub-123" || !claims.PlatformAdmin {
		t.Fatalf("admin claims = %+v, want sub-123 + platform_admin", claims)
	}
	// The email row adopted the caller's sub.
	admin, err := f.store.GetPlatformAdmin(context.Background(), "sub-123")
	if err != nil {
		t.Fatalf("adopted sub lookup: %v", err)
	}
	if admin.Email != "ada@example.com" {
		t.Fatalf("admin email = %q, want ada@example.com", admin.Email)
	}
}

func TestAdminCallback_SubMatchedAdmin(t *testing.T) {
	f := newAdminFixture(t)
	if _, err := f.store.UpsertPlatformAdmin(context.Background(), store.PlatformAdmin{
		OIDCSub: "sub-777", Email: "ada@example.com", DisplayName: "Ada Admin", AddedBy: "manual",
	}); err != nil {
		t.Fatalf("seed platform admin: %v", err)
	}
	f.setIdentity("sub-777", "ada@example.com")
	resp, _ := f.runAdminCallback(t, "")
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("callback status = %d, want 302", resp.StatusCode)
	}
	// No ?return= falls to the default landing.
	if got := resp.Header.Get("Location"); got != "/tenants" {
		t.Fatalf("landing = %q, want default /tenants", got)
	}
	// added_by is preserved across the login's identity refresh.
	admin, err := f.store.GetPlatformAdmin(context.Background(), "sub-777")
	if err != nil {
		t.Fatalf("reload admin: %v", err)
	}
	if admin.AddedBy != "manual" || admin.DisplayName != "Ada Admin" {
		t.Fatalf("admin row = %+v, want added_by preserved", admin)
	}
}

func TestAdminCallback_NonAdminGets403Page(t *testing.T) {
	f := newAdminFixture(t)
	f.setIdentity("sub-999", "eve@example.com")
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

// An UNVERIFIED email must never match a platform_admins
// row seeded by email.
func TestAdminCallback_UnverifiedEmailDoesNotMatch(t *testing.T) {
	f := newAdminFixture(t)
	if _, err := f.store.UpsertPlatformAdmin(context.Background(), store.PlatformAdmin{
		OIDCSub: "email:eve@example.com", Email: "eve@example.com", AddedBy: "manual",
	}); err != nil {
		t.Fatalf("seed email admin: %v", err)
	}
	f.oidc.identity = adminOIDCIdentity{Subject: "sub-999", Email: "eve@example.com", EmailVerified: false}
	resp, _ := f.runAdminCallback(t, "")
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("callback status = %d, want 403 for unverified email", resp.StatusCode)
	}
}

func TestAdminCallback_BadState(t *testing.T) {
	f := newAdminFixture(t)
	if _, err := f.store.UpsertPlatformAdmin(context.Background(), store.PlatformAdmin{OIDCSub: "sub-777"}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "/auth/admin/callback?code=abc&state=wrong", nil)
	req.AddCookie(&http.Cookie{Name: adminStateCookieName, Value: "right"})
	if resp := f.serve(t, req); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad state status = %d, want 400", resp.StatusCode)
	}
}

func TestAdminCallback_ExchangeError(t *testing.T) {
	f := newAdminFixture(t)
	f.oidc.exchangeErr = errors.New("idp down")
	resp, _ := f.runAdminCallback(t, "")
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("callback status = %d, want 502", resp.StatusCode)
	}
}

func TestRequireSession_AdminCookieFallsBack(t *testing.T) {
	f := newAdminFixture(t)
	if _, err := f.store.UpsertPlatformAdmin(context.Background(), store.PlatformAdmin{OIDCSub: "sub-777"}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	f.setIdentity("sub-777", "ada@example.com")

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
	tok, err := f.adminSessions.MintAdminSession("sub-777")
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
	tok, err := f.adminSessions.MintAdminSession("sub-777")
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

// TestAdminOIDCClient_EndToEnd exercises the PRODUCTION
// adminOIDCClient (go-oidc discovery, code exchange,
// RS256 ID-token verification, nonce check) against a
// minimal fake IdP — the interface fakes above skip this
// wiring by design.
func TestAdminOIDCClient_EndToEnd(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa key: %v", err)
	}
	jwks := fmt.Sprintf(`{"keys":[{"kty":"RSA","kid":"t1","use":"sig","alg":"RS256","n":"%s","e":"%s"}]}`,
		base64.RawURLEncoding.EncodeToString(key.PublicKey.N.Bytes()),
		base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.PublicKey.E)).Bytes()))

	mux := http.NewServeMux()
	// go-oidc pins the issuer to the discovery document's
	// issuer claim, so it must be the test server's own URL
	// (assigned right after NewServer, before any request
	// arrives).
	var idpURL string
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"issuer":                idpURL,
			"authorization_endpoint": idpURL + "/authorize",
			"token_endpoint":        idpURL + "/token",
			"jwks_uri":              idpURL + "/keys",
			"userinfo_endpoint":     idpURL + "/userinfo",
		})
	})
	mux.HandleFunc("/keys", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(jwks))
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.FormValue("code") != "good-code" {
			http.Error(w, "bad code", http.StatusBadRequest)
			return
		}
		now := time.Now()
		claims := jwt.MapClaims{
			"iss": idpURL, "aud": "test-client", "sub": "sub-42",
			"email": "ada@idp.test", "email_verified": true, "name": "Ada",
			"nonce": "nonce-9", "iat": now.Unix(), "exp": now.Add(time.Hour).Unix(),
		}
		tok := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
		tok.Header["kid"] = "t1"
		signed, err := tok.SignedString(key)
		if err != nil {
			t.Fatalf("sign id_token: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"access_token": "at-1", "id_token": signed, "token_type": "Bearer",
		})
	})
	idp := httptest.NewServer(mux)
	t.Cleanup(idp.Close)
	idpURL = idp.URL

	client := newAdminOIDCClient(idp.URL, "test-client", "test-secret")

	authorizeURL, err := client.AuthorizeURL("https://app.test/auth/admin/callback", "state-1", "nonce-9")
	if err != nil {
		t.Fatalf("authorize url: %v", err)
	}
	if !strings.Contains(authorizeURL, "nonce=nonce-9") || !strings.Contains(authorizeURL, "state=state-1") {
		t.Fatalf("authorize url missing state/nonce: %s", authorizeURL)
	}
	identity, err := client.ExchangeIDToken(context.Background(), "good-code", "https://app.test/auth/admin/callback", "nonce-9")
	if err != nil {
		t.Fatalf("exchange: %v", err)
	}
	if identity.Subject != "sub-42" || identity.Email != "ada@idp.test" || !identity.EmailVerified || identity.Name != "Ada" {
		t.Fatalf("identity = %+v", identity)
	}
	// A wrong nonce is rejected even with a valid signature.
	if _, err := client.ExchangeIDToken(context.Background(), "good-code", "https://app.test/auth/admin/callback", "nonce-wrong"); err == nil {
		t.Fatal("wrong nonce accepted")
	}
}
