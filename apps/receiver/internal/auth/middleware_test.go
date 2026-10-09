package auth

// BOOP-250d/e + 250c: the RequireSession middleware, the
// refresh-on-use pass, /api/me, and logout.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// newMiddlewareFixture builds a Handler whose session
// manager runs on a controllable clock. No store is wired —
// the middleware, /api/me, and logout never touch it.
func newMiddlewareFixture(t *testing.T) (*Handler, *SessionManager, time.Time) {
	t.Helper()
	sessions, err := NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	// Anchor at the real wall clock (truncated to seconds:
	// jwt.NumericDate only carries second precision) so the
	// minted tokens verify against the library's own clock.
	now := time.Now().UTC().Truncate(time.Second)
	sessions.SetNow(func() time.Time { return now })
	h, err := NewHandler(Config{Sessions: sessions}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	return h, sessions, now
}

// mintCookie produces a request carrying the given session
// token as the boop_session cookie. method selects GET (the
// API surface) or POST (logout).
func mintCookie(method, token string) *http.Request {
	req := httptest.NewRequest(method, "/api/me", nil)
	req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: token})
	return req
}

// BOOP-250d: missing / invalid / revoked cookies are all
// 401 and never reach the wrapped handler.
func TestRequireSession_GatesAccess(t *testing.T) {
	h, sessions, _ := newMiddlewareFixture(t)
	reached := false
	wrapped := h.RequireSession(func(http.ResponseWriter, *http.Request) { reached = true })

	// No cookie.
	w := httptest.NewRecorder()
	wrapped(w, httptest.NewRequest(http.MethodGet, "/api/me", nil))
	if w.Code != http.StatusUnauthorized {
		t.Errorf("no cookie: status = %d, want 401", w.Code)
	}
	// Garbage cookie.
	w = httptest.NewRecorder()
	wrapped(w, mintCookie(http.MethodGet, "not-a-jwt"))
	if w.Code != http.StatusUnauthorized {
		t.Errorf("garbage cookie: status = %d, want 401", w.Code)
	}
	// Wrong-signature cookie.
	other, err := NewSessionManager("another-secret")
	if err != nil {
		t.Fatalf("other manager: %v", err)
	}
	foreign, err := other.Mint("qubitquilt", 1, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint foreign: %v", err)
	}
	w = httptest.NewRecorder()
	wrapped(w, mintCookie(http.MethodGet, foreign))
	if w.Code != http.StatusUnauthorized {
		t.Errorf("foreign cookie: status = %d, want 401", w.Code)
	}
	// Revoked cookie.
	tok, err := sessions.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	claims, err := sessions.Verify(tok)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	sessions.Revoke(claims.ID, claims.ExpiresAt.Time)
	w = httptest.NewRecorder()
	wrapped(w, mintCookie(http.MethodGet, tok))
	if w.Code != http.StatusUnauthorized {
		t.Errorf("revoked cookie: status = %d, want 401", w.Code)
	}
	if reached {
		t.Error("handler must not run on any rejected request")
	}
}

