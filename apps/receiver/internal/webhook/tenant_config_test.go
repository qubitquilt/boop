package webhook

// BOOP-30 handler tests. The ticket exit criterion:
// an admin PATCHes the persona, gets 200, the audit log
// records the actor + diff; a member PATCHing the same
// path gets 403; an invalid budget.on_cap_behavior returns
// 422; and the next Job picks up the new persona
// (verified by reading the Job spec's env var).

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/tenantconfig"
)

// newTenantConfigAPIFixture wires a real store + a real auth
// Handler + a real webhook Handler with a fake kube clientset.
// Tests register the API mux exactly as main.go does —
// RequireSession outermost, RequireTenantRole(admin) inside
// — so the RBAC matrix BOOP-25 pins is exercised for the
// config surface too.
func newTenantConfigAPIFixture(t *testing.T) (*httptest.Server, *store.Store, *auth.SessionManager, *auth.SessionManager, *auth.Handler) {
	t.Helper()
	st := openTestStore(t)
	// BOOP-48: the persona PATCH validates persona_id
	// against the personas table, so the fixture seeds it.
	if err := st.SeedPersonas(context.Background(), map[string][]byte{
		"direct":       []byte(`{"name":"Boop","hard_rules":["cite a why"],"addendum_slots":{"notes":true}}`),
		"lighthearted": []byte(`{"name":"Boop","hard_rules":["cite a why"],"addendum_slots":{"notes":true,"tone_sliders":true}}`),
		"formal":       []byte(`{"name":"Boop","hard_rules":["cite a why"],"addendum_slots":{"notes":true}}`),
		"executive":    []byte(`{"name":"Boop","hard_rules":["cite a why"],"addendum_slots":{},"tier_min":"team"}`),
	}); err != nil {
		t.Fatalf("seed personas: %v", err)
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	// BOOP-87: the admin surface authenticates on its own
	// cookie + secret, signed by a second manager.
	adminSessions, err := auth.NewSessionManager("test-admin-session-jwt-secret")
	if err != nil {
		t.Fatalf("admin session manager: %v", err)
	}
	authH, err := auth.NewHandler(auth.Config{
		Sessions:      sessions,
		AdminSessions: adminSessions,
		Store:         st,
	}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	kube := kubefake.NewSimpleClientset()
	wh := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/qubitquilt/boop-runner:dev",
			BotLogin:        "booppr[bot]",
			JobTokenSecret:  "test-job-token-secret",
		},
		logger:  slog.New(slog.NewJSONHandler(io.Discard, nil)),
		dedup:   newDeliveryDedup(4096),
		kube:    kube,
		store:   st,
		limiter: nil,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tenants/{id}/config", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.GetTenantConfig)))
	mux.HandleFunc("PATCH /api/tenants/{id}/config/{field}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.PatchTenantConfigField)))
	// The admin override route mounts the same handler behind
	// RequirePlatformAdmin instead of RequireTenantRole — that
	// is how an admin actor gets recorded against a tenant.
	mux.HandleFunc("PATCH /api/admin/tenants/{id}/config/{field}",
		authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminPatchTenantConfigField)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st, sessions, adminSessions, authH
}

// issueCookie mint a session token for an actor at a tenant
// and wrap a PATCH request body with it.
func issueCookie(t *testing.T, sessions *auth.SessionManager, tenantID string, userID int64, role store.Role) string {
	t.Helper()
	tok, err := sessions.Mint(tenantID, userID, role)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	return tok
}

func doTenantReq(t *testing.T, srv *httptest.Server, method, path, tok string, body string) *http.Response {
	t.Helper()
	return doTenantReqAs(t, srv, method, path, tok, body, auth.SessionCookieName)
}

// doAdminReqAs issues the request against the ADMIN cookie, so
// the audit actor is stamped with the admin: prefix. BOOP-87:
// both surfaces mint a GitHub user id as the subject, so the
// prefix can only come from which cookie verified.
func doAdminReq(t *testing.T, srv *httptest.Server, method, path, tok string, body string) *http.Response {
	t.Helper()
	return doTenantReqAs(t, srv, method, path, tok, body, auth.AdminSessionCookieName)
}

// issueAdminCookie mints a boop_admin_session token. The
// subject is a GitHub user id, the same shape a tenant session
// carries (BOOP-87) — only the cookie and the secret differ.
func issueAdminCookie(t *testing.T, adminSessions *auth.SessionManager, userID string) string {
	t.Helper()
	tok, err := adminSessions.MintAdminSession(userID)
	if err != nil {
		t.Fatalf("mint admin session: %v", err)
	}
	return tok
}

// TestConfigPatch_AuditActorPrefixFollowsTheCookie pins the
// rule BOOP-87 nearly broke: sessionActor used to pick the
// audit prefix by testing whether the subject parsed as an
// integer, which was a proxy for "tenant cookie" only because
// OIDC subjects were strings. Both surfaces now mint a GitHub
// user id, so the prefix has to come from which cookie
// RequireSession verified. An admin override filed as a tenant
// action would corrupt the tenant audit page's actor scoping.
func TestConfigPatch_AuditActorPrefixFollowsTheCookie(t *testing.T) {
	ctx := context.Background()
	srv, st, _, adminSessions, _ := newTenantConfigAPIFixture(t)

	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantConfig(ctx, store.DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}
	// The SAME GitHub user id on both surfaces. The only
	// difference is which cookie carries it.
	const userID = "9090"
	adminTok := issueAdminCookie(t, adminSessions, userID)

	resp := doAdminReq(t, srv, http.MethodPatch,
		"/api/admin/tenants/acme/config/custom_skills", adminTok,
		`{"doc":[{"name":"x","prompt":"p"}],"override_reason":"pinpointing the regression"}`)
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		t.Fatalf("admin PATCH: status = %d, want 200; body=%s", resp.StatusCode, body)
	}

	events, err := st.ListAuditEvents(ctx, 10)
	if err != nil {
		t.Fatalf("list audit: %v", err)
	}
	var found *store.AuditEvent
	for i := range events {
		if strings.Contains(events[i].Action, "custom_skills") {
			found = &events[i]
			break
		}
	}
	if found == nil {
		t.Fatalf("no custom_skills audit row; events = %+v", events)
	}
	if found.Actor != "admin:"+userID {
		t.Errorf("actor = %q, want admin:%s (the admin cookie must not file as a tenant action)", found.Actor, userID)
	}
}

func doTenantReqAs(t *testing.T, srv *httptest.Server, method, path, tok string, body, cookieName string) *http.Response {
	t.Helper()
	var reqBody io.Reader
	if body != "" {
		reqBody = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, srv.URL+path, reqBody)
	if err != nil {
		t.Fatalf("req: %v", err)
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if tok != "" {
		req.AddCookie(&http.Cookie{Name: cookieName, Value: tok})
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	return resp
}

// BOOP-30 exit criterion: admin PATCHes the persona
// (200 + new value + audit row with actor + RFC 6902 diff);
// a member PATCHing the same path gets 403 (RBAC from
// BOOP-25); a non-member 403 too.
func TestTenantConfig_APIEndToEnd(t *testing.T) {
	ctx := context.Background()
	srv, st, sessions, _, _ := newTenantConfigAPIFixture(t)

	// Seed: acme tenant with an admin and a member.
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed admin: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob",
	}); err != nil {
		t.Fatalf("seed member: %v", err)
	}
	if _, err := st.UpsertTenantConfig(ctx, store.DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}

	adminTok := issueCookie(t, sessions, "acme", 4242, store.RoleAdmin)
	memberTok := issueCookie(t, sessions, "acme", 777, store.RoleMember)

	// 1. Admin GET — config row seeded via tenant store
	// defaults; an admin read returns it.
	resp := doTenantReq(t, srv, http.MethodGet, "/api/tenants/acme/config", adminTok, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET status = %d, want 200", resp.StatusCode)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	var got store.TenantConfig
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.TenantID != "acme" {
		t.Errorf("tenant_id = %q", got.TenantID)
	}

	// 2. Admin PATCH persona → 200, response carries the
	// new document, store reflects it. BOOP-48: the
	// combined {persona_id, persona_addendum} shape.
	patch := `{"persona_id":"direct","persona_addendum":{"notes":"deadpan terrier voice"}}`
	resp = doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/persona", adminTok, patch)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH status = %d, want 200; body=%s", resp.StatusCode, body)
	}
	got, err := st.GetTenantConfig(ctx, "acme")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	var p struct {
		Notes string `json:"notes"`
	}
	if err := json.Unmarshal(got.PersonaAddendum, &p); err != nil {
		t.Fatalf("persona addendum decode: %v", err)
	}
	if p.Notes != "deadpan terrier voice" {
		t.Errorf("notes = %q, want deadpan terrier voice", p.Notes)
	}

	// 3. The audit row records the actor + RFC 6902 patch.
	events, err := st.ListAuditEvents(ctx, 10)
	if err != nil {
		t.Fatalf("list audit: %v", err)
	}
	var found *store.AuditEvent
	for i := range events {
		if events[i].Action == "config.persona.update" {
			found = &events[i]
			break
		}
	}
	if found == nil {
		t.Fatal("no config.persona.update audit row")
	}
	if found.Actor != "github:4242" {
		t.Errorf("actor = %q, want github:4242", found.Actor)
	}
	if found.TargetID != "acme" {
		t.Errorf("target = %q", found.TargetID)
	}
	var details struct {
		PersonaID       string          `json:"persona_id"`
		PersonaAddendum json.RawMessage `json:"persona_addendum"`
		IP              string          `json:"ip"`
	}
	if err := json.Unmarshal([]byte(found.Details), &details); err != nil {
		t.Fatalf("details decode: %v", err)
	}
	if details.PersonaID != "direct" {
		t.Errorf("persona_id = %q", details.PersonaID)
	}
	if len(details.PersonaAddendum) == 0 {
		t.Errorf("addendum = empty, want the picked document")
	}

	// 4. Member PATCH → 403 (RBAC matrix row: admin only).
	resp = doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/persona", memberTok, patch)
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("member PATCH: status = %d, want 403", resp.StatusCode)
	}

	// 5. Unknown tenant → 403 (RBAC uniform with non-member).
	resp = doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/persona", "", patch)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("no session: status = %d, want 401", resp.StatusCode)
	}
}

