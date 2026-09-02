package auth

// BOOP-250b/c/e: the SessionManager unit tests. The mint /
// verify / revoke / refresh contract is the wire shape the
// BOOP-241 install header and the BOOP-280 tenant UI both
// depend on, so each rule gets its own named failure.

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// newTestManager builds a manager with a controllable
// clock anchored at the real current instant (the jwt
// library validates exp against the wall clock, so the
// anchor must be relative to now, not a fixed date).
func newTestManager(t *testing.T) (*SessionManager, time.Time) {
	t.Helper()
	m, err := NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	// Anchor at the real wall clock (truncated to seconds:
	// jwt.NumericDate only carries second precision) so the
	// minted tokens verify against the library's own clock.
	now := time.Now().UTC().Truncate(time.Second)
	m.SetNow(func() time.Time { return now })
	return m, now
}

// BOOP-250b: mint → verify round trip restores the exact
// claim shape (sub, tenants, jti, 24h window).
func TestSessionMintVerifyRoundTrip(t *testing.T) {
	m, now := newTestManager(t)
	tok, err := m.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	claims, err := m.Verify(tok)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if claims.Subject != "4242" {
		t.Errorf("sub = %q, want 4242", claims.Subject)
	}
	if len(claims.Tenants) != 1 || claims.Tenants[0].ID != "qubitquilt" || claims.Tenants[0].Role != "admin" {
		t.Errorf("tenants = %+v", claims.Tenants)
	}
	if claims.ID == "" {
		t.Error("jti empty")
	}
	if claims.ExpiresAt == nil || claims.IssuedAt == nil {
		t.Fatal("exp / iat missing")
	}
	if got := claims.ExpiresAt.Time.Sub(claims.IssuedAt.Time); got != SessionJWTTTL {
		t.Errorf("exp-iat = %v, want %v", got, SessionJWTTTL)
	}
	if claims.IssuedAt.Time.Unix() != now.Unix() {
		t.Errorf("iat = %v, want %v", claims.IssuedAt.Time, now)
	}
}

// BOOP-250b: every mint produces a fresh jti — the
// revocation list keys on it, so collisions would let a
// logout kill an unrelated session.
func TestSessionMintFreshJTI(t *testing.T) {
	m, _ := newTestManager(t)
	seen := map[string]bool{}
	for i := 0; i < 50; i++ {
		tok, err := m.Mint("qubitquilt", 4242, store.RoleMember)
		if err != nil {
			t.Fatalf("mint %d: %v", i, err)
		}
		claims, err := m.Verify(tok)
		if err != nil {
			t.Fatalf("verify %d: %v", i, err)
		}
		if seen[claims.ID] {
			t.Fatalf("jti %q repeated at mint %d", claims.ID, i)
		}
		seen[claims.ID] = true
	}
}

// BOOP-250b: an empty secret is refused at construction
// (the boot guard) and at sign time (nil-receiver guard).
func TestSessionManagerRejectsEmptySecret(t *testing.T) {
	if _, err := NewSessionManager(""); err == nil {
		t.Error("empty secret should fail")
	}
	var m *SessionManager
	if _, err := m.Sign(&SessionClaims{}); err == nil {
		t.Error("nil manager Sign should fail")
	}
	if _, err := m.Verify("whatever"); err == nil {
		t.Error("nil manager Verify should fail")
	}
}

// A token signed with a different secret must not verify.
func TestSessionVerifyWrongSecret(t *testing.T) {
	m, _ := newTestManager(t)
	other, err := NewSessionManager("some-other-secret")
	if err != nil {
		t.Fatalf("other manager: %v", err)
	}
	tok, err := other.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if _, err := m.Verify(tok); err == nil {
		t.Error("token from a different secret should not verify")
	}
}

// A tampered payload must not verify (signature check
// catches the edit).
func TestSessionVerifyTampered(t *testing.T) {
	m, _ := newTestManager(t)
	tok, err := m.Mint("qubitquilt", 4242, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatalf("token parts = %d, want 3", len(parts))
	}
	tampered := parts[0] + "." + parts[1] + "x." + parts[2]
	if _, err := m.Verify(tampered); err == nil {
		t.Error("tampered token should not verify")
	}
}