// BOOP-250d: a valid session attaches the verified claims
// to the request context.
func TestRequireSession_AttachesClaims(t *testing.T) {
	h, sessions, _ := newMiddlewareFixture(t)
	tok, err := sessions.Mint("qubitquilt", 4242, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	var got SessionClaims
	var ok bool
	var adminSurface bool
	wrapped := h.RequireSession(func(w http.ResponseWriter, r *http.Request) {
		got, ok = ClaimsFromContext(r.Context())
		adminSurface = AdminSurfaceFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	})
	w := httptest.NewRecorder()
	wrapped(w, mintCookie(http.MethodGet, tok))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	if !ok {
		t.Fatal("claims not on context")
	}
	if got.Subject != "4242" {
		t.Errorf("sub = %q, want 4242", got.Subject)
	}
	if len(got.Tenants) != 1 || got.Tenants[0].ID != "qubitquilt" || got.Tenants[0].Role != "member" {
		t.Errorf("tenants = %+v", got.Tenants)
	}
	if adminSurface {
		t.Error("a tenant cookie must not report the admin surface")
	}
}

// BOOP-337: the surface flag records WHICH cookie verified, not
// the subject's shape. Both surfaces mint a GitHub user id, so
// an audit reader must be able to tell an admin action from a
// tenant action even though the subject is numeric in both
// cases.
func TestRequireSession_RecordsAdminSurface(t *testing.T) {
	h, _, _ := newMiddlewareFixture(t)
	adminSessions, err := NewSessionManager("test-admin-session-secret")
	if err != nil {
		t.Fatalf("admin session manager: %v", err)
	}
	h.cfg.AdminSessions = adminSessions

	adminTok, err := adminSessions.MintAdminSession("90210")
	if err != nil {
		t.Fatalf("mint admin: %v", err)
	}
	tenantTok, err := h.cfg.Sessions.Mint("qubitquilt", 90210, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint tenant: %v", err)
	}

	var gotAdmin bool
	var gotSub string
	wrapped := h.RequireSession(func(w http.ResponseWriter, r *http.Request) {
		gotAdmin = AdminSurfaceFromContext(r.Context())
		claims, _ := ClaimsFromContext(r.Context())
		gotSub = claims.Subject
		w.WriteHeader(http.StatusOK)
	})

	// Same subject, same numeric shape, different surface.
	adminReq := httptest.NewRequest(http.MethodGet, "/api/admin/tenants", nil)
	adminReq.AddCookie(&http.Cookie{Name: AdminSessionCookieName, Value: adminTok})
	wrapped(httptest.NewRecorder(), adminReq)
	if !gotAdmin {
		t.Error("admin cookie must report the admin surface")
	}
	if gotSub != "90210" {
		t.Errorf("admin sub = %q, want 90210", gotSub)
	}

	wrapped(httptest.NewRecorder(), mintCookie(http.MethodGet, tenantTok))
	if gotAdmin {
		t.Error("tenant cookie must report the tenant surface even with the same subject")
	}

	// No middleware means no surface — the zero value reads as
	// the tenant surface.
	if AdminSurfaceFromContext(context.Background()) {
		t.Error("an unattached context must not claim the admin surface")
	}
}

// BOOP-250e: a token inside the refresh window gets a fresh
// cookie with a fresh jti; a token outside the window gets
// none.
func TestRequireSession_RefreshOnUse(t *testing.T) {
	h, sessions, now := newMiddlewareFixture(t)

	// Fresh token: 24h of life, no refresh.
	tok, err := sessions.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	wrapped := h.RequireSession(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	w := httptest.NewRecorder()
	wrapped(w, mintCookie(http.MethodGet, tok))
	if cookieByName(w, SessionCookieName) != nil {
		t.Error("fresh token must not be refreshed")
	}

	// Age the clock 19h: 5h left, inside the window.
	oldJTI, err := sessions.Verify(tok)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	sessions.SetNow(func() time.Time { return now.Add(19 * time.Hour) })
	w = httptest.NewRecorder()
	wrapped(w, mintCookie(http.MethodGet, tok))
	refreshed := cookieByName(w, SessionCookieName)
	if refreshed == nil {
		t.Fatal("aged token must be refreshed (new boop_session cookie)")
	}
	if refreshed.Value == tok {
		t.Error("refreshed cookie value must be a new token")
	}
	newClaims, err := sessions.Verify(refreshed.Value)
	if err != nil {
		t.Fatalf("refreshed token does not verify: %v", err)
	}
	if newClaims.ID == oldJTI.ID {
		t.Error("refreshed token must carry a fresh jti")
	}
	if newClaims.Subject != "4242" || len(newClaims.Tenants) != 1 {
		t.Errorf("refreshed claims = %+v", newClaims)
	}
}

// BOOP-250 exit criterion: /api/me returns the JWT claims.
func TestMe_ReturnsClaims(t *testing.T) {
	h, sessions, _ := newMiddlewareFixture(t)
	tok, err := sessions.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	w := httptest.NewRecorder()
	h.RequireSession(h.Me)(w, mintCookie(http.MethodGet, tok))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode /api/me body: %v", err)
	}
	if body["sub"] != "4242" {
		t.Errorf("sub = %v, want 4242", body["sub"])
	}
	if body["jti"] == "" || body["jti"] == nil {
		t.Error("jti missing from /api/me")
	}
	if _, ok := body["exp"]; !ok {
		t.Error("exp missing from /api/me")
	}
	if _, ok := body["iat"]; !ok {
		t.Error("iat missing from /api/me")
	}
	tenants, ok := body["tenants"].([]any)
	if !ok || len(tenants) != 1 {
		t.Fatalf("tenants = %v", body["tenants"])
	}
	first, _ := tenants[0].(map[string]any)
	if first["id"] != "qubitquilt" || first["role"] != "admin" {
		t.Errorf("tenants[0] = %v", tenants[0])
	}

	// Without the middleware the handler refuses.
	w2 := httptest.NewRecorder()
	h.Me(w2, httptest.NewRequest(http.MethodGet, "/api/me", nil))
	if w2.Code != http.StatusUnauthorized {
		t.Errorf("bare /api/me: status = %d, want 401", w2.Code)
	}
}

// BOOP-250c: logout revokes the jti and clears the cookie;
// the same token cannot be replayed afterwards.
func TestLogout_RevokesAndClears(t *testing.T) {
	h, sessions, _ := newMiddlewareFixture(t)
	tok, err := sessions.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if _, err := sessions.Verify(tok); err != nil {
		t.Fatalf("pre-logout verify: %v", err)
	}

	w := httptest.NewRecorder()
	h.Logout(w, mintCookie(http.MethodPost, tok))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	cleared := cookieByName(w, SessionCookieName)
	if cleared == nil || cleared.MaxAge >= 0 {
		t.Errorf("session cookie not cleared: %+v", cleared)
	}
	if _, err := sessions.Verify(tok); err == nil || !strings.Contains(err.Error(), "revoked") {
		t.Errorf("replayed token after logout: err = %v, want revoked", err)
	}
}

// Logout without a cookie is a clean 200 + clear (an
// already-logged-out browser hitting the endpoint again).
func TestLogout_NoCookie(t *testing.T) {
	h, _, _ := newMiddlewareFixture(t)
	w := httptest.NewRecorder()
	h.Logout(w, httptest.NewRequest(http.MethodPost, "/auth/logout", nil))
	if w.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", w.Code)
	}
	if cookieByName(w, SessionCookieName) == nil {
		t.Error("clear-cookie header missing")
	}
}