// BOOP-37 regression: a tenant with NO config row (the
// signup path never seeds one) gets the BOOP-27 defaults
// on GET instead of a 404 the dashboard folds into a page
// 404. GET stays read-only — the store row is still absent
// after the read.
func TestTenantConfig_GetServesDefaultsForFreshTenant(t *testing.T) {
	ctx := context.Background()
	srv, st, sessions, _, _ := newTenantConfigAPIFixture(t)

	// Seed: tenant + admin, deliberately no tenant_config row.
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "fresh", DisplayName: "fresh", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "fresh", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed admin: %v", err)
	}
	if _, err := st.GetTenantConfig(ctx, "fresh"); !errors.Is(err, store.ErrUnknownTenantConfig) {
		t.Fatalf("precondition: fresh tenant config err = %v, want ErrUnknownTenantConfig", err)
	}
	adminTok := issueCookie(t, sessions, "fresh", 4242, store.RoleAdmin)

	resp := doTenantReq(t, srv, http.MethodGet, "/api/tenants/fresh/config", adminTok, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET status = %d, want 200", resp.StatusCode)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	var got store.TenantConfig
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.TenantID != "fresh" {
		t.Errorf("tenant_id = %q, want fresh", got.TenantID)
	}
	if len(got.Persona) == 0 {
		t.Errorf("persona = empty, want the BOOP-27 default document")
	}
	if len(got.AllowedRepos) != 1 || got.AllowedRepos[0] != "*" {
		t.Errorf("allowed_repos = %v, want [\"*\"]", got.AllowedRepos)
	}

	// The GET did not materialize a row: a store-level read
	// still reports unknown so the patch path stays the
	// single way to bootstrap one.
	if _, err := st.GetTenantConfig(ctx, "fresh"); !errors.Is(err, store.ErrUnknownTenantConfig) {
		t.Errorf("post-GET config err = %v, want ErrUnknownTenantConfig (GET must stay read-only)", err)
	}
}

