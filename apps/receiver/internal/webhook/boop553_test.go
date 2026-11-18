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
	"os"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"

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

// TestBOOP553_ArchivingOverHTTP pins the archive path.
//
// Archiving is the move the console offers on a confirmed theme: it
// retires the theme and keeps its history.
func TestBOOP553_ArchivingOverHTTP(t *testing.T) {
	srv, sessions, st := newThemeAPIFixture(t)
	tok := sessionToken(t, sessions, "acme", 4242, store.RoleAdmin)

	created, err := st.CreateTheme(context.Background(), store.Theme{
		TenantID: "acme", Title: "Checkout", Description: "The checkout flow",
	})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}

	code, body := themeAPI(t, srv, tok, http.MethodPost,
		"/api/tenants/acme/themes/"+created.ID+"/archive", "")
	if code != http.StatusOK {
		t.Fatalf("archive: status = %d, want 200; body = %s", code, body)
	}
	var archived struct {
		Title string `json:"title"`
		State string `json:"state"`
	}
	if err := json.Unmarshal([]byte(body), &archived); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if archived.State != store.ThemeStateArchived {
		t.Errorf("the state = %q, want %q", archived.State, store.ThemeStateArchived)
	}
	if archived.Title != "Checkout" {
		t.Errorf("the title = %q, want Checkout", archived.Title)
	}

	// The list carries it as archived, not as a confirmed theme.
	code, body = themeAPI(t, srv, tok, http.MethodGet, "/api/tenants/acme/themes", "")
	if code != http.StatusOK {
		t.Fatalf("list: status = %d, want 200; body = %s", code, body)
	}
	var out struct {
		Themes []struct {
			ID    string `json:"id"`
			State string `json:"state"`
		} `json:"themes"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(out.Themes) != 1 {
		t.Fatalf("the themes = %d, want 1", len(out.Themes))
	}
	if out.Themes[0].State != store.ThemeStateArchived {
		t.Errorf("the listed state = %q, want %q", out.Themes[0].State, store.ThemeStateArchived)
	}
}

// TestBOOP553_ConfirmingAnArchivedThemeIsRefused pins the state guard.
//
// The confirm transition moves a proposal into the confirmed list. An
// archived theme is not a proposal, so the confirm is refused with 409
// and the theme stays archived: it does not re-enter the confirmed
// list behind the tenant's back.
func TestBOOP553_ConfirmingAnArchivedThemeIsRefused(t *testing.T) {
	srv, sessions, st := newThemeAPIFixture(t)
	tok := sessionToken(t, sessions, "acme", 4242, store.RoleAdmin)

	proposed, err := st.ProposeTheme(context.Background(), store.Theme{
		TenantID: "acme", Title: "Billing",
	})
	if err != nil {
		t.Fatalf("ProposeTheme: %v", err)
	}
	code, body := themeAPI(t, srv, tok, http.MethodPost,
		"/api/tenants/acme/themes/"+proposed.ID+"/archive", "")
	if code != http.StatusOK {
		t.Fatalf("archive: status = %d, want 200; body = %s", code, body)
	}

	code, _ = themeAPI(t, srv, tok, http.MethodPost,
		"/api/tenants/acme/themes/"+proposed.ID+"/confirm", "")
	if code != http.StatusConflict {
		t.Errorf("confirm: status = %d, want 409 (only a proposal can be confirmed)", code)
	}

	theme, err := st.GetTheme(context.Background(), "acme", proposed.ID)
	if err != nil {
		t.Fatalf("GetTheme: %v", err)
	}
	if theme.State != store.ThemeStateArchived {
		t.Errorf("the state = %q, want %q", theme.State, store.ThemeStateArchived)
	}

	// A theme the tenant wrote is already confirmed, so it has
	// nothing to confirm either.
	created, err := st.CreateTheme(context.Background(), store.Theme{
		TenantID: "acme", Title: "Checkout",
	})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}
	code, _ = themeAPI(t, srv, tok, http.MethodPost,
		"/api/tenants/acme/themes/"+created.ID+"/confirm", "")
	if code != http.StatusConflict {
		t.Errorf("confirm of a confirmed theme: status = %d, want 409", code)
	}
}

// TestBOOP553_TheThemeTextLimitsAreEnforced pins the schema's caps.
//
// The OpenAPI schema caps a title at 120 characters and a
// description at 200. The handler enforces the same numbers on
// create, rename and confirm, so the server never stores a request
// that breaks the contract it publishes.
func TestBOOP553_TheThemeTextLimitsAreEnforced(t *testing.T) {
	srv, sessions, st := newThemeAPIFixture(t)
	tok := sessionToken(t, sessions, "acme", 4242, store.RoleAdmin)

	longTitle := strings.Repeat("t", themeTitleMaxLength+1)
	longDescription := strings.Repeat("d", themeDescriptionMaxLength+1)

	// Create: a title over the cap and a description over the cap.
	code, _ := themeAPI(t, srv, tok, http.MethodPost, "/api/tenants/acme/themes",
		`{"title":"`+longTitle+`"}`)
	if code != http.StatusUnprocessableEntity {
		t.Errorf("create with a long title: status = %d, want 422", code)
	}
	code, _ = themeAPI(t, srv, tok, http.MethodPost, "/api/tenants/acme/themes",
		`{"title":"Checkout","description":"`+longDescription+`"}`)
	if code != http.StatusUnprocessableEntity {
		t.Errorf("create with a long description: status = %d, want 422", code)
	}

	// The caps are limits, not a wall: the longest allowed title and
	// description land.
	fitsTitle := strings.Repeat("t", themeTitleMaxLength)
	fitsDescription := strings.Repeat("d", themeDescriptionMaxLength)
	code, body := themeAPI(t, srv, tok, http.MethodPost, "/api/tenants/acme/themes",
		`{"title":"`+fitsTitle+`","description":"`+fitsDescription+`"}`)
	if code != http.StatusCreated {
		t.Fatalf("create with the longest allowed text: status = %d, want 201; body = %s", code, body)
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(body), &created); err != nil {
		t.Fatalf("decode: %v", err)
	}

	// Rename: a title over the cap is refused, and the stored title
	// stays the one the schema allows.
	code, _ = themeAPI(t, srv, tok, http.MethodPatch,
		"/api/tenants/acme/themes/"+created.ID, `{"title":"`+longTitle+`"}`)
	if code != http.StatusUnprocessableEntity {
		t.Errorf("rename with a long title: status = %d, want 422", code)
	}
	theme, err := st.GetTheme(context.Background(), "acme", created.ID)
	if err != nil {
		t.Fatalf("GetTheme: %v", err)
	}
	if theme.Title != fitsTitle {
		t.Errorf("the stored title has %d characters, want the %d the schema allows",
			len([]rune(theme.Title)), themeTitleMaxLength)
	}

	// Confirm: a title over the cap is refused.
	proposed, err := st.ProposeTheme(context.Background(), store.Theme{
		TenantID: "acme", Title: "Billing",
	})
	if err != nil {
		t.Fatalf("ProposeTheme: %v", err)
	}
	code, _ = themeAPI(t, srv, tok, http.MethodPost,
		"/api/tenants/acme/themes/"+proposed.ID+"/confirm", `{"title":"`+longTitle+`"}`)
	if code != http.StatusUnprocessableEntity {
		t.Errorf("confirm with a long title: status = %d, want 422", code)
	}
	proposed, err = st.GetTheme(context.Background(), "acme", proposed.ID)
	if err != nil {
		t.Fatalf("GetTheme: %v", err)
	}
	if proposed.State != store.ThemeStateProposed {
		t.Errorf("the state = %q, want %q", proposed.State, store.ThemeStateProposed)
	}
}

// TestBOOP553_TheThemeLimitsMatchTheSchema keeps the handler and the
// schema in step.
//
// The limits live in apps/api/openapi.yaml: the schema is the
// contract, and the handler enforces the same numbers. A change to
// one without the other is a server that either refuses a request the
// schema allows, or stores one the schema forbids.
func TestBOOP553_TheThemeLimitsMatchTheSchema(t *testing.T) {
	const spec = "../../../api/openapi.yaml"
	raw, err := os.ReadFile(spec)
	if err != nil {
		t.Fatalf("read %s: %v", spec, err)
	}
	var doc struct {
		Components struct {
			Schemas map[string]struct {
				Properties map[string]struct {
					MinLength int `yaml:"minLength"`
					MaxLength int `yaml:"maxLength"`
				} `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse %s: %v", spec, err)
	}
	for _, name := range []string{
		"TenantThemeCreateRequest",
		"TenantThemeRenameRequest",
		"TenantThemeConfirmRequest",
	} {
		schema, ok := doc.Components.Schemas[name]
		if !ok {
			t.Fatalf("the schema %s is not in %s", name, spec)
		}
		title, ok := schema.Properties["title"]
		if !ok {
			t.Fatalf("the schema %s has no title property", name)
		}
		if title.MaxLength != themeTitleMaxLength {
			t.Errorf("the schema %s caps the title at %d, the handler caps it at %d",
				name, title.MaxLength, themeTitleMaxLength)
		}
		if title.MinLength != 1 {
			t.Errorf("the schema %s has minLength %d on the title, want 1", name, title.MinLength)
		}
	}
	create := doc.Components.Schemas["TenantThemeCreateRequest"]
	description, ok := create.Properties["description"]
	if !ok {
		t.Fatal("the schema TenantThemeCreateRequest has no description property")
	}
	if description.MaxLength != themeDescriptionMaxLength {
		t.Errorf("the schema caps the description at %d, the handler caps it at %d",
			description.MaxLength, themeDescriptionMaxLength)
	}
}