// Logout is POST-only: a GET is a 405 (and a cross-site
// prefetch cannot log a user out).
func TestLogout_PostOnly(t *testing.T) {
	h, _, _ := newMiddlewareFixture(t)
	w := httptest.NewRecorder()
	h.Logout(w, httptest.NewRequest(http.MethodGet, "/auth/logout", nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Errorf("status = %d, want 405", w.Code)
	}
	if got := w.Header().Get("Allow"); got != http.MethodPost {
		t.Errorf("Allow = %q, want POST", got)
	}
}

// --- BOOP-251: RBAC middleware, membership cache, platform
// --- admin claim. The RBAC fixture reuses the session
// --- fixture's manager and adds a real store.

// newRBACFixture seeds two tenants: acme (user 4242 admin,
// user 777 member) and other (user 888 admin). User 999 is
// in no tenant.
func newRBACFixture(t *testing.T) (*Handler, *SessionManager, *store.Store) {
	t.Helper()
	h, sessions, _ := newMiddlewareFixture(t)
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	h.cfg.Store = st
	ctx := context.Background()
	for _, tc := range []struct {
		id, name string
	}{
		{"acme", "Acme Corp"},
		{"other", "Other Inc"},
	} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{ID: tc.id, DisplayName: tc.name, Plan: store.PlanSolo}); err != nil {
			t.Fatalf("seed tenant %s: %v", tc.id, err)
		}
	}
	for _, m := range []store.Membership{
		{TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice"},
		{TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob"},
		{TenantID: "other", UserID: 888, Role: store.RoleAdmin, GitHubLogin: "carol"},
	} {
		if _, err := st.UpsertMembership(ctx, m); err != nil {
			t.Fatalf("seed membership %+v: %v", m, err)
		}
	}
	return h, sessions, st
}

// rbacMatrix is the BOOP-251b matrix verbatim: every
// /api/tenants/<id>/* shape and the minimum role it
// admits. The middleware under test is the same one
// main.go wraps the real endpoints in; the next handler is
// a 200 stub because the payloads belong to BOOP-273/274.
var rbacMatrix = []struct {
	method  string
	pattern string
	min     store.Role
}{
	{http.MethodGet, "/api/tenants/{id}", store.RoleMember},
	{http.MethodGet, "/api/tenants/{id}/runs", store.RoleMember},
	{http.MethodGet, "/api/tenants/{id}/prs", store.RoleMember},
	{http.MethodGet, "/api/tenants/{id}/reports", store.RoleMember},
	{http.MethodPost, "/api/tenants/{id}/runs/{rid}/feedback", store.RoleMember},
	{http.MethodPost, "/api/tenants/{id}/prs/{owner}/{name}/{pr}/review", store.RoleMember},
	{http.MethodGet, "/api/tenants/{id}/config", store.RoleMember},
	{http.MethodPatch, "/api/tenants/{id}/config/{field}", store.RoleAdmin},
	{http.MethodPost, "/api/tenants/{id}/members", store.RoleAdmin},
	{http.MethodPatch, "/api/tenants/{id}/members/{uid}", store.RoleAdmin},
	{http.MethodDelete, "/api/tenants/{id}/members/{uid}", store.RoleAdmin},
	{http.MethodPost, "/api/tenants/{id}/repos", store.RoleAdmin},
	{http.MethodGet, "/api/tenants/{id}/audit", store.RoleMember},
}

// BOOP-251 exit criterion, row by row: a member sees the
// tenant; only an admin mutates it; a non-member gets 403
// everywhere; an unauthenticated caller gets 401 (from the
// outer RequireSession the matrix test composes).
func TestRequireTenantRole_RBACMatrix(t *testing.T) {
	h, sessions, _ := newRBACFixture(t)

	ok := func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}
	mux := http.NewServeMux()
	for _, row := range rbacMatrix {
		mux.HandleFunc(row.method+" "+row.pattern, h.RequireSession(h.RequireTenantRole(row.min, ok)))
	}

	adminTok, err := sessions.Mint("acme", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint admin: %v", err)
	}
	memberTok, err := sessions.Mint("acme", 777, store.RoleMember)
	if err != nil {
		t.Fatalf("mint member: %v", err)
	}
	outsiderTok, err := sessions.Mint("other", 999, store.RoleMember)
	if err != nil {
		t.Fatalf("mint outsider: %v", err)
	}

	// A concrete URL per pattern (values are irrelevant to
	// the middleware; the {id} segment is what it reads).
	paths := map[string]string{
		"GET /api/tenants/{id}":                                 "/api/tenants/acme",
		"GET /api/tenants/{id}/runs":                            "/api/tenants/acme/runs",
		"GET /api/tenants/{id}/prs":                             "/api/tenants/acme/prs",
		"GET /api/tenants/{id}/reports":                         "/api/tenants/acme/reports",
		"POST /api/tenants/{id}/runs/{rid}/feedback":            "/api/tenants/acme/runs/run-1/feedback",
		"POST /api/tenants/{id}/prs/{owner}/{name}/{pr}/review": "/api/tenants/acme/prs/acme/boop/7/review",
		"GET /api/tenants/{id}/config":                          "/api/tenants/acme/config",
		"PATCH /api/tenants/{id}/config/{field}":                "/api/tenants/acme/config/persona",
		"POST /api/tenants/{id}/members":                        "/api/tenants/acme/members",
		"PATCH /api/tenants/{id}/members/{uid}":                 "/api/tenants/acme/members/777",
		"DELETE /api/tenants/{id}/members/{uid}":                "/api/tenants/acme/members/777",
		"POST /api/tenants/{id}/repos":                          "/api/tenants/acme/repos",
		"GET /api/tenants/{id}/audit":                           "/api/tenants/acme/audit",
	}

	for _, row := range rbacMatrix {
		path := paths[row.method+" "+row.pattern]
		req := func(tok string) *http.Request {
			r := httptest.NewRequest(row.method, path, nil)
			if tok != "" {
				r.AddCookie(&http.Cookie{Name: SessionCookieName, Value: tok})
			}
			return r
		}
		assert := func(name, tok string, want int) {
			t.Helper()
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, req(tok))
			if w.Code != want {
				t.Errorf("%s %s as %s: status = %d, want %d", row.method, path, name, w.Code, want)
			}
		}
		assert("admin", adminTok, http.StatusOK)
		if row.min == store.RoleMember {
			assert("member", memberTok, http.StatusOK)
		} else {
			assert("member (insufficient)", memberTok, http.StatusForbidden)
		}
		assert("non-member", outsiderTok, http.StatusForbidden)
		assert("no session", "", http.StatusUnauthorized)
	}
}