// An expired token must not verify.
func TestSessionVerifyExpired(t *testing.T) {
	m, _ := newTestManager(t)
	// Mint with the clock 25h in the past so the token's
	// exp is already behind the real wall clock (the jwt
	// library validates exp against time.Now, not m.now).
	past := time.Now().Add(-25 * time.Hour)
	m.SetNow(func() time.Time { return past })
	tok, err := m.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	m.SetNow(time.Now)
	if _, err := m.Verify(tok); err == nil {
		t.Error("expired token should not verify")
	}
}

// A token without exp must not verify (defense in depth —
// every minted token carries exp, so a missing exp means a
// foreign token).
func TestSessionVerifyRequiresExp(t *testing.T) {
	m, _ := newTestManager(t)
	claims := SessionClaims{
		Tenants:          []SessionTenantClaim{{ID: "qubitquilt", Role: "admin"}},
		RegisteredClaims: jwt.RegisteredClaims{Subject: "4242"},
	}
	raw := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	noExp, err := raw.SignedString([]byte("test-session-jwt-secret"))
	if err != nil {
		t.Fatalf("sign no-exp: %v", err)
	}
	if _, err := m.Verify(noExp); err == nil {
		t.Error("token without exp should not verify")
	}
}

// An alg-swap header (none / RS256) must not verify.
func TestSessionVerifyRejectsAlgSwap(t *testing.T) {
	m, _ := newTestManager(t)
	claims := SessionClaims{
		Tenants: []SessionTenantClaim{{ID: "qubitquilt", Role: "admin"}},
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   "4242",
			ExpiresAt: jwt.NewNumericDate(m.now().Add(time.Hour)),
			IssuedAt:  jwt.NewNumericDate(m.now()),
		},
	}
	none := jwt.NewWithClaims(jwt.SigningMethodNone, claims)
	noSig, err := none.SignedString(jwt.UnsafeAllowNoneSignatureType)
	if err != nil {
		t.Fatalf("sign none: %v", err)
	}
	if _, err := m.Verify(noSig); err == nil {
		t.Error("alg=none token should not verify")
	}
}

// BOOP-250c: logout's Revoke makes the token unusable
// before its exp, and the revocation is keyed on jti.
func TestSessionRevokeBlocksVerify(t *testing.T) {
	m, now := newTestManager(t)
	tok, err := m.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	claims, err := m.Verify(tok)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	m.Revoke(claims.ID, claims.ExpiresAt.Time)
	if _, err := m.Verify(tok); err == nil || !strings.Contains(err.Error(), "revoked") {
		t.Errorf("verify after revoke = %v, want revoked error", err)
	}
	// A different token (fresh jti) still verifies.
	fresh, err := m.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint fresh: %v", err)
	}
	if _, err := m.Verify(fresh); err != nil {
		t.Errorf("fresh token after revoke: %v", err)
	}
	// A zero-exp Revoke falls back to the default TTL.
	m.Revoke("made-up-jti", time.Time{})
	if !m.isRevoked("made-up-jti") {
		t.Error("zero-exp revoke should still be listed")
	}
	_ = now
}

// The revocation list prunes expired entries: an entry
// whose expiry passed stops counting as revoked and is
// dropped from the map.
func TestSessionRevokePrunesExpired(t *testing.T) {
	m, now := newTestManager(t)
	m.Revoke("old-jti", now.Add(-time.Minute))
	if m.isRevoked("old-jti") {
		t.Error("expired revocation should not count as revoked")
	}
	m.mu.Lock()
	_, exists := m.revoked["old-jti"]
	m.mu.Unlock()
	if exists {
		t.Error("expired revocation entry should be pruned")
	}
}

