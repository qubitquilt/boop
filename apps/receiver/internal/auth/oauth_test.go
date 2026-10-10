package auth

// BOOP-250a: the GitHub OAuth flow tests. The GitHub side
// is a fake githubOAuthAPI so the tests pin the receiver's
// half of the contract: state CSRF check, code exchange
// parameters, membership gate, cookie issue, and the
// redirect targets.

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// fakeGitHubOAuth records the calls the handlers make and
// replays canned answers.
type fakeGitHubOAuth struct {
	authorizeBase string
	token         string
	tokenErr      error
	user          GitHubUser
	userErr       error
	// orgRole is the membership role OrgMembership answers
	// with. "" is the non-member answer (what GitHub reports
	// for a 404 or a pending invite).
	orgRole    string
	orgErr     error
	gotOrg     string
	gotOrgUser string

	gotClientID     string
	gotClientSecret string
	gotCode         string
	gotRedirectURI  string
	gotAccessToken  string
}

func (f *fakeGitHubOAuth) AuthorizeURL(clientID, redirectURI, state string) string {
	q := url.Values{}
	q.Set("client_id", clientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("state", state)
	return f.authorizeBase + "?" + q.Encode()
}

func (f *fakeGitHubOAuth) ExchangeCode(_ context.Context, clientID, clientSecret, code, redirectURI string) (string, error) {
	f.gotClientID, f.gotClientSecret, f.gotCode, f.gotRedirectURI = clientID, clientSecret, code, redirectURI
	if f.tokenErr != nil {
		return "", f.tokenErr
	}
	return f.token, nil
}

func (f *fakeGitHubOAuth) FetchUser(_ context.Context, accessToken string) (GitHubUser, error) {
	f.gotAccessToken = accessToken
	if f.userErr != nil {
		return GitHubUser{}, f.userErr
	}
	return f.user, nil
}

func (f *fakeGitHubOAuth) OrgMembership(_ context.Context, _ string, org, username string) (string, error) {
	f.gotOrg, f.gotOrgUser = org, username
	if f.orgErr != nil {
		return "", f.orgErr
	}
	return f.orgRole, nil
}

// fixture bundles a fully wired auth.Handler over a real
// store + noop KMS + fake GitHub.
type fixture struct {
	h        *Handler
	store    *store.Store
	sessions *SessionManager
	gh       *fakeGitHubOAuth
}

// mux wires the auth routes the way main.go does. The Login
// handler reads r.PathValue("slug"), which only resolves when
// the request passes through a ServeMux pattern — so every
// request in these tests goes through this mux, not direct
// method calls.
//
// BOOP-336: the callback is the static /auth/callback.
func (f *fixture) mux() *http.ServeMux {
	m := http.NewServeMux()
	m.HandleFunc("GET /auth/tenant/{slug}/login", f.h.Login)
	m.HandleFunc("GET /auth/callback", f.h.Callback)
	m.HandleFunc("POST /auth/logout", f.h.Logout)
	return m
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	sessions, err := NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	h, err := NewHandler(Config{
		Sessions:      sessions,
		Store:         st,
		KMS:           kms.NewNoop(),
		PublicBaseURL: "https://boop.example.com",
	}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	gh := &fakeGitHubOAuth{
		authorizeBase: "https://github.com/login/oauth/authorize",
		token:         "gho_test-token",
		user:          GitHubUser{ID: 4242, Login: "alice", AvatarURL: "https://avatars.example.com/alice.png"},
	}
	h.SetGitHubClient(gh)
	return &fixture{h: h, store: st, sessions: sessions, gh: gh}
}

// seedTenant writes the tenant row the OAuth flow reads.
// The noop KMS stores the client secret as plaintext, so
// the fake's recorded client_secret is the exact plaintext
// the handler decrypted.
func seedTenant(t *testing.T, st *store.Store, slug string) {
	t.Helper()
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID:                       slug,
		DisplayName:              slug,
		Plan:                     store.PlanSolo,
		GitHubAppClientID:        "Iv1.test123456",
		GitHubAppClientSecretEnc: []byte("client-secret-plaintext"),
		StorageQuotaGB:           10,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
}

func seedMembership(t *testing.T, st *store.Store, slug string, userID int64, role store.Role) {
	t.Helper()
	if _, err := st.UpsertMembership(context.Background(), store.Membership{
		TenantID:    slug,
		UserID:      userID,
		Role:        role,
		GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed membership: %v", err)
	}
}

func cookieByName(resp *httptest.ResponseRecorder, name string) *http.Cookie {
	for _, c := range resp.Result().Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

// runLogin drives GET /auth/tenant/<slug>/login and returns
// the recorder plus the state cookie it set. The tenant
// cookie BOOP-336 seeds rides alongside it — use loginCookies
// to replay both.
func runLogin(t *testing.T, f *fixture, slug string) (*httptest.ResponseRecorder, *http.Cookie) {
	t.Helper()
	w := httptest.NewRecorder()
	f.mux().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/auth/tenant/"+slug+"/login", nil))
	return w, cookieByName(w, oauthStateCookieName)
}

// loginCookies is the cookie set a browser carries from
// login to callback: the CSRF state plus the BOOP-336 tenant
// slug. Tests that replay them need both or the callback
// rejects the round trip by design.
func loginCookies(t *testing.T, resp *httptest.ResponseRecorder) (state, tenant *http.Cookie) {
	t.Helper()
	state = cookieByName(resp, oauthStateCookieName)
	tenant = cookieByName(resp, oauthTenantCookieName)
	if state == nil {
		t.Fatal("no boop_oauth_state cookie from login")
	}
	if tenant == nil {
		t.Fatal("no boop_oauth_tenant cookie from login")
	}
	return state, tenant
}

// callbackRequest builds the callback GET the way a browser
// would issue it: /auth/callback with the login cookies
// attached.
func callbackRequest(t *testing.T, query string, cookies ...*http.Cookie) *http.Request {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/auth/callback?"+query, nil)
	for _, c := range cookies {
		req.AddCookie(c)
	}
	return req
}

// BOOP-250a: login redirects to GitHub's authorize endpoint
// with the per-tenant client_id, the computed redirect_uri,
// and a CSRF nonce in a short-lived Lax cookie.
func TestLogin_RedirectsToGitHub(t *testing.T) {
	f := newFixture(t)
	seedTenant(t, f.store, "qubitquilt")

	w, state := runLogin(t, f, "qubitquilt")
	if w.Code != http.StatusFound {
		t.Fatalf("status = %d, want 302; body=%s", w.Code, w.Body.String())
	}
	if state == nil {
		t.Fatal("boop_oauth_state cookie not set")
	}
	if state.Value == "" || len(state.Value) < 32 {
		t.Errorf("state nonce too short: %q", state.Value)
	}
	if !state.HttpOnly || !state.Secure {
		t.Error("state cookie must be HttpOnly + Secure")
	}
	if state.SameSite != http.SameSiteLaxMode {
		t.Errorf("state SameSite = %v, want Lax (the callback is a cross-site top-level navigation)", state.SameSite)
	}
	if state.MaxAge != int(oauthStateTTL.Seconds()) {
		t.Errorf("state MaxAge = %d, want %d", state.MaxAge, int(oauthStateTTL.Seconds()))
	}
	if state.Path != "/auth/" {
		t.Errorf("state Path = %q, want /auth/", state.Path)
	}

	loc, err := url.Parse(w.Header().Get("Location"))
	if err != nil {
		t.Fatalf("parse Location: %v", err)
	}
	if loc.Scheme != "https" || loc.Host != "github.com" || loc.Path != "/login/oauth/authorize" {
		t.Errorf("authorize target = %s", loc)
	}
	q := loc.Query()
	if q.Get("client_id") != "Iv1.test123456" {
		t.Errorf("client_id = %q", q.Get("client_id"))
	}
	// BOOP-336: the redirect_uri is the one static
	// /auth/callback — no slug segment, so one registered
	// callback URL serves every tenant.
	if q.Get("redirect_uri") != "https://boop.example.com/auth/callback" {
		t.Errorf("redirect_uri = %q", q.Get("redirect_uri"))
	}
	if q.Get("state") != state.Value {
		t.Errorf("state param = %q, want cookie value %q", q.Get("state"), state.Value)
	}

	// The slug moves into a host-only flow cookie so the
	// callback can resolve the tenant without a per-tenant
	// registered URL.
	tenantCookie := cookieByName(w, oauthTenantCookieName)
	if tenantCookie == nil {
		t.Fatal("boop_oauth_tenant cookie not set")
	}
	if tenantCookie.Value != "qubitquilt" {
		t.Errorf("tenant cookie = %q, want qubitquilt", tenantCookie.Value)
	}
	if !tenantCookie.HttpOnly || !tenantCookie.Secure {
		t.Error("tenant cookie must be HttpOnly + Secure")
	}
	if tenantCookie.SameSite != http.SameSiteLaxMode {
		t.Errorf("tenant cookie SameSite = %v, want Lax", tenantCookie.SameSite)
	}
	if tenantCookie.MaxAge != int(oauthStateTTL.Seconds()) {
		t.Errorf("tenant cookie MaxAge = %d, want %d", tenantCookie.MaxAge, int(oauthStateTTL.Seconds()))
	}
	// Path=/auth/ is load-bearing: a narrower path would be
	// invisible at /auth/callback.
	if tenantCookie.Path != "/auth/" {
		t.Errorf("tenant cookie Path = %q, want /auth/", tenantCookie.Path)
	}
	// Host-only: no Domain attribute, or the cookie would
	// leak across app./admin./api. booppr.com.
	if tenantCookie.Domain != "" {
		t.Errorf("tenant cookie must be host-only, got Domain = %q", tenantCookie.Domain)
	}
}

// BOOP-250a: without PUBLIC_API_URL the redirect_uri falls
// back to the request's own host, honouring X-Forwarded-Proto.
func TestLogin_RedirectURIFromRequest(t *testing.T) {
	f := newFixture(t)
	f.h.cfg.PublicBaseURL = ""
	seedTenant(t, f.store, "qubitquilt")

	req := httptest.NewRequest(http.MethodGet, "http://boop.local/auth/tenant/qubitquilt/login", nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	w := httptest.NewRecorder()
	f.mux().ServeHTTP(w, req)
	if w.Code != http.StatusFound {
		t.Fatalf("status = %d, want 302; body=%s", w.Code, w.Body.String())
	}
	loc, err := url.Parse(w.Header().Get("Location"))
	if err != nil {
		t.Fatalf("parse Location: %v", err)
	}
	if got := loc.Query().Get("redirect_uri"); got != "https://boop.local/auth/callback" {
		t.Errorf("redirect_uri = %q", got)
	}
}

// BOOP-250a: unknown tenant and data-layer-disabled boots
// fail with the right status codes.
func TestLogin_FailureModes(t *testing.T) {
	t.Run("unknown tenant", func(t *testing.T) {
		f := newFixture(t)
		w, state := runLogin(t, f, "ghost")
		if w.Code != http.StatusNotFound {
			t.Errorf("status = %d, want 404", w.Code)
		}
		if state != nil {
			t.Error("state cookie must not be set on failure")
		}
		// The tenant cookie must not be set either: a slug
		// that never resolved to a tenant has no business in
		// the callback context.
		if c := cookieByName(w, oauthTenantCookieName); c != nil {
			t.Errorf("tenant cookie set for an unknown tenant: %+v", c)
		}
	})
	t.Run("no client_id", func(t *testing.T) {
		f := newFixture(t)
		// Store upserts follow the "empty credentials mean
		// no change" contract (see store.UpsertTenant) —
		// matching the BOOP-241 webhook contract where a
		// re-delivered install event must not blank a
		// tenant's OAuth surface. A credential-less row
		// therefore has to be seeded without a prior
		// credentialed upsert.
		if _, err := f.store.UpsertTenant(context.Background(), store.Tenant{
			ID: "legacy-lab", DisplayName: "legacy-lab", Plan: store.PlanSolo,
		}); err != nil {
			t.Fatalf("seed: %v", err)
		}
		w, _ := runLogin(t, f, "legacy-lab")
		if w.Code != http.StatusServiceUnavailable {
			t.Errorf("status = %d, want 503", w.Code)
		}
	})
	t.Run("data layer disabled", func(t *testing.T) {
		sessions, err := NewSessionManager("test-session-jwt-secret")
		if err != nil {
			t.Fatalf("session manager: %v", err)
		}
		h, err := NewHandler(Config{Sessions: sessions}, nil)
		if err != nil {
			t.Fatalf("handler: %v", err)
		}
		w := httptest.NewRecorder()
		h.Login(w, httptest.NewRequest(http.MethodGet, "/auth/tenant/x/login", nil))
		if w.Code != http.StatusServiceUnavailable {
			t.Errorf("status = %d, want 503", w.Code)
		}
	})
}

// BOOP-250a: the callback happy path — state matches, code
// exchanges, user fetch resolves, membership exists, and
// the session cookie carries the exact claim shape with a
// redirect to /t/<slug>/home.
func TestCallback_HappyPath(t *testing.T) {
	f := newFixture(t)
	seedTenant(t, f.store, "qubitquilt")
	seedMembership(t, f.store, "qubitquilt", 4242, store.RoleAdmin)

	w, _ := runLogin(t, f, "qubitquilt")
	if w.Code != http.StatusFound {
		t.Errorf("login sanity: status = %d", w.Code)
	}
	state, tenant := loginCookies(t, w)
	resp := httptest.NewRecorder()
	f.mux().ServeHTTP(resp, callbackRequest(t, "code=the-code&state="+url.QueryEscape(state.Value), state, tenant))

	if resp.Code != http.StatusFound {
		t.Fatalf("status = %d, want 302; body=%s", resp.Code, resp.Body.String())
	}
	if got := resp.Header().Get("Location"); got != "/t/qubitquilt/home" {
		t.Errorf("Location = %q, want /t/qubitquilt/home", got)
	}
	// The GitHub side saw the decrypted secret, the code,
	// and the matching redirect_uri.
	if f.gh.gotClientSecret != "client-secret-plaintext" {
		t.Errorf("client_secret = %q", f.gh.gotClientSecret)
	}
	if f.gh.gotCode != "the-code" {
		t.Errorf("code = %q", f.gh.gotCode)
	}
	if f.gh.gotClientID != "Iv1.test123456" {
		t.Errorf("client_id = %q", f.gh.gotClientID)
	}
	// The exchange sent the SAME static redirect_uri the
	// authorize step registered. A mismatch here is what
	// makes a wrong-slug callback fail closed at GitHub.
	if f.gh.gotRedirectURI != "https://boop.example.com/auth/callback" {
		t.Errorf("redirect_uri = %q", f.gh.gotRedirectURI)
	}
	if f.gh.gotAccessToken != "gho_test-token" {
		t.Errorf("access token = %q", f.gh.gotAccessToken)
	}
	// Session cookie: contract attributes + claim shape.
	sess := cookieByName(resp, SessionCookieName)
	if sess == nil {
		t.Fatal("boop_session cookie not set")
	}
	if !sess.HttpOnly || !sess.Secure || sess.SameSite != http.SameSiteStrictMode || sess.Path != "/" {
		t.Errorf("session cookie attributes = %+v", sess)
	}
	claims, err := f.sessions.Verify(sess.Value)
	if err != nil {
		t.Fatalf("session cookie does not verify: %v", err)
	}
	if claims.Subject != "4242" {
		t.Errorf("sub = %q, want 4242", claims.Subject)
	}
	if len(claims.Tenants) != 1 || claims.Tenants[0].ID != "qubitquilt" || claims.Tenants[0].Role != "admin" {
		t.Errorf("tenants = %+v", claims.Tenants)
	}
	// Both flow cookies are single-use.
	for _, name := range []string{oauthStateCookieName, oauthTenantCookieName} {
		if got := cookieByName(resp, name); got == nil || got.MaxAge >= 0 {
			t.Errorf("%s not cleared: %+v", name, got)
		}
	}
	// Membership profile refresh: avatar from GitHub +
	// last-seen stamped.
	m, err := f.store.GetMembership(context.Background(), "qubitquilt", 4242)
	if err != nil {
		t.Fatalf("membership: %v", err)
	}
	if m.AvatarURL != "https://avatars.example.com/alice.png" {
		t.Errorf("avatar = %q", m.AvatarURL)
	}
	if m.LastSeenAt == nil {
		t.Error("last_seen_at not stamped")
	}
}

// BOOP-250a: a GitHub user without a membership row gets
// the 403 "not a member" page and — critically — no session
// cookie.
func TestCallback_NotMember(t *testing.T) {
	f := newFixture(t)
	seedTenant(t, f.store, "qubitquilt")
	f.gh.user = GitHubUser{ID: 999999, Login: "mallory"}

	w, _ := runLogin(t, f, "qubitquilt")
	state, tenant := loginCookies(t, w)
	resp := httptest.NewRecorder()
	f.mux().ServeHTTP(resp, callbackRequest(t, "code=the-code&state="+url.QueryEscape(state.Value), state, tenant))

	if resp.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", resp.Code)
	}
	body := resp.Body.String()
	if !strings.Contains(body, "Not a member") || !strings.Contains(body, "qubitquilt") {
		t.Errorf("body missing not-a-member copy: %q", body)
	}
	if cookieByName(resp, SessionCookieName) != nil {
		t.Error("session cookie must not be issued to a non-member")
	}
}

// BOOP-250a: CSRF — a missing, mismatched, or replayed
// state fails closed. BOOP-336 adds the tenant cookie to the
// set of things that must be present.
func TestCallback_StateChecks(t *testing.T) {
	t.Run("mismatch", func(t *testing.T) {
		f := newFixture(t)
		seedTenant(t, f.store, "qubitquilt")
		w, _ := runLogin(t, f, "qubitquilt")
		state, tenant := loginCookies(t, w)
		resp := httptest.NewRecorder()
		f.mux().ServeHTTP(resp, callbackRequest(t, "code=the-code&state=attacker-nonce", state, tenant))
		if resp.Code != http.StatusBadRequest {
			t.Errorf("status = %d, want 400", resp.Code)
		}
	})
	t.Run("no cookie", func(t *testing.T) {
		f := newFixture(t)
		seedTenant(t, f.store, "qubitquilt")
		runLogin(t, f, "qubitquilt") // cookie exists in a browser, not on this request
		resp := httptest.NewRecorder()
		f.mux().ServeHTTP(resp, callbackRequest(t, "code=the-code&state=whatever"))
		if resp.Code != http.StatusBadRequest {
			t.Errorf("status = %d, want 400", resp.Code)
		}
	})
	t.Run("no code", func(t *testing.T) {
		f := newFixture(t)
		seedTenant(t, f.store, "qubitquilt")
		w, _ := runLogin(t, f, "qubitquilt")
		state, tenant := loginCookies(t, w)
		resp := httptest.NewRecorder()
		f.mux().ServeHTTP(resp, callbackRequest(t, "state="+url.QueryEscape(state.Value), state, tenant))
		if resp.Code != http.StatusBadRequest {
			t.Errorf("status = %d, want 400", resp.Code)
		}
		if w.Code != http.StatusFound {
			t.Errorf("login sanity: status = %d", w.Code)
		}
	})
	// BOOP-336: a callback with no tenant cookie is a 400, not
	// a fall-through to some default tenant. The slug selects
	// which App credentials the code is exchanged against, so
	// guessing one would be an authentication bypass, not a
	// cosmetic gap.
	t.Run("no tenant cookie", func(t *testing.T) {
		f := newFixture(t)
		seedTenant(t, f.store, "qubitquilt")
		seedMembership(t, f.store, "qubitquilt", 4242, store.RoleAdmin)
		w, _ := runLogin(t, f, "qubitquilt")
		state, _ := loginCookies(t, w)
		resp := httptest.NewRecorder()
		// State is valid; only the tenant cookie is missing.
		f.mux().ServeHTTP(resp, callbackRequest(t, "code=the-code&state="+url.QueryEscape(state.Value), state))
		if resp.Code != http.StatusBadRequest {
			t.Errorf("status = %d, want 400", resp.Code)
		}
		if cookieByName(resp, SessionCookieName) != nil {
			t.Error("no session may be minted without the tenant context")
		}
		// Nothing was exchanged: a missing tenant must not
		// reach GitHub at all.
		if f.gh.gotCode != "" {
			t.Errorf("code exchanged despite the missing tenant cookie: %q", f.gh.gotCode)
		}
	})
	// The slug cannot be forged from the query string: the
	// callback reads it only from the host-only cookie a
	// Login on this browser wrote.
	t.Run("tenant is not read from the query", func(t *testing.T) {
		f := newFixture(t)
		seedTenant(t, f.store, "qubitquilt")
		w, _ := runLogin(t, f, "qubitquilt")
		state, tenant := loginCookies(t, w)
		resp := httptest.NewRecorder()
		// A state-valid callback carrying ?slug= of another
		// tenant in the URL changes nothing.
		f.mux().ServeHTTP(resp, callbackRequest(t,
			"code=the-code&state="+url.QueryEscape(state.Value)+"&slug=michaelruelas", state, tenant))
		if resp.Code == http.StatusNotFound {
			t.Fatal("query slug must not select the tenant")
		}
		if tenant.Value != "qubitquilt" {
			t.Errorf("tenant cookie mutated: %q", tenant.Value)
		}
	})
}

// BOOP-250a: GitHub-side failures surface as 502, unknown
// tenants as 404, missing credentials as 503.
func TestCallback_FailureModes(t *testing.T) {
	type env struct {
		f      *fixture
		state  *http.Cookie
		tenant *http.Cookie
	}
	setup := func(t *testing.T) *env {
		f := newFixture(t)
		seedTenant(t, f.store, "qubitquilt")
		seedMembership(t, f.store, "qubitquilt", 4242, store.RoleAdmin)
		w, _ := runLogin(t, f, "qubitquilt")
		state, tenant := loginCookies(t, w)
		return &env{f: f, state: state, tenant: tenant}
	}
	call := func(e *env, code string) *httptest.ResponseRecorder {
		query := "state=" + url.QueryEscape(e.state.Value)
		if code != "" {
			query = "code=" + code + "&" + query
		}
		resp := httptest.NewRecorder()
		e.f.mux().ServeHTTP(resp, callbackRequest(t, query, e.state, e.tenant))
		return resp
	}
	t.Run("token exchange fails", func(t *testing.T) {
		e := setup(t)
		e.f.gh.tokenErr = errors.New("github down")
		if resp := call(e, "the-code"); resp.Code != http.StatusBadGateway {
			t.Errorf("status = %d, want 502", resp.Code)
		}
	})
	t.Run("user fetch fails", func(t *testing.T) {
		e := setup(t)
		e.f.gh.userErr = errors.New("user fetch failed")
		if resp := call(e, "the-code"); resp.Code != http.StatusBadGateway {
			t.Errorf("status = %d, want 502", resp.Code)
		}
	})
	t.Run("zero user id", func(t *testing.T) {
		e := setup(t)
		e.f.gh.user = GitHubUser{Login: "alice"}
		if resp := call(e, "the-code"); resp.Code != http.StatusBadGateway {
			t.Errorf("status = %d, want 502", resp.Code)
		}
	})
	t.Run("unknown tenant in the cookie", func(t *testing.T) {
		f := newFixture(t)
		seedTenant(t, f.store, "qubitquilt")
		// A login for a real tenant, then the tenant cookie
		// is swapped for one naming a tenant that is gone.
		w, _ := runLogin(t, f, "qubitquilt")
		state, _ := loginCookies(t, w)
		stale := &http.Cookie{Name: oauthTenantCookieName, Value: "ghost"}
		resp := httptest.NewRecorder()
		f.mux().ServeHTTP(resp, callbackRequest(t, "code=the-code&state="+url.QueryEscape(state.Value), state, stale))
		if resp.Code != http.StatusNotFound {
			t.Errorf("status = %d, want 404", resp.Code)
		}
	})
	t.Run("no encrypted secret", func(t *testing.T) {
		f := newFixture(t)
		if _, err := f.store.UpsertTenant(context.Background(), store.Tenant{
			ID: "qubitquilt", DisplayName: "qubitquilt", Plan: store.PlanSolo,
			GitHubAppClientID: "Iv1.test123456",
		}); err != nil {
			t.Fatalf("seed: %v", err)
		}
		seedMembership(t, f.store, "qubitquilt", 4242, store.RoleAdmin)
		w, _ := runLogin(t, f, "qubitquilt")
		state, tenant := loginCookies(t, w)
		resp := httptest.NewRecorder()
		f.mux().ServeHTTP(resp, callbackRequest(t, "code=the-code&state="+url.QueryEscape(state.Value), state, tenant))
		if resp.Code != http.StatusServiceUnavailable {
			t.Errorf("status = %d, want 503", resp.Code)
		}
	})
}

// NewHandler requires the session manager.
func TestNewHandler_RequiresSessions(t *testing.T) {
	if _, err := NewHandler(Config{}, nil); err == nil {
		t.Error("nil Sessions should fail")
	}
}