// BOOP-251a: the 60s cache keeps an RBAC decision stable
// across TTL — in both directions. A removed member keeps
// access until expiry; a newly added member is rejected
// until expiry. This is the documented trade, not a bug.
func TestRequireTenantRole_CacheTTL(t *testing.T) {
	h, sessions, st := newRBACFixture(t)
	now := time.Now().UTC().Truncate(time.Second)
	h.rbac.SetNow(func() time.Time { return now })

	ok := func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tenants/{id}", h.RequireSession(h.RequireTenantRole(store.RoleMember, ok)))

	call := func(tok string) int {
		req := httptest.NewRequest(http.MethodGet, "/api/tenants/acme", nil)
		req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: tok})
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		return w.Code
	}

	// Member in good standing: 200, cached.
	memberTok, err := sessions.Mint("acme", 777, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if got := call(memberTok); got != http.StatusOK {
		t.Fatalf("pre-removal: status = %d, want 200", got)
	}

	// Remove the membership. Within the TTL the cached
	// decision still admits the caller.
	ctx := context.Background()
	if err := st.RemoveMembership(ctx, "acme", 777); err != nil {
		t.Fatalf("remove membership: %v", err)
	}
	if got := call(memberTok); got != http.StatusOK {
		t.Errorf("within TTL after removal: status = %d, want 200 (cached)", got)
	}

	// Past the TTL the removal is visible.
	h.rbac.SetNow(func() time.Time { return now.Add(rbacCacheTTL + time.Second) })
	if got := call(memberTok); got != http.StatusForbidden {
		t.Errorf("past TTL after removal: status = %d, want 403", got)
	}

	// Negative caching: re-add the membership. The cached
	// "no membership" answer still denies until expiry.
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob",
	}); err != nil {
		t.Fatalf("re-add membership: %v", err)
	}
	if got := call(memberTok); got != http.StatusForbidden {
		t.Errorf("within TTL after re-add: status = %d, want 403 (cached negative)", got)
	}
	h.rbac.SetNow(func() time.Time { return now.Add(2*rbacCacheTTL + 2*time.Second) })
	if got := call(memberTok); got != http.StatusOK {
		t.Errorf("past TTL after re-add: status = %d, want 200", got)
	}
}