// BOOP-250e: refresh fires only inside the 6-hour window,
// and the refreshed token gets a fresh jti + fresh 24h
// window while the old jti stays valid (a lost refresh
// response must not log the user out).
func TestSessionRefreshIfDue(t *testing.T) {
	m, now := newTestManager(t)

	// 23h left: comfortably outside the window.
	old, err := m.Mint("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	claims, err := m.Verify(old)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if _, refreshed, err := m.RefreshIfDue(claims); err != nil || refreshed {
		t.Errorf("RefreshIfDue with 23h left: refreshed=%v err=%v, want false/nil", refreshed, err)
	}

	// Shrink the remaining life to 5h: inside the window.
	claims.ExpiresAt = jwt.NewNumericDate(now.Add(5 * time.Hour))
	tok, refreshed, err := m.RefreshIfDue(claims)
	if err != nil || !refreshed {
		t.Fatalf("RefreshIfDue with 5h left: refreshed=%v err=%v, want true/nil", refreshed, err)
	}
	freshClaims, err := m.Verify(tok)
	if err != nil {
		t.Fatalf("verify refreshed: %v", err)
	}
	if freshClaims.ID == claims.ID {
		t.Error("refreshed token should carry a fresh jti")
	}
	if got := freshClaims.ExpiresAt.Time.Sub(now); got != SessionJWTTTL {
		t.Errorf("refreshed window = %v, want %v", got, SessionJWTTTL)
	}
	// The old token is untouched — rotation must not
	// revoke the jti it rotated away from.
	if _, err := m.Verify(old); err != nil {
		t.Errorf("old token after refresh: %v", err)
	}
}

// BOOP-250: the cookie helpers write the contract
// attributes (HttpOnly, Secure, SameSite=Strict, Path=/,
// 24h MaxAge) and ClearCookie kills the cookie.
func TestSessionCookieAttributes(t *testing.T) {
	m, _ := newTestManager(t)
	set := httptest.NewRecorder()
	m.SetCookie(set, "the-token")
	var sess *http.Cookie
	for _, c := range set.Result().Cookies() {
		if c.Name == SessionCookieName {
			sess = c
		}
	}
	if sess == nil {
		t.Fatal("boop_session cookie not set")
	}
	if sess.Value != "the-token" {
		t.Errorf("cookie value = %q", sess.Value)
	}
	if !sess.HttpOnly {
		t.Error("cookie must be HttpOnly")
	}
	if !sess.Secure {
		t.Error("cookie must be Secure")
	}
	if sess.SameSite != http.SameSiteStrictMode {
		t.Errorf("SameSite = %v, want Strict", sess.SameSite)
	}
	if sess.Path != "/" {
		t.Errorf("Path = %q, want /", sess.Path)
	}
	if sess.MaxAge != int(SessionJWTTTL.Seconds()) {
		t.Errorf("MaxAge = %d, want %d", sess.MaxAge, int(SessionJWTTTL.Seconds()))
	}

	clear := httptest.NewRecorder()
	m.ClearCookie(clear)
	var gone *http.Cookie
	for _, c := range clear.Result().Cookies() {
		if c.Name == SessionCookieName {
			gone = c
		}
	}
	if gone == nil {
		t.Fatal("clear: boop_session cookie not set")
	}
	if gone.MaxAge >= 0 {
		t.Errorf("clear MaxAge = %d, want negative", gone.MaxAge)
	}
}

// BOOP-241: randomHex produces 2n chars of hex (moved from
// the webhook package with the implementation).
func TestRandomHex(t *testing.T) {
	for _, n := range []int{1, 8, 16, 32} {
		got, err := randomHex(n)
		if err != nil {
			t.Fatalf("randomHex(%d): %v", n, err)
		}
		if len(got) != 2*n {
			t.Errorf("randomHex(%d) len = %d, want %d", n, len(got), 2*n)
		}
		for _, r := range got {
			if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
				t.Errorf("randomHex(%d) = %q, contains non-hex %q", n, got, r)
				break
			}
		}
	}
	if _, err := randomHex(0); err == nil {
		t.Error("randomHex(0) should fail")
	}
	if _, err := randomHex(-1); err == nil {
		t.Error("randomHex(-1) should fail")
	}
}
