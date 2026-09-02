package auth

// BOOP-250d/e + 250c: the RequireSession middleware, the
// refresh-on-use pass, /api/me, and logout.

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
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
	wrapped := h.RequireSession(func(w http.ResponseWriter, r *http.Request) {
		got, ok = ClaimsFromContext(r.Context())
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