// A non-member (and an unknown tenant) get the same 403 —
// the endpoint surface must not reveal which tenant ids
// exist.
func TestRequireTenantRole_UnknownTenantUniform403(t *testing.T) {
	h, sessions, _ := newRBACFixture(t)
	ok := func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tenants/{id}", h.RequireSession(h.RequireTenantRole(store.RoleMember, ok)))

	tok, err := sessions.Mint("other", 888, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	for _, path := range []string{"/api/tenants/ghost-tenant", "/api/tenants/acme"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: tok})
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Errorf("%s: status = %d, want 403", path, w.Code)
		}
	}
}

// Store failure fails closed: after the store is closed the
// middleware 403s instead of letting a lookup error open a
// window.
func TestRequireTenantRole_StoreFailureFailsClosed(t *testing.T) {
	h, sessions, st := newRBACFixture(t)
	ok := func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tenants/{id}", h.RequireSession(h.RequireTenantRole(store.RoleMember, ok)))

	tok, err := sessions.Mint("acme", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/tenants/acme", nil)
	req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: tok})
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403 (fail closed)", w.Code)
	}
}

// BOOP-251a: the LRU evicts the least recently used entry
// once the map is at capacity, and a recently used entry
// survives.
func TestRBACCache_LRUEviction(t *testing.T) {
	c := newRBACCache()
	now := time.Now().UTC()
	c.SetNow(func() time.Time { return now })

	for i := 0; i < rbacCacheMax; i++ {
		c.put(rbacKey{userID: int64(i), tenantID: "t"}, store.RoleMember)
	}
	// Touch the oldest key so it becomes most recently used.
	if _, ok := c.get(rbacKey{userID: 0, tenantID: "t"}); !ok {
		t.Fatal("sanity: key 0 should be cached")
	}
	// One more insert: the LRU tail (key 1) is evicted.
	c.put(rbacKey{userID: int64(rbacCacheMax), tenantID: "t"}, store.RoleMember)
	if _, ok := c.get(rbacKey{userID: 1, tenantID: "t"}); ok {
		t.Error("key 1 should have been evicted (LRU tail)")
	}
	if _, ok := c.get(rbacKey{userID: 0, tenantID: "t"}); !ok {
		t.Error("key 0 was just used; it should survive eviction")
	}
	if _, ok := c.get(rbacKey{userID: int64(rbacCacheMax), tenantID: "t"}); !ok {
		t.Error("the newest key should be cached")
	}
	if len(c.entries) > rbacCacheMax {
		t.Errorf("cache size %d exceeds cap %d", len(c.entries), rbacCacheMax)
	}
}