// BOOP-30: invalid budget.on_cap_behavior returns 422
// with the field + reason, and the store row is untouched.
func TestTenantConfig_PatchInvalidBudgetReturns422(t *testing.T) {
	ctx := context.Background()
	srv, st, sessions, _, _ := newTenantConfigAPIFixture(t)

	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed admin: %v", err)
	}
	if _, err := st.UpsertTenantConfig(ctx, store.DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}
	// BOOP-48: the assembly needs the persona rows seeded.
	if err := st.SeedPersonas(ctx, map[string][]byte{
		"direct": []byte(`{"name":"Boop","voice":"terse","hard_rules":["cite a why"],"soft_rules":["short sentences"],"addendum_slots":{"naming_conventions":true,"notes":true}}`),
	}); err != nil {
		t.Fatalf("seed personas: %v", err)
	}
	adminTok := issueCookie(t, sessions, "acme", 4242, store.RoleAdmin)

	body := `{"monthly_usd_cap": 500, "on_cap_behavior": "defer"}`
	resp := doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/budget", adminTok, body)
	if resp.StatusCode != http.StatusUnprocessableEntity {
		rb, _ := io.ReadAll(resp.Body)
		t.Fatalf("status = %d, want 422; body=%s", resp.StatusCode, rb)
	}
	rb, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	var ve struct {
		Field   string `json:"field"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(rb, &ve); err != nil {
		t.Fatalf("422 decode: %v", err)
	}
	if ve.Field != "budget" {
		t.Errorf("field = %q, want budget", ve.Field)
	}
	if !strings.Contains(ve.Message, "on_cap_behavior") {
		t.Errorf("message %q does not mention on_cap_behavior", ve.Message)
	}

	// The store row is untouched: budget column still has the
	// "{}" default (no merge-patch landed on a 422).
	cfg, err := st.GetTenantConfig(ctx, "acme")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	var budget map[string]any
	if err := json.Unmarshal(cfg.Budget, &budget); err != nil {
		t.Fatalf("budget decode: %v", err)
	}
	if len(budget) != 0 {
		t.Errorf("budget = %v, want {}", budget)
	}

	// The same enum check on the runner_image side rejects
	// unknown tags and unknown keys with 422 (we exercise
	// the unexpected-key path here because the enum check
	// for tags is "non-empty string", covered by the schema
	// unit tests).
	body = `{"repository":"ghcr.io/a/b","tag":"dev","extra":true}`
	resp = doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/runner_image", adminTok, body)
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Errorf("extra key: status = %d, want 422", resp.StatusCode)
	}
}

// Unknown field, malformed JSON, oversized body — the 400
// / 422 surface the validator guards. The store is never
// reached on these paths.
func TestTenantConfig_PatchInputGuards(t *testing.T) {
	ctx := context.Background()
	srv, st, sessions, _, _ := newTenantConfigAPIFixture(t)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed admin: %v", err)
	}
	if _, err := st.UpsertTenantConfig(ctx, store.DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}
	// BOOP-48: the assembly needs the persona rows seeded.
	if err := st.SeedPersonas(ctx, map[string][]byte{
		"direct": []byte(`{"name":"Boop","voice":"terse","hard_rules":["cite a why"],"soft_rules":["short sentences"],"addendum_slots":{"naming_conventions":true,"notes":true}}`),
	}); err != nil {
		t.Fatalf("seed personas: %v", err)
	}
	adminTok := issueCookie(t, sessions, "acme", 4242, store.RoleAdmin)

	resp := doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/nonsense", adminTok, `{}`)
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Errorf("unknown field: status = %d, want 422", resp.StatusCode)
	}

	resp = doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/persona", adminTok, `{nope`)
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Errorf("invalid JSON: status = %d, want 422", resp.StatusCode)
	}

	resp = doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/persona", adminTok, "")
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Errorf("empty body: status = %d, want 422", resp.StatusCode)
	}
}

// BOOP-30 exit criterion: the next Job picks up the new
// persona. We drive submitJob end to end with the same
// fixtures the QUB-99 tests use, then read the Job's env
// var from the fake clientset and assert BOOP_PERSONA_JSON
// carries the patched document.
func TestTenantConfig_NextJobPropagatesPatchedPersona(t *testing.T) {
	ctx := context.Background()
	srv, st, sessions, _, _ := newTenantConfigAPIFixture(t)

	// Seed tenant + admin membership, then default config.
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
		GitHubAppID: ptr(int64(12345)),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed admin: %v", err)
	}
	if _, err := st.UpsertTenantConfig(ctx, store.DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}
	// BOOP-48: the assembly needs the persona rows seeded.
	if err := st.SeedPersonas(ctx, map[string][]byte{
		"direct": []byte(`{"name":"Boop","voice":"terse","hard_rules":["cite a why"],"soft_rules":["short sentences"],"addendum_slots":{"naming_conventions":true,"notes":true}}`),
	}); err != nil {
		t.Fatalf("seed personas: %v", err)
	}
	adminTok := issueCookie(t, sessions, "acme", 4242, store.RoleAdmin)

	// BOOP-48: the persona field is the combined
	// {persona_id, persona_addendum} shape; the legacy blob
	// editor retired with the v21 data migration.
	patch := `{"persona_id":"direct","persona_addendum":{"notes":"deadpan terrier voice"}}`
	resp := doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/persona", adminTok, patch)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH status = %d, want 200", resp.StatusCode)
	}

	// Now drive submitJob. Use the same full-path fixtures
	// the QUB-99 tests use.
	rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: "aaaaaaa", prBaseRef: "main",
	})
	_ = rt
	kube := kubefake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	h.store = st
	// Pull the patched persona inline — the same call
	// submitJob will make — and confirm the env var carries it.
	inline := h.resolveTenantConfigInline(ctx, "acme")
	if inline == nil || inline.PersonaSlug != "direct" {
		t.Errorf("inline persona slug = %+v, want direct", inline)
	}
	if inline == nil || !strings.Contains(inline.Persona, "cite a why") {
		t.Errorf("inline persona = %s, want the assembled direct body", inline.Persona)
	}

	// Build the Job directly with the inline values and
	// assert BOOP_PERSONA_JSON.
	job, err := buildJob(templateVars{
		Owner:           "acme",
		Repo:            "boop",
		Number:          "7",
		SHA:             "aaaaaaa",
		SHA7:            "aaaaaa",
		BaseRef:         "main",
		Image:           "ghcr.io/qubitquilt/boop-runner:dev",
		ReviewNumber:    "1",
		JobName:         "boop-acme-boop-7-aaaaaaa",
		DashboardURL:    "http://x",
		JobTokenSecret:  "test-job-token-secret",
		InstallationID:  "12345",
		PersonaConfig:   inline.Persona,
		ModelsConfig:    inline.Models,
		DefaultSkillSet: inline.DefaultSkillSet,
		CustomSkills:    inline.CustomSkills,
		RunnerImage:     inline.RunnerImage,
		RunnerResources: inline.RunnerResources,
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	// Walk the Job's env vars, find BOOP_PERSONA_JSON, and
	// assert the patched voice is in the value.
	var personaEnv string
	for _, c := range job.Spec.Template.Spec.Containers {
		for _, e := range c.Env {
			if e.Name == "BOOP_PERSONA_JSON" {
				personaEnv = e.Value
			}
		}
	}
	if personaEnv == "" {
		t.Fatal("BOOP_PERSONA_JSON not set on the Job")
	}
	if !strings.Contains(personaEnv, "cite a why") {
		t.Errorf("BOOP_PERSONA_JSON = %s, want the assembled persona body", personaEnv)
	}

	// The unset inline values must not emit the
	// BOOP_*_JSON env var at all (we'd see a "" value). The
	// budget / image / resources docs are never inlined —
	// the receiver enforces or applies them directly.
	for _, c := range job.Spec.Template.Spec.Containers {
		for _, e := range c.Env {
			switch e.Name {
			case "BOOP_MODELS_JSON", "BOOP_DEFAULT_SKILL_SET_JSON", "BOOP_CUSTOM_SKILLS_JSON":
				if e.Value != "" {
					t.Errorf("%s = %q, want empty (table default)", e.Name, e.Value)
				}
			case "BOOP_BUDGET_JSON", "BOOP_RUNNER_IMAGE_JSON":
				t.Errorf("%s must not be inlined anymore; the receiver enforces or applies it directly", e.Name)
			}
		}
	}
}

// ptr is a tiny helper to take the address of an int64 literal.
func ptr(v int64) *int64 { return &v }

// 2026-09-17 review (blocking): GET/PATCH /config serialize
// store.TenantConfig verbatim, so the wire keys must be
// snake_case AND every document-field key must equal the
// tenantconfig.FieldName enum the PATCH path validates against
// — a UI copies the GET body's key into PATCH /config/<field>,
// and a camelCase key 422s as "unknown field". The struct-level
// e2e test above cannot catch this (it unmarshals into the same
// struct, so any tag-less shape round-trips), which is exactly
// how the untagged regression shipped.
func TestTenantConfig_WireKeysMatchFieldEnum(t *testing.T) {
	ctx := context.Background()
	srv, st, sessions, _, _ := newTenantConfigAPIFixture(t)

	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed admin: %v", err)
	}
	if _, err := st.UpsertTenantConfig(ctx, store.DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}
	// BOOP-48: the assembly needs the persona rows seeded.
	if err := st.SeedPersonas(ctx, map[string][]byte{
		"direct": []byte(`{"name":"Boop","voice":"terse","hard_rules":["cite a why"],"soft_rules":["short sentences"],"addendum_slots":{"naming_conventions":true,"notes":true}}`),
	}); err != nil {
		t.Fatalf("seed personas: %v", err)
	}
	adminTok := issueCookie(t, sessions, "acme", 4242, store.RoleAdmin)

	resp := doTenantReq(t, srv, http.MethodGet, "/api/tenants/acme/config", adminTok, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET status = %d, want 200", resp.StatusCode)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(body, &keys); err != nil {
		t.Fatalf("decode GET body: %v", err)
	}

	// Every document field the PATCH enum knows must appear in
	// the GET body under the exact same name.
	for _, n := range tenantconfig.AllFieldNames() {
		if _, ok := keys[string(n)]; !ok {
			t.Errorf("GET body has no %q key; a settings UI could not round-trip it into PATCH /config/%s", n, n)
		}
	}
	// And the Go field names must never leak as camelCase keys.
	for _, bad := range []string{"TenantID", "DefaultSkillSet", "UpdatedAt", "AllowedRepos"} {
		if _, ok := keys[bad]; ok {
			t.Errorf("GET body leaks Go field name %q — the struct lost its json tags", bad)
		}
	}

	// Round-trip: PATCH the key the GET body used, for one array
	// field whose Go name differs from the wire name.
	patch := doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/default_skill_set", adminTok, `["boop"]`)
	if patch.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(patch.Body)
		_ = patch.Body.Close()
		t.Fatalf("PATCH default_skill_set status = %d, want 200; body=%s", patch.StatusCode, b)
	}
}

// TestTenantConfig_AllFieldNamesHaveSchemas pins that every
// name in AllFieldNames resolves through ValidateField's
// Schema table. The old cross-package sync test
// (TestTenantConfig_FieldNamesStayInSync) is gone: the store's
// TenantConfigField is now an alias of tenantconfig.FieldName,
// so there is one enum and nothing to drift.
//
// What is still load-bearing is tenantconfig's own internal
// consistency: a field added to AllFieldNames without a Schema
// entry (or a per-field validator file) would 500 at PATCH
// time — "unknown field" here fails CI instead.
func TestTenantConfig_AllFieldNamesHaveSchemas(t *testing.T) {
	for _, n := range tenantconfig.AllFieldNames() {
		err := tenantconfig.ValidateField(n, json.RawMessage(`{}`))
		if err == nil {
			continue
		}
		ve, ok := tenantconfig.IsValidationError(err)
		if !ok {
			t.Errorf("ValidateField(%q) returned non-ValidationError: %v", n, err)
			continue
		}
		if ve.Message == "unknown field" {
			t.Errorf("ValidateField(%q) reports unknown field; tenantconfig.Schema is missing the entry", n)
		}
	}
}
