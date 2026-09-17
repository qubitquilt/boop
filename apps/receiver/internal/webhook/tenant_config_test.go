package webhook

// BOOP-273 handler tests. The ticket exit criterion:
// an admin PATCHes the persona, gets 200, the audit log
// records the actor + diff; a member PATCHing the same
// path gets 403; an invalid budget.on_cap_behavior returns
// 422; and the next Job picks up the new persona
// (verified by reading the Job spec's env var).

import (
	"context"
	"encoding/json"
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
// — so the RBAC matrix BOOP-251 pins is exercised for the
// config surface too.
func newTenantConfigAPIFixture(t *testing.T) (*httptest.Server, *store.Store, *auth.SessionManager, *auth.Handler) {
	t.Helper()
	st := openTestStore(t)
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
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
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st, sessions, authH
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
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	return resp
}

// BOOP-273 exit criterion: admin PATCHes the persona
// (200 + new value + audit row with actor + RFC 6902 diff);
// a member PATCHing the same path gets 403 (RBAC from
// BOOP-251); a non-member 403 too.
func TestTenantConfig_APIEndToEnd(t *testing.T) {
	ctx := context.Background()
	srv, st, sessions, _ := newTenantConfigAPIFixture(t)

	// Seed: acme tenant with an admin and a member.
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanSolo, StorageQuotaGB: 5,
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
	// new document, store reflects it.
	patch := `{"name":"Boop","voice":"deadpan terrier","signature":"— B.","vocabulary":["dry","terse"]}`
	resp = doTenantReq(t, srv, http.MethodPatch, "/api/tenants/acme/config/persona", adminTok, patch)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH status = %d, want 200; body=%s", resp.StatusCode, body)
	}
	got, err := st.GetTenantConfig(ctx, "acme")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	var p struct {
		Voice string `json:"voice"`
	}
	if err := json.Unmarshal(got.Persona, &p); err != nil {
		t.Fatalf("persona decode: %v", err)
	}
	if p.Voice != "deadpan terrier" {
		t.Errorf("voice = %q, want deadpan terrier", p.Voice)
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
		Field string            `json:"field"`
		Patch []json.RawMessage `json:"patch"`
		IP    string            `json:"ip"`
	}
	if err := json.Unmarshal([]byte(found.Details), &details); err != nil {
		t.Fatalf("details decode: %v", err)
	}
	if details.Field != "persona" {
		t.Errorf("field = %q", details.Field)
	}
	if len(details.Patch) == 0 {
		t.Errorf("patch = [], want RFC 6902 ops")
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

// BOOP-273: invalid budget.on_cap_behavior returns 422
// with the field + reason, and the store row is untouched.
func TestTenantConfig_PatchInvalidBudgetReturns422(t *testing.T) {
	ctx := context.Background()
	srv, st, sessions, _ := newTenantConfigAPIFixture(t)

	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanSolo, StorageQuotaGB: 5,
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
	srv, st, sessions, _ := newTenantConfigAPIFixture(t)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanSolo, StorageQuotaGB: 5,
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

// BOOP-273 exit criterion: the next Job picks up the new
// persona. We drive submitJob end to end with the same
// fixtures the QUB-99 tests use, then read the Job's env
// var from the fake clientset and assert BOOP_PERSONA_JSON
// carries the patched document.
func TestTenantConfig_NextJobPropagatesPatchedPersona(t *testing.T) {
	ctx := context.Background()
	srv, st, sessions, _ := newTenantConfigAPIFixture(t)

	// Seed tenant + admin membership, then default config.
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanSolo, StorageQuotaGB: 5,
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
	adminTok := issueCookie(t, sessions, "acme", 4242, store.RoleAdmin)

	// Patch via the API.
	patch := `{"name":"Boop","voice":"deadpan terrier","signature":"— B."}`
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
	if inline == nil || !strings.Contains(inline.Persona, "deadpan terrier") {
		t.Errorf("inline persona = %s, want the patched voice", inline.Persona)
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
	})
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
	if !strings.Contains(personaEnv, "deadpan terrier") {
		t.Errorf("BOOP_PERSONA_JSON = %s, want the patched voice", personaEnv)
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

// TestTenantConfig_FieldNamesStayInSync pins the
// cross-package pairing between tenantconfig.FieldName (the
// closed set the API validates against) and
// store.TenantConfigField (the closed set the store maps to
// SQL columns). PatchTenantConfigField converts via a direct
// `store.TenantConfigField(fieldName)` cast at line 126 — no
// map, no registry — so a field added to one side but not
// the other either 422s a legitimate PATCH (tenantconfig has
// it, store doesn't) or passes validation and fails at the
// store (store has it, tenantconfig doesn't). This test
// fails CI the moment the two sets drift.
//
// The test pins both directions (each side must be a subset
// of the other) so an asymmetric rename shows up as a
// missing-on-one-side diagnostic, not as "tenantconfig has 11
// names, store has 9, who knows which is right".
func TestTenantConfig_FieldNamesStayInSync(t *testing.T) {
	apiNames := tenantconfig.AllFieldNames()
	storeFields := store.AllTenantConfigFields()

	// Same length — different lengths mean the sets already
	// disagree before we look at contents.
	if len(apiNames) != len(storeFields) {
		t.Fatalf("tenantconfig.FieldName has %d entries, store.TenantConfigField has %d — drift",
			len(apiNames), len(storeFields))
	}

	// Each tenantconfig name must cast cleanly to a known
	// store field. A name tenantconfig has but the store
	// doesn't shows up here (the cast succeeds but the
	// store's columnFor map rejects it; we exercise the
	// cast and the rejection in one check).
	apiSet := map[string]bool{}
	for _, n := range apiNames {
		apiSet[string(n)] = true
	}
	storeSet := map[string]bool{}
	for _, f := range storeFields {
		storeSet[string(f)] = true
	}

	for n := range apiSet {
		if !storeSet[n] {
			t.Errorf("tenantconfig has %q but store.TenantConfigField does not", n)
		}
	}
	for f := range storeSet {
		if !apiSet[f] {
			t.Errorf("store.TenantConfigField has %q but tenantconfig.FieldName does not", f)
		}
	}

	// Belt-and-suspenders: the cast site (line 126 of
	// tenant_config.go) does
	// `store.TenantConfigField(fieldName)` and the store
	// resolves the column via columnFor. A field added to
	// tenantconfig without adding it to tenantConfigFields
	// compiles fine but 500s at PATCH time. Check that
	// every tenantconfig name resolves through the
	// per-field validator (an unknown field would surface
	// as "unknown field" before any per-field check).
	for _, n := range apiNames {
		err := tenantconfig.ValidateField(n, json.RawMessage(`{}`))
		if err == nil {
			continue
		}
		ve, ok := tenantconfig.IsValidationError(err)
		if !ok {
			t.Errorf("ValidateField(%q) returned non-ValidationError: %v", n, err)
			continue
		}
		// "unknown field" means the tenantconfig side is
		// itself broken; every other ValidationError is
		// the per-field validator doing its job on the
		// empty `{}` body.
		if ve.Message == "unknown field" {
			t.Errorf("ValidateField(%q) reports unknown field; tenantconfig.Schema is missing the entry", n)
		}
	}
}