// Expired cache entries are dropped lazily: a read past the
// TTL is a miss, and a later insert prunes dead keys rather
// than evicting live ones.
func TestRBACCache_Expiry(t *testing.T) {
	c := newRBACCache()
	now := time.Now().UTC()
	c.SetNow(func() time.Time { return now })

	c.put(rbacKey{userID: 1, tenantID: "t"}, store.RoleMember)
	c.SetNow(func() time.Time { return now.Add(rbacCacheTTL + time.Second) })
	if _, ok := c.get(rbacKey{userID: 1, tenantID: "t"}); ok {
		t.Error("expired entry should read as a miss")
	}
	// Filling the cache now prunes the dead entry instead
	// of evicting a live one.
	for i := 0; i < rbacCacheMax; i++ {
		c.put(rbacKey{userID: int64(100 + i), tenantID: "t"}, store.RoleAdmin)
	}
	if len(c.entries) != rbacCacheMax {
		t.Errorf("cache size = %d, want %d", len(c.entries), rbacCacheMax)
	}
}

// BOOP-251d: the platform_admin claim rides on the allow
// list, and a user removed from the list loses the claim at
// the next sign or refresh — not at expiry.
func TestPlatformAdminClaim(t *testing.T) {
	_, sessions, now := newMiddlewareFixture(t)
	sessions.SetPlatformAdminIDs([]int64{4242, 9090})

	adminTok, err := sessions.Mint("acme", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	claims, err := sessions.Verify(adminTok)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if !claims.PlatformAdmin {
		t.Error("user on the allow list should carry platform_admin")
	}
	otherTok, err := sessions.Mint("acme", 777, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	claims, err = sessions.Verify(otherTok)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if claims.PlatformAdmin {
		t.Error("user off the allow list must not carry platform_admin")
	}

	// Demotion propagates at refresh: drop the list, age
	// the clock into the refresh window, then refresh the
	// still-valid admin token.
	sessions.SetPlatformAdminIDs(nil)
	sessions.SetNow(func() time.Time { return now.Add(19 * time.Hour) })
	fresh, refreshed, err := sessions.RefreshIfDue(claims)
	if err != nil || !refreshed {
		t.Fatalf("refresh: refreshed=%v err=%v, want true/nil", refreshed, err)
	}
	freshClaims, err := sessions.Verify(fresh)
	if err != nil {
		t.Fatalf("verify refreshed: %v", err)
	}
	if freshClaims.PlatformAdmin {
		t.Error("refreshed token must drop the claim after demotion")
	}
}

// BOOP-251d: /api/admin/* admits only platform admins; a
// tenant member gets 403 and an unauthenticated caller gets
// 401 from the outer RequireSession.
func TestRequirePlatformAdmin(t *testing.T) {
	h, sessions, _ := newMiddlewareFixture(t)
	sessions.SetPlatformAdminIDs([]int64{4242})
	ok := func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/admin/metrics", h.RequireSession(h.RequirePlatformAdmin(ok)))

	adminTok, err := sessions.Mint("acme", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	memberTok, err := sessions.Mint("acme", 777, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/admin/metrics", nil)
	req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: adminTok})
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Errorf("platform admin: status = %d, want 200", w.Code)
	}

	req = httptest.NewRequest(http.MethodGet, "/api/admin/metrics", nil)
	req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: memberTok})
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Errorf("member: status = %d, want 403", w.Code)
	}

	w = httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/admin/metrics", nil))
	if w.Code != http.StatusUnauthorized {
		t.Errorf("no session: status = %d, want 401", w.Code)
	}
}

