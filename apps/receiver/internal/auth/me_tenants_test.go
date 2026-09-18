package auth

// BOOP-328: GET /api/me/tenants answers "tenants the caller
// belongs to" from the store, not from the JWT's mint-time
// tenants[] snapshot. The endpoint is the TenantSwitcher's
// data source; these tests pin the acceptance rows:
//   - a fixture user with memberships in two tenants sees
//     both rows immediately after a token minted for only
//     one tenant (the snapshot behavior would show one);
//   - a role change in the store reflects within the cache
//     TTL;
//   - no memberships anywhere → 200 with an empty array.

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func meTenantsFixture(t *testing.T) (*Handler, *SessionManager, *store.Store) {
	t.Helper()
	h, sessions, st := newRBACFixture(t)
	return h, sessions, st
}

func meTenantsGet(t *testing.T, h *Handler, tok string) (int, map[string]any) {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/me/tenants", h.RequireSession(h.MeTenants))
	req := httptest.NewRequest(http.MethodGet, "/api/me/tenants", nil)
	req.Header.Set("Accept", "application/json")
	req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: tok})
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	body, _ := io.ReadAll(w.Body)
	out := map[string]any{}
	_ = json.Unmarshal(body, &out) // error bodies are plain text; JSON parsing is best-effort
	return w.Code, out
}

func tenantIDs(t *testing.T, body map[string]any) []string {
	t.Helper()
	raw, ok := body["tenants"].([]any)
	if !ok {
		t.Fatalf("tenants missing or not array: %v", body["tenants"])
	}
	out := make([]string, 0, len(raw))
	for _, e := range raw {
		m, ok := e.(map[string]any)
		if !ok {
			t.Fatalf("tenant entry not an object: %v", e)
		}
		id, _ := m["id"].(string)
		out = append(out, id)
	}
	return out
}

func tenantRoles(t *testing.T, body map[string]any) map[string]string {
	t.Helper()
	raw, ok := body["tenants"].([]any)
	if !ok {
		t.Fatalf("tenants missing or not array: %v", body["tenants"])
	}
	out := map[string]string{}
	for _, e := range raw {
		m := e.(map[string]any)
		out[m["id"].(string)] = m["role"].(string)
	}
	return out
}

// The acceptance headline: user 777 (member @ acme in the
// fixture) also joins "other" in the store. The token is
// minted by acme's OAuth flow, so claims.Tenants carries
// exactly [{acme, member}] — yet the endpoint answers with
// both tenants immediately after mint.
func TestMeTenants_LiveMemberships(t *testing.T) {
	h, sessions, st := meTenantsFixture(t)
	if _, err := st.UpsertMembership(context.Background(), store.Membership{
		TenantID: "other", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob",
	}); err != nil {
		t.Fatalf("seed second membership: %v", err)
	}
	tok, err := sessions.Mint("acme", 777, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	code, body := meTenantsGet(t, h, tok)
	if code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	got := tenantIDs(t, body)
	if len(got) != 2 {
		t.Errorf("tenants = %v, want acme+other", got)
	}
}

// BOOP-328 acceptance: a role change in the store reflects
// within the cache TTL. The first read caches the freshly
// resolved membership; the store then promotes the user to
// admin; before the TTL elapses the cached answer still
// stands (the ticket accepted that window); after it the
// fresh role flows through.
func TestMeTenants_RoleChangeReflectsWithinTTL(t *testing.T) {
	h, sessions, st := meTenantsFixture(t)
	origNow := h.tenants.now
	defer h.tenants.SetNow(origNow)
	tok, err := sessions.Mint("acme", 777, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if code, body := meTenantsGet(t, h, tok); code != http.StatusOK || tenantIDs(t, body)[0] != "acme" {
		t.Fatalf("first read: status=%d body=%v", code, body)
	}
	if _, err := st.UpsertMembership(context.Background(), store.Membership{
		TenantID: "acme", UserID: 777, Role: store.RoleAdmin, GitHubLogin: "bob",
	}); err != nil {
		t.Fatalf("promote: %v", err)
	}
	// Within the TTL the cached row stands.
	h.tenants.SetNow(func() time.Time { return origNow().Add(10 * time.Second) })
	if code, body := meTenantsGet(t, h, tok); code != http.StatusOK {
		t.Fatalf("cached read: status=%d", code)
	} else if got := tenantRoles(t, body)["acme"]; got != "member" {
		t.Errorf("within TTL role = %q, want cached member", got)
	}
	// Past the TTL the store wins.
	h.tenants.SetNow(func() time.Time { return origNow().Add(2 * time.Minute) })
	if code, body := meTenantsGet(t, h, tok); code != http.StatusOK {
		t.Fatalf("expired read: status=%d", code)
	} else if got := tenantRoles(t, body)["acme"]; got != "admin" {
		t.Errorf("after TTL role = %q, want admin", got)
	}
}

// A user with no membership rows anywhere gets 200 with an
// empty array (not null): the TenantSwitcher's no-tenant
// empty state depends on the shape.
func TestMeTenants_NoMemberships(t *testing.T) {
	h, sessions, _ := meTenantsFixture(t)
	tok, err := sessions.Mint("acme", 999, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	code, body := meTenantsGet(t, h, tok)
	if code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	raw, ok := body["tenants"].([]any)
	if !ok {
		t.Fatalf("tenants not an array: %v", body["tenants"])
	}
	if len(raw) != 0 {
		t.Errorf("tenants = %v, want []", raw)
	}
}

// A transient store failure on this read endpoint is a 503 —
// the TenantSwitcher (BOOP-280b) must be able to distinguish
// an error from the 200-with-[] empty state. Previously the
// branch answered 403; the review flagged that a generic
// "forbidden" reads the same as "you have no tenants" for
// the UI. The fixture's store DB is closed to force the
// ListMemberships failure (no fake-store infra needed).
func TestMeTenants_StoreErrorIs503(t *testing.T) {
	h, sessions, st := meTenantsFixture(t)
	tok, err := sessions.Mint("acme", 777, store.RoleMember)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	status, _ := meTenantsGet(t, h, tok)
	if status != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want 503 (store closed)", status)
	}
}
