package webhook

// BOOP-553: the tenant's themes over HTTP.
//
// The fixture wires the routes the way main.go wires them (the session
// outermost, the tenant role inside), so the tests exercise the
// surface a console actually calls.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// newThemeAPIFixture wires the theme routes over a real store.
func newThemeAPIFixture(t *testing.T) (*httptest.Server, *auth.SessionManager, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme", Plan: store.PlanSolo}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	for _, m := range []store.Membership{
		{TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice"},
		{TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob"},
	} {
		if _, err := st.UpsertMembership(ctx, m); err != nil {
			t.Fatalf("seed membership: %v", err)
		}
	}

	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tenants/{id}/themes", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantThemesGet)))
	mux.HandleFunc("POST /api/tenants/{id}/themes", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantThemeCreate)))
	mux.HandleFunc("PATCH /api/tenants/{id}/themes/{themeId}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantThemeRename)))
	mux.HandleFunc("POST /api/tenants/{id}/themes/{themeId}/confirm", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantThemeConfirm)))
	mux.HandleFunc("POST /api/tenants/{id}/themes/{themeId}/archive", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantThemeArchive)))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, sessions, st
}

// themeAPI issues an authenticated request against the test server.
func themeAPI(t *testing.T, srv *httptest.Server, tok, method, path, body string) (int, string) {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, srv.URL+path, reader)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if tok != "" {
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	return resp.StatusCode, string(out)
}

// TestBOOP553_TheTenantWritesAThemeOverHTTP pins the create path and
// its confirmation.
//
// A theme the tenant wrote is confirmed on creation: the tenant is
// the authority on their own product areas.
func TestBOOP553_TheTenantWritesAThemeOverHTTP(t *testing.T) {
	srv, sessions, _ := newThemeAPIFixture(t)
	tok := sessionToken(t, sessions, "acme", 4242, store.RoleAdmin)

	code, body := themeAPI(t, srv, tok, http.MethodPost, "/api/tenants/acme/themes",
		`{"title":"Checkout","description":"The checkout flow"}`)
	if code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body = %s", code, body)
	}
	var theme struct {
		ID          string `json:"id"`
		Title       string `json:"title"`
		Description string `json:"description"`
		State       string `json:"state"`
		EntryCount  int    `json:"entry_count"`
	}
	if err := json.Unmarshal([]byte(body), &theme); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if theme.ID == "" {
		t.Error("the theme has no id")
	}
	if theme.Title != "Checkout" {
		t.Errorf("the title = %q, want Checkout", theme.Title)
	}
	if theme.State != store.ThemeStateConfirmed {
		t.Errorf("the state = %q, want %q", theme.State, store.ThemeStateConfirmed)
	}
}

// TestBOOP553_TheListCarriesTheProposalsFirst pins the list the
// console's band is built from.
func TestBOOP553_TheListCarriesTheProposalsFirst(t *testing.T) {
	srv, sessions, st := newThemeAPIFixture(t)
	tok := sessionToken(t, sessions, "acme", 4242, store.RoleAdmin)

	if _, err := st.ProposeTheme(context.Background(), store.Theme{
		TenantID: "acme", Title: "Billing", Description: "The billing area",
	}); err != nil {
		t.Fatalf("ProposeTheme: %v", err)
	}
	if _, err := st.CreateTheme(context.Background(), store.Theme{
		TenantID: "acme", Title: "Checkout",
	}); err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}

	code, body := themeAPI(t, srv, tok, http.MethodGet, "/api/tenants/acme/themes", "")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	var out struct {
		Themes []struct {
			Title string `json:"title"`
			State string `json:"state"`
		} `json:"themes"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(out.Themes) != 2 {
		t.Fatalf("the themes = %d, want 2", len(out.Themes))
	}
	if out.Themes[0].State != store.ThemeStateProposed {
		t.Errorf("the first theme = %q, want the proposal first", out.Themes[0].State)
	}
}

// TestBOOP553_ConfirmingAndRenamingOverHTTP pins the band's two
// actions.
func TestBOOP553_ConfirmingAndRenamingOverHTTP(t *testing.T) {
	srv, sessions, st := newThemeAPIFixture(t)
	tok := sessionToken(t, sessions, "acme", 4242, store.RoleAdmin)

	proposed, err := st.ProposeTheme(context.Background(), store.Theme{
		TenantID: "acme", Title: "Billing",
	})
	if err != nil {
		t.Fatalf("ProposeTheme: %v", err)
	}

	code, body := themeAPI(t, srv, tok, http.MethodPost,
		"/api/tenants/acme/themes/"+proposed.ID+"/confirm", `{"title":"Billing and invoices"}`)
	if code != http.StatusOK {
		t.Fatalf("confirm: status = %d, want 200; body = %s", code, body)
	}
	var confirmed struct {
		Title string `json:"title"`
		State string `json:"state"`
	}
	if err := json.Unmarshal([]byte(body), &confirmed); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if confirmed.Title != "Billing and invoices" {
		t.Errorf("the title = %q, want the renamed one", confirmed.Title)
	}
	if confirmed.State != store.ThemeStateConfirmed {
		t.Errorf("the state = %q, want %q", confirmed.State, store.ThemeStateConfirmed)
	}

	// The rename on its own.
	code, body = themeAPI(t, srv, tok, http.MethodPatch,
		"/api/tenants/acme/themes/"+proposed.ID, `{"title":"Billing"}`)
	if code != http.StatusOK {
		t.Fatalf("rename: status = %d, want 200; body = %s", code, body)
	}
}

// TestBOOP553_TheThemeRoutesRefuseAMember pins the gate.
func TestBOOP553_TheThemeRoutesRefuseAMember(t *testing.T) {
	srv, sessions, _ := newThemeAPIFixture(t)
	tok := sessionToken(t, sessions, "acme", 777, store.RoleMember)

	code, _ := themeAPI(t, srv, tok, http.MethodGet, "/api/tenants/acme/themes", "")
	if code != http.StatusForbidden {
		t.Errorf("status = %d, want 403 (the themes are the tenant admin's)", code)
	}
}

// TestBOOP553_AnUnknownThemeIs404 pins the miss.
func TestBOOP553_AnUnknownThemeIs404(t *testing.T) {
	srv, sessions, _ := newThemeAPIFixture(t)
	tok := sessionToken(t, sessions, "acme", 4242, store.RoleAdmin)

	code, _ := themeAPI(t, srv, tok, http.MethodPost,
		"/api/tenants/acme/themes/no-such-theme/confirm", "")
	if code != http.StatusNotFound {
		t.Errorf("status = %d, want 404", code)
	}
}

// TestBOOP553_AThemeNeedsAName pins the validation.
func TestBOOP553_AThemeNeedsAName(t *testing.T) {
	srv, sessions, _ := newThemeAPIFixture(t)
	tok := sessionToken(t, sessions, "acme", 4242, store.RoleAdmin)

	code, _ := themeAPI(t, srv, tok, http.MethodPost, "/api/tenants/acme/themes", `{"title":"  "}`)
	if code != http.StatusUnprocessableEntity {
		t.Errorf("status = %d, want 422", code)
	}
}