// BOOP-251d: /api/me surfaces the claim, and BOOP-251c's
// no-tenant-filter rule holds: a session whose claims have
// no tenants gets 200 with an empty tenants array (not
// null) and platform_admin stays visible.
func TestMe_PlatformAdminAndEmptyTenants(t *testing.T) {
	h, sessions, _ := newMiddlewareFixture(t)
	sessions.SetPlatformAdminIDs([]int64{4242})

	// Platform admin in a tenant.
	tok, err := sessions.Mint("acme", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	w := httptest.NewRecorder()
	h.RequireSession(h.Me)(w, mintCookie(http.MethodGet, tok))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body["platform_admin"] != true {
		t.Errorf("platform_admin = %v, want true", body["platform_admin"])
	}

	// A user in no tenant: 200, tenants == [] (not null).
	// The token shape is what a future platform-admin-only
	// login flow would mint — Sign accepts it, so the
	// /api/me contract must render it.
	var noTenant SessionClaims
	noTenant.Subject = "4242"
	bareTok, err := sessions.Sign(&noTenant)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	w = httptest.NewRecorder()
	h.RequireSession(h.Me)(w, mintCookie(http.MethodGet, bareTok))
	if w.Code != http.StatusOK {
		t.Fatalf("no-tenant /api/me: status = %d, want 200", w.Code)
	}
	body = nil
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	tenants, ok := body["tenants"].([]any)
	if !ok {
		t.Errorf("tenants = %v (%T), want an empty JSON array", body["tenants"], body["tenants"])
	} else if len(tenants) != 0 {
		t.Errorf("tenants = %v, want empty", tenants)
	}
}
