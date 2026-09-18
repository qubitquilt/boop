package auth

// BOOP-328: /api/me/tenants answers "tenants the caller
// belongs to" from the store, not from the JWT's mint-time
// tenants[] claim. These tests pin the acceptance surface:
// multi-membership after mint, role changes within the cache
// TTL, the store winning over an empty claim, and the
// 200-with-[] shape for no memberships.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// newMeTenantsFixture wires a real store with three tenants
// and the memberships the acceptance-criterion actors need,
// plus a RequireSession-wrapped mux exposing /api/me/tenants.
// Actors (all GitHub user ids): 777 is a member of BOTH acme
// and other; 888 is an acme member only; 999 has no
// memberships anywhere.
func newMeTenantsFixture(t *testing.T) (*httptest.Server, *store.Store, *SessionManager, *userTenantCache) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "boop.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	for _, tc := range []struct{ id, name string }{
		{"acme", "Acme Corp"},
		{"other", "Other Inc"},
	} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{ID: tc.id, DisplayName: tc.name, Plan: store.PlanSolo, StorageQuotaGB: 10}); err != nil {
			t.Fatalf("seed tenant %s: %v", tc.id, err)
		}
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob",
	}); err != nil {
		t.Fatalf("seed acme membership: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "other", UserID: 777, Role: store.RoleAdmin, GitHubLogin: "bob",
	}); err != nil {
		t.Fatalf("seed other membership: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 888, Role: store.RoleMember, GitHubLogin: "carol",
	}); err != nil {
		t.Fatalf("seed carol membership: %v", err)
	}

	sessions, err := NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	h, err := NewHandler(Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/me/tenants", h.RequireSession(h.MeTenants))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st, sessions, h.meTenants
}

func meTenantsGet(t *testing.T, srv *httptest.Server, tok string) (int, []SessionTenantClaim, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, srv.URL+"/api/me/tenants", nil)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if tok != "" {
		req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: tok})
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var body struct {
		Tenants []SessionTenantClaim `json:"tenants"`
	}
	if err := json.Unmarshal(raw, &body); err != nil && resp.StatusCode == http.StatusOK {
		t.Fatalf("decode: %v; body=%s", err, string(raw))
	}
	return resp.StatusCode, body.Tenants, string(raw)
}

// BOOP-328 acceptance: a user with memberships in two
// tenants sees both rows immediately after mint (the mint
// path stamps exactly one claim entry; the old handler
// served that snapshot).
func TestMeTenants_LiveMemberships(t *testing.T) {
	srv, _, sessions, _ := newMeTenantsFixture(t)
	// Bob logs in through acme's OAuth flow: the token
	// carries only [acme], yet the store says acme + other.
	tok, err := sessions.Mint("acme", 777, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	code, tenants, raw := meTenantsGet(t, srv, tok)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, raw)
	}
	if len(tenants) != 2 {
		t.Fatalf("tenants = %+v, want acme + other", tenants)
	}
	// Ordered by tenant_id asc, projected to {id, role}.
	if tenants[0].ID != "acme" || tenants[0].Role != string(store.RoleMember) {
		t.Errorf("acme entry = %+v, want member role", tenants[0])
	}
	if tenants[1].ID != "other" || tenants[1].Role != string(store.RoleAdmin) {
		t.Errorf("other entry = %+v, want admin role", tenants[1])
	}
}

// BOOP-328 acceptance: a role change in the store reflects
// within the cache TTL (here: immediately, after the cache
// is walked past its expiry via the injected clock).
func TestMeTenants_RoleChangeWithinTTL(t *testing.T) {
	srv, st, sessions, cache := newMeTenantsFixture(t)
	tok, err := sessions.Mint("acme", 888, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if _, _, _ = meTenantsGet(t, srv, tok); true {
		// Warm the cache.
		_ = tok
	}

	// Demote carol in the store.
	ctx := context.Background()
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 888, Role: store.RoleAdmin, GitHubLogin: "carol",
	}); err != nil {
		t.Fatalf("demote carol: %v", err)
	}
	// Within the TTL the cached answer still shows the old
	// role — that is the documented staleness bound.
	code, tenants, raw := meTenantsGet(t, srv, tok)
	if code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", code, raw)
	}
	if len(tenants) != 1 || tenants[0].Role != string(store.RoleMember) {
		t.Errorf("inside TTL: tenants = %+v, want the cached member role", tenants)
	}

	// Walk the clock past the TTL; the next fetch re-reads
	// the store and sees the promotion.
	later := time.Now().Add(userTenantCacheTTL + time.Second)
	cache.SetNow(func() time.Time { return later })
	code, tenants, raw = meTenantsGet(t, srv, tok)
	if code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", code, raw)
	}
	if len(tenants) != 1 || tenants[0].Role != string(store.RoleAdmin) {
		t.Errorf("past TTL: tenants = %+v, want the promoted admin role", tenants)
	}
}

// BOOP-328 acceptance: the JWT's tenants[] claim with zero
// entries + store memberships → the store wins.
func TestMeTenants_StoreWinsOverEmptyClaim(t *testing.T) {
	srv, _, sessions, _ := newMeTenantsFixture(t)
	// Mint a token whose claim references a tenant bob is
	// NOT a member of, then edit it to zero entries.
	claims := SessionClaims{Tenants: []SessionTenantClaim{}}
	claims.Subject = "777"
	tok, err := sessions.Sign(&claims)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	code, tenants, raw := meTenantsGet(t, srv, tok)
	if code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", code, raw)
	}
	if len(tenants) != 2 {
		t.Errorf("tenants = %+v, want the store's two rows", tenants)
	}
}

// BOOP-328 acceptance: no memberships anywhere → 200 with []
// (not null) — the switcher's no-tenant empty state depends
// on it.
func TestMeTenants_NoMembershipsEmptyArray(t *testing.T) {
	srv, _, sessions, _ := newMeTenantsFixture(t)
	tok, err := sessions.Mint("acme", 999, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	code, tenants, raw := meTenantsGet(t, srv, tok)
	if code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", code, raw)
	}
	if tenants == nil || len(tenants) != 0 {
		t.Errorf("tenants = %+v, want an empty (non-null) array; raw=%s", tenants, raw)
	}
}

// BOOP-328: a store failure fails closed with 500 — the
// cache must not be poisoned and the endpoint must not fall
// back to the JWT's claim.
func TestMeTenants_StoreFailureFailsClosed(t *testing.T) {
	srv, st, sessions, _ := newMeTenantsFixture(t)
	// Close the store to force a lookup error.
	if err := st.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	tok, err := sessions.Mint("acme", 777, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	code, _, raw := meTenantsGet(t, srv, tok)
	if code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500 (closed store); body=%s", code, raw)
	}
}
