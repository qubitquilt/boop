package webhook

// BOOP-38 / 282 / 283 / 284: the phase-12 tenant API
// endpoints end-to-end, composed the way main.go wires
// them. Follows the tenant_api_test.go fixture discipline
// (acme / other tenants; alice admin, bob member) and adds
// the phase-12 routes, a noop KMS provider, and an
// optional GitHub manager for the invite-by-login path.

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// phase12FixtureOpts are the per-test handler seams: the
// GitHub manager (invite lookup) and the platform
// OpenRouter key (model probe).
type phase12FixtureOpts struct {
	gh               ghClientAPI
	openRouterAPIKey string
}

// newPhase12Fixture wires a real store, a webhook handler
// over it, and the auth middlewares in main.go's
// composition — plus the phase-12 routes.
func newPhase12Fixture(t *testing.T, opts phase12FixtureOpts) (*httptest.Server, *store.Store, *auth.SessionManager) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	for _, tc := range []struct{ id, name string }{
		{"acme", "Acme Corp"},
		{"other", "Other Inc"},
	} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{ID: tc.id, DisplayName: tc.name, Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 10}); err != nil {
			t.Fatalf("seed tenant %s: %v", tc.id, err)
		}
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{TenantID: "acme", Owner: "acme", Name: "boop", DefaultBranch: "main"}); err != nil {
		t.Fatalf("seed repo: %v", err)
	}
	for _, m := range []store.Membership{
		{TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice"},
		{TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob"},
		{TenantID: "acme", UserID: 555, Role: store.RoleAdmin, GitHubLogin: "carol"},
		{TenantID: "other", UserID: 888, Role: store.RoleAdmin, GitHubLogin: "dave"},
	} {
		if _, err := st.UpsertMembership(ctx, m); err != nil {
			t.Fatalf("seed membership: %v", err)
		}
	}
	base := clampToToday(time.Now().UTC().Add(-time.Hour))
	for _, run := range []store.Run{
		{ID: "boop-acme-boop-1-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1, CommitSHA: "aaaaaaa", BaseRef: "main", ReviewNumber: 1, Reason: "pull_request.opened", InstallationID: 1, Status: store.StatusSucceeded, StartedAt: base, TenantID: "acme"},
		{ID: "boop-acme-boop-2-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 2, CommitSHA: "bbbbbbb", BaseRef: "main", ReviewNumber: 1, Reason: "pull_request.opened", InstallationID: 1, Status: store.StatusRunning, StartedAt: base.Add(time.Minute), TenantID: "acme"},
	} {
		if _, err := st.UpsertRun(ctx, run); err != nil {
			t.Fatalf("seed run %s: %v", run.ID, err)
		}
	}
	if err := st.ReplaceFindings(ctx, "boop-acme-boop-1-aaaaaaa", []store.Finding{
		{ID: "f-1", RunID: "boop-acme-boop-1-aaaaaaa", Lens: "silent-fallbacks", Severity: "blocking", Path: strPtr("src/a.ts"), Line: intPtr(10), Headline: "Silent fallback", Rationale: "swallows the error", Posted: true, RecordedAt: base.Add(2 * time.Minute)},
		{ID: "f-2", RunID: "boop-acme-boop-1-aaaaaaa", Lens: "magic-values", Severity: "info", Headline: "Magic number", Rationale: "unexplained constant", Posted: false, RejectedReason: strPtr("kill-filter"), RecordedAt: base.Add(2 * time.Minute)},
	}); err != nil {
		t.Fatalf("seed findings: %v", err)
	}
	if err := st.RecordTelemetry(ctx, store.Telemetry{
		RunID: "boop-acme-boop-1-aaaaaaa", Model: "anthropic/claude-3.5-sonnet", Provider: "anthropic",
		InputTokens: 1000, OutputTokens: 500, TotalTokens: 1500, ReasoningTokens: 50,
		CacheReadTokens: 200, CostUSD: 0.01, CostPromptUSD: 0.006, CostCompletionUSD: 0.004,
		StepCount: 7, RecordedAt: base.Add(2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed telemetry: %v", err)
	}
	if err := st.ReplaceLensTelemetry(ctx, "boop-acme-boop-1-aaaaaaa", []store.LensTelemetry{
		{RunID: "boop-acme-boop-1-aaaaaaa", Lens: "silent-fallbacks", Model: "anthropic/claude-3.5-sonnet",
			InputTokens: 400, OutputTokens: 200, CacheReadTokens: 100, CostUSD: 0.004, StepCount: 3, RecordedAt: base.Add(2 * time.Minute)},
	}); err != nil {
		t.Fatalf("seed lens telemetry: %v", err)
	}

	wh := &Handler{
		cfg:         Config{JobTokenSecret: "test-job-token-secret", OpenRouterAPIKey: opts.openRouterAPIKey},
		store:       st,
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kmsProvider: kms.NewNoop(),
		ghClient:    opts.gh,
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
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRunGet)))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/findings", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRunFindings)))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/telemetry", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRunTelemetry)))
	mux.HandleFunc("GET /api/skills", authH.RequireSession(wh.TenantSkills))
	mux.HandleFunc("POST /api/tenants/{id}/models/test", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantModelTest)))
	mux.HandleFunc("GET /api/tenants/{id}/secrets", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantSecretsGet)))
	mux.HandleFunc("PUT /api/tenants/{id}/secrets/{kind}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantSecretPut)))
	mux.HandleFunc("GET /api/tenants/{id}/providers", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantProvidersGet)))
	mux.HandleFunc("PUT /api/tenants/{id}/providers/{slot}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantProviderPut)))
	mux.HandleFunc("DELETE /api/tenants/{id}/providers/{slot}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantProviderDelete)))
	mux.HandleFunc("GET /api/tenants/{id}/repos", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantReposGet)))
	mux.HandleFunc("DELETE /api/tenants/{id}/repos/{owner}/{name}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantRepoRemove)))
	mux.HandleFunc("GET /api/tenants/{id}/members", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantMembersGet)))
	mux.HandleFunc("POST /api/tenants/{id}/members", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantMemberInvite)))
	mux.HandleFunc("PATCH /api/tenants/{id}/members/{userID}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantMemberRole)))
	mux.HandleFunc("DELETE /api/tenants/{id}/members/{userID}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantMemberRemove)))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st, sessions
}

func strPtr(s string) *string { return &s }
func intPtr(i int) *int       { return &i }

// phase12Do issues an authenticated request with a method +
// body against the fixture server.
func phase12Do(t *testing.T, srv *httptest.Server, tok, method, path, body string) (int, string) {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, srv.URL+path, reader)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if tok != "" {
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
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
	return resp.StatusCode, string(raw)
}

// sessionToken mints a session JWT for the actor (same
// helper contract as tenant_api_test.go).
func phase12Token(t *testing.T, sessions *auth.SessionManager, tenantID string, userID int64, role store.Role) string {
	t.Helper()
	return sessionToken(t, sessions, tenantID, userID, role)
}

// TestTenantRunDetailReads is BOOP-38's surface: one run,
// its findings, and its telemetry — member-gated,
// tenant-scoped (cross-tenant run ids are 404).
func TestTenantRunDetailReads(t *testing.T) {
	srv, _, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
	admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)
	member := phase12Token(t, sessions, "acme", 777, store.RoleMember)
	other := phase12Token(t, sessions, "other", 888, store.RoleAdmin)

	const runID = "boop-acme-boop-1-aaaaaaa"

	t.Run("member reads the run", func(t *testing.T) {
		code, body := phase12Do(t, srv, member, http.MethodGet, "/api/tenants/acme/runs/"+runID, "")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantRunResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got.ID != runID || got.Model != "anthropic/claude-3.5-sonnet" || got.TotalTokens != 1500 {
			t.Errorf("run = %+v", got)
		}
	})

	t.Run("unknown run is 404", func(t *testing.T) {
		code, _ := phase12Do(t, srv, member, http.MethodGet, "/api/tenants/acme/runs/boop-nope-1-xxxxxxx", "")
		if code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", code)
		}
	})

	t.Run("cross-tenant run is 404, not 403", func(t *testing.T) {
		code, _ := phase12Do(t, srv, other, http.MethodGet, "/api/tenants/other/runs/"+runID, "")
		if code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404 (run outside tenant)", code)
		}
	})

	t.Run("unauthenticated is 401", func(t *testing.T) {
		code, _ := phase12Do(t, srv, "", http.MethodGet, "/api/tenants/acme/runs/"+runID, "")
		if code != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401", code)
		}
	})

	t.Run("findings project the store rows", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodGet, "/api/tenants/acme/runs/"+runID+"/findings", "")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantFindingsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got.RunID != runID || len(got.Findings) != 2 {
			t.Fatalf("findings = %+v", got)
		}
		if got.Findings[0].Headline != "Silent fallback" || !got.Findings[0].Posted {
			t.Errorf("first finding = %+v, want the posted blocking row first", got.Findings[0])
		}
		if got.Findings[1].Posted || got.Findings[1].RejectedReason == nil {
			t.Errorf("second finding = %+v, want the rejected row", got.Findings[1])
		}
	})

	t.Run("telemetry aggregates + lens rows", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodGet, "/api/tenants/acme/runs/"+runID+"/telemetry", "")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantRunTelemetryResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got.RunID != runID || got.TotalTokens != 1500 || got.CostPromptUSD != 0.006 {
			t.Errorf("telemetry = %+v", got)
		}
		if len(got.Lenses) != 1 || got.Lenses[0].Lens != "silent-fallbacks" || got.Lenses[0].TotalTokens != 600 {
			t.Errorf("lenses = %+v", got.Lenses)
		}
	})

	t.Run("telemetry for a run without rows zero-values", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodGet, "/api/tenants/acme/runs/boop-acme-boop-2-bbbbbbb/telemetry", "")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantRunTelemetryResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got.TotalTokens != 0 || got.Lenses == nil || len(got.Lenses) != 0 {
			t.Errorf("telemetry = %+v, want zeroed with empty lenses", got)
		}
	})
}

// TestTenantRunDetail_TelemetryStoreFailure is review F1: a
// real store failure must not render as the "no telemetry
// yet" zero state — only sql.ErrNoRows does.
func TestTenantRunDetail_TelemetryStoreFailure(t *testing.T) {
	_, _, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
	// Point the server's routes at a handler whose store
	// reads fail via a closed store. Simplest honest break:
	// build a second handler over a store opened and
	// immediately closed, mounted on the same mux shape.
	stBroken := storetest.Open(t)
	if err := stBroken.Close(); err != nil {
		t.Fatalf("close broken store: %v", err)
	}
	sessions2, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	_ = sessions2
	whBroken := &Handler{
		cfg:         Config{JobTokenSecret: "k"},
		store:       stBroken,
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kmsProvider: kms.NewNoop(),
	}
	// Bare mux — no auth middleware. The RBAC layer fails
	// closed (403) on a broken store before the handler ever
	// runs, so this test pins the handlers' own behavior.
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}", whBroken.TenantRunGet)
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/telemetry", whBroken.TenantRunTelemetry)
	srv2 := httptest.NewServer(mux)
	t.Cleanup(srv2.Close)

	for path, want := range map[string]int{
		"/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa":           http.StatusInternalServerError,
		"/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/telemetry": http.StatusInternalServerError,
	} {
		code, _ := phase12Do(t, srv2, "", http.MethodGet, path, "")
		if code != want {
			t.Errorf("%s: status = %d, want %d (store failure must not be the zero state)", path, code, want)
		}
	}
	_ = sessions
}

// readCatalogPin reads the shared, hand-maintained fixture that pins
// the review catalog's member names. Both this test and the runner's
// preflight test (apps/runner/scripts/status.test.ts) read the same
// file, so a catalog change edits one place — not two hand-copied
// lists. The file's own "purpose" field documents who reads it and
// that it is not generator output.
//
// The path is relative to the package directory, which is the working
// directory `go test` guarantees for tests in this package.
func readCatalogPin(t *testing.T) []string {
	t.Helper()
	const pinPath = "../../../k8s/base/runner-config/skills/boop/review/_catalog-pin.json"
	data, err := os.ReadFile(pinPath)
	if err != nil {
		t.Fatalf("read catalog pin %s: %v", pinPath, err)
	}
	var pin struct {
		Purpose string   `json:"purpose"`
		Skills  []string `json:"skills"`
	}
	if err := json.Unmarshal(data, &pin); err != nil {
		t.Fatalf("parse catalog pin %s: %v", pinPath, err)
	}
	if len(pin.Skills) == 0 {
		t.Fatalf("catalog pin %s holds no skills", pinPath)
	}
	return pin.Skills
}

// TestTenantSkillsCatalog is BOOP-39 D4: the catalog the
// runner mounts is what the API returns.
func TestTenantSkillsCatalog(t *testing.T) {
	srv, _, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
	member := phase12Token(t, sessions, "acme", 777, store.RoleMember)

	code, body := phase12Do(t, srv, member, http.MethodGet, "/api/skills", "")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got SkillsResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	// The tenant-facing catalog is pinned by name, not by count: the
	// pin fails on a dropped lens, an added lens, and a swapped lens
	// (same count, different names). The name list is read from a
	// hand-maintained fixture shared with the runner's preflight test
	// — one edit point per catalog change, not two hand-copied lists.
	// The fixture is the pin, not a mirror of the generator's output:
	// a lens dropped or swapped in the catalog fails here even when
	// the count is unchanged. (The generator's own drift suite,
	// apps/runner/scripts/gen-skill-index.test.ts, byte-checks
	// skillvolumes_gen.go against the .md sources; this pin is the
	// tenant-API side of that same contract.)
	wantSkills := make(map[string]bool)
	for _, id := range readCatalogPin(t) {
		wantSkills[id] = true
	}
	ids := map[string]bool{}
	for _, s := range got.Skills {
		ids[s.ID] = true
		if s.Title == "" {
			t.Errorf("skill %q has an empty title", s.ID)
		}
	}
	for id := range wantSkills {
		if !ids[id] {
			t.Errorf("skill %q missing from catalog", id)
		}
	}
	for id := range ids {
		if !wantSkills[id] {
			t.Errorf("unexpected skill %q in catalog", id)
		}
	}
	if ids["contract"] {
		t.Errorf("the _contract fragment must not surface as a skill")
	}

	code, _ = phase12Do(t, srv, "", http.MethodGet, "/api/skills", "")
	if code != http.StatusUnauthorized {
		t.Fatalf("unauth status = %d, want 401", code)
	}
}

// TestTenantModelTest is BOOP-39 D3: the probe uses the
// receiver-held platform key; unknown models are 400s.
func TestTenantModelTest(t *testing.T) {
	orig := openRouterModelsFetch
	t.Cleanup(func() { openRouterModelsFetch = orig })

	t.Run("no platform key is a 503", func(t *testing.T) {
		srv, _, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
		admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)
		code, _ := phase12Do(t, srv, admin, http.MethodPost, "/api/tenants/acme/models/test", `{"model":"anthropic/claude-3.5-sonnet"}`)
		if code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503", code)
		}
	})

	t.Run("probe transport failure returns the generic body (review F5)", func(t *testing.T) {
		openRouterModelsFetch = func(ctx context.Context, apiKey string) ([]openRouterModel, error) {
			return nil, fmt.Errorf("dial tcp 10.0.0.9:443: connect: host unreachable; secret detail")
		}
		srv, _, sessions := newPhase12Fixture(t, phase12FixtureOpts{openRouterAPIKey: "test-key"})
		admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)
		code, body := phase12Do(t, srv, admin, http.MethodPost, "/api/tenants/acme/models/test", `{"model":"anthropic/claude-3.5-sonnet"}`)
		if code != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502", code)
		}
		if strings.Contains(body, "dial tcp") || strings.Contains(body, "secret detail") {
			t.Errorf("body leaked the transport detail: %s", body)
		}
	})

	t.Run("known model returns metadata", func(t *testing.T) {
		openRouterModelsFetch = func(ctx context.Context, apiKey string) ([]openRouterModel, error) {
			if apiKey != "test-key" {
				t.Errorf("apiKey = %q, want the platform key", apiKey)
			}
			return []openRouterModel{{ID: "anthropic/claude-3.5-sonnet", Name: "Claude 3.5 Sonnet", ContextLength: 200000, PromptCost: 3, CompletionCost: 15}}, nil
		}
		srv, _, sessions := newPhase12Fixture(t, phase12FixtureOpts{openRouterAPIKey: "test-key"})
		admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)
		code, body := phase12Do(t, srv, admin, http.MethodPost, "/api/tenants/acme/models/test", `{"model":"anthropic/claude-3.5-sonnet"}`)
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got ModelTestResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got.ID != "anthropic/claude-3.5-sonnet" || got.ContextLength != 200000 || got.CompletionCostUSDPerMTok != 15 {
			t.Errorf("response = %+v", got)
		}
	})

	t.Run("unknown model is a 400 naming the field", func(t *testing.T) {
		openRouterModelsFetch = func(ctx context.Context, apiKey string) ([]openRouterModel, error) {
			return []openRouterModel{{ID: "openai/gpt-4o"}}, nil
		}
		srv, _, sessions := newPhase12Fixture(t, phase12FixtureOpts{openRouterAPIKey: "test-key"})
		admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)
		code, body := phase12Do(t, srv, admin, http.MethodPost, "/api/tenants/acme/models/test", `{"model":"anthropic/nope"}`)
		if code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400; body=%s", code, body)
		}
		var got struct {
			Field string `json:"field"`
		}
		_ = json.Unmarshal([]byte(body), &got)
		if got.Field != "model" {
			t.Errorf("field = %q, want model", got.Field)
		}
	})

	t.Run("member role is 403", func(t *testing.T) {
		srv, _, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
		member := phase12Token(t, sessions, "acme", 777, store.RoleMember)
		code, _ := phase12Do(t, srv, member, http.MethodPost, "/api/tenants/acme/models/test", `{"model":"x"}`)
		if code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", code)
		}
	})

	t.Run("empty model is a 400", func(t *testing.T) {
		srv, _, sessions := newPhase12Fixture(t, phase12FixtureOpts{openRouterAPIKey: "test-key"})
		admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)
		code, _ := phase12Do(t, srv, admin, http.MethodPost, "/api/tenants/acme/models/test", `{}`)
		if code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400", code)
		}
	})
}

// TestTenantSecretsEndpoints is BOOP-40: PUT stores
// ciphertext + fingerprint, GET returns stamps only.
func TestTenantSecretsEndpoints(t *testing.T) {
	srv, st, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
	admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)
	member := phase12Token(t, sessions, "acme", 777, store.RoleMember)
	ctx := context.Background()

	t.Run("put stores + returns the fingerprint", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/secrets/openrouter", `{"value":"sk-or-v1-abcdef0123456789"}`)
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var stamp TenantSecretStamp
		if err := json.Unmarshal([]byte(body), &stamp); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if stamp.Kind != store.SecretOpenRouter || !strings.HasPrefix(stamp.Fingerprint, "sha256:") {
			t.Fatalf("stamp = %+v", stamp)
		}
		if stamp.Fingerprint != secretFingerprint([]byte("sk-or-v1-abcdef0123456789")) {
			t.Errorf("fingerprint = %q, want the sha256[:12] of the value", stamp.Fingerprint)
		}
		sec, err := st.GetTenantSecret(ctx, "acme", store.SecretOpenRouter)
		if err != nil || sec.Fingerprint != stamp.Fingerprint || len(sec.Enc) == 0 {
			t.Fatalf("store row = %+v err=%v", sec, err)
		}
		if sec.UpdatedBy != "github:4242" {
			t.Errorf("updated_by = %q", sec.UpdatedBy)
		}
		events, _, err := st.ListAuditEventsForTenant(ctx, "acme", store.ListAuditEventsFilter{Action: "secret.update"}, "", 10)
		if err != nil || len(events) != 1 {
			t.Fatalf("audit rows = %d err=%v", len(events), err)
		}
	})

	t.Run("get returns stamps only", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodGet, "/api/tenants/acme/secrets", "")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		if strings.Contains(body, "sk-or-v1") {
			t.Fatalf("GET leaked the plaintext: %s", body)
		}
		var got TenantSecretsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Secrets) != 1 || got.Secrets[0].Kind != store.SecretOpenRouter {
			t.Fatalf("secrets = %+v", got.Secrets)
		}
	})

	t.Run("member is 403", func(t *testing.T) {
		code, _ := phase12Do(t, srv, member, http.MethodPut, "/api/tenants/acme/secrets/openrouter", `{"value":"x"}`)
		if code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", code)
		}
	})

	t.Run("bad kind is 422", func(t *testing.T) {
		code, _ := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/secrets/bogus", `{"value":"x"}`)
		if code != http.StatusUnprocessableEntity {
			t.Fatalf("status = %d, want 422", code)
		}
	})

	t.Run("empty value is 422", func(t *testing.T) {
		code, _ := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/secrets/openrouter", `{"value":""}`)
		if code != http.StatusUnprocessableEntity {
			t.Fatalf("status = %d, want 422", code)
		}
	})

	// A value that carries the KMS envelope prefix would pass Seal
	// unchanged and land in the column as plaintext, so the handler
	// rejects it instead.
	t.Run("envelope-prefixed value is 422", func(t *testing.T) {
		code, _ := phase12Do(t, srv, admin, http.MethodPut, "/api/tenants/acme/secrets/openrouter",
			`{"value":"`+kms.EnvelopePrefix+`sk-or-v1-abcdef0123456789"}`)
		if code != http.StatusUnprocessableEntity {
			t.Fatalf("status = %d, want 422", code)
		}
		sec, err := st.GetTenantSecret(ctx, "acme", store.SecretOpenRouter)
		if err != nil {
			t.Fatalf("store read: %v", err)
		}
		if strings.HasPrefix(string(sec.Enc), kms.EnvelopePrefix) {
			t.Errorf("stored blob = %q, want the earlier sealed row untouched", sec.Enc)
		}
	})
}

// TestTenantMembersEndpoints is BOOP-41 D2/D3: list,
// invite-by-login (fake GitHub), role change, and the
// last-admin guard.
func TestTenantMembersEndpoints(t *testing.T) {
	// Fake GitHub for the invite lookup: the Manager's base
	// HTTP client is pointed at a stub server that answers
	// GET /users/{login} (and the Apps token mint).
	ghStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/users/") {
			login := strings.TrimPrefix(r.URL.Path, "/users/")
			if login == "newbie" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"id": 31337, "login": "newbie", "avatar_url": "https://avatars/newbie.png"})
				return
			}
			if login == "rate-limited" {
				// Review F2: a real GitHub rate-limit response is
				// a structured non-404 error — the endpoint must
				// answer a retryable 5xx, not "unknown login".
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"message":"API rate limit exceeded"}`))
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"message":"Not Found"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"token": "ghs_test", "expires_at": time.Now().UTC().Add(time.Hour).Format(time.RFC3339)})
	}))
	t.Cleanup(ghStub.Close)
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	endpoints, err := boopgithub.FromBase(ghStub.URL)
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	mgr := boopgithub.NewManager(boopgithub.AppConfig{
		AppID:      1,
		PrivateKey: priv,
		Endpoints:  endpoints,
	})

	srv, st, sessions := newPhase12Fixture(t, phase12FixtureOpts{gh: mgr})
	ctx := context.Background()
	acme, err := st.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	instID := int64(42)
	acme.GitHubAppID = &instID
	if _, err := st.UpsertTenant(ctx, acme); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}

	admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)

	t.Run("list members", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodGet, "/api/tenants/acme/members", "")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantMembersResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Members) != 3 {
			t.Fatalf("members = %d, want 3", len(got.Members))
		}
		byID := map[int64]TenantMember{}
		for _, m := range got.Members {
			byID[m.UserID] = m
		}
		if byID[4242].Role != "admin" || byID[4242].Login != "alice" {
			t.Errorf("alice row = %+v", byID[4242])
		}
	})

	t.Run("invite resolves the login", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPost, "/api/tenants/acme/members", `{"login":"newbie"}`)
		if code != http.StatusCreated {
			t.Fatalf("status = %d, want 201; body=%s", code, body)
		}
		var got TenantMember
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got.UserID != 31337 || got.Role != "member" || got.Login != "newbie" {
			t.Fatalf("member = %+v", got)
		}
		if _, err := st.GetMembership(ctx, "acme", 31337); err != nil {
			t.Fatalf("membership not stored: %v", err)
		}
	})

	t.Run("invite of an unknown login is 400", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodPost, "/api/tenants/acme/members", `{"login":"ghost"}`)
		if code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400; body=%s", code, body)
		}
		if !strings.Contains(body, "login") {
			t.Errorf("body = %s, want the field named", body)
		}
	})

	t.Run("invite during a GitHub outage is a retryable 5xx (review F2)", func(t *testing.T) {
		// "rate-limited" gets a structured GitHub 403 from the
		// stub: not a user miss, so the answer must be a
		// retryable 5xx (never "unknown GitHub login").
		code, body := phase12Do(t, srv, admin, http.MethodPost, "/api/tenants/acme/members", `{"login":"rate-limited"}`)
		if code < 500 {
			t.Fatalf("status = %d, want a 5xx; body=%s", code, body)
		}
		if strings.Contains(body, "unknown GitHub login") {
			t.Errorf("body collapsed the outage into not-a-member: %s", body)
		}
	})

	t.Run("removing the last admin is blocked (store + HTTP)", func(t *testing.T) {
		code, _ := phase12Do(t, srv, admin, http.MethodPatch, "/api/tenants/acme/members/555", `{"role":"member"}`)
		if code != http.StatusOK {
			t.Fatalf("demote carol: status = %d", code)
		}
		code, body := phase12Do(t, srv, admin, http.MethodPatch, "/api/tenants/acme/members/4242", `{"role":"member"}`)
		if code != http.StatusConflict {
			t.Fatalf("demote last admin: status = %d, want 409; body=%s", code, body)
		}
		code, body = phase12Do(t, srv, admin, http.MethodDelete, "/api/tenants/acme/members/4242", "")
		if code != http.StatusConflict {
			t.Fatalf("remove last admin: status = %d, want 409; body=%s", code, body)
		}
		if err := st.RemoveTenantMember(ctx, "acme", 4242); err == nil {
			t.Fatalf("store guard did not fire")
		}
	})

	t.Run("remove a member", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodDelete, "/api/tenants/acme/members/777", "")
		if code != http.StatusNoContent {
			t.Fatalf("status = %d, want 204; body=%s", code, body)
		}
		if _, err := st.GetMembership(ctx, "acme", 777); err == nil {
			t.Fatalf("bob's membership survived the delete")
		}
		events, _, err := st.ListAuditEventsForTenant(ctx, "acme", store.ListAuditEventsFilter{Action: "member.remove"}, "", 10)
		if err != nil || len(events) != 1 {
			t.Fatalf("member.remove audit rows = %d err=%v", len(events), err)
		}
		for _, action := range []string{"member.invite", "member.role_update"} {
			rows, _, err := st.ListAuditEventsForTenant(ctx, "acme", store.ListAuditEventsFilter{Action: action}, "", 10)
			if err != nil || len(rows) == 0 {
				t.Errorf("%s audit rows = %d err=%v", action, len(rows), err)
			}
		}
	})
}

// TestTenantReposEndpoints is BOOP-41 D1: list + remove.
// (The onboarding POST paths need a kube client; their
// core is exercised by the onboarding controller tests.)
func TestTenantReposEndpoints(t *testing.T) {
	srv, st, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
	admin := phase12Token(t, sessions, "acme", 4242, store.RoleAdmin)
	ctx := context.Background()

	t.Run("list repos", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodGet, "/api/tenants/acme/repos", "")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantReposResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Repos) != 1 || got.Repos[0].Owner != "acme" || got.Repos[0].Name != "boop" {
			t.Fatalf("repos = %+v", got.Repos)
		}
		if got.Repos[0].OnboardingState != "pending" {
			t.Errorf("state = %q, want the seeded pending", got.Repos[0].OnboardingState)
		}
	})

	t.Run("remove unknown repo is 404", func(t *testing.T) {
		code, _ := phase12Do(t, srv, admin, http.MethodDelete, "/api/tenants/acme/repos/acme/nope", "")
		if code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", code)
		}
	})

	t.Run("remove existing repo audits repo.remove", func(t *testing.T) {
		code, body := phase12Do(t, srv, admin, http.MethodDelete, "/api/tenants/acme/repos/acme/boop", "")
		if code != http.StatusNoContent {
			t.Fatalf("status = %d, want 204; body=%s", code, body)
		}
		if _, err := st.GetTenantRepo(ctx, "acme", "acme", "boop"); err == nil {
			t.Fatalf("repo row survived the delete")
		}
		events, _, err := st.ListAuditEventsForTenant(ctx, "acme", store.ListAuditEventsFilter{Action: "repo.remove"}, "", 10)
		if err != nil || len(events) != 1 {
			t.Fatalf("repo.remove audit rows = %d err=%v", len(events), err)
		}
	})
}

// TestTenantOpenRouterKeyDecrypt is BOOP-40 D4's submitJob
// half: the handler decrypts the stored key that the submit
// path writes into the per-Job Secret (BOOP-293; it was a
// Job env Value before). The three outcomes are the review-B1
// contract: no row →
// ("", nil), stored + decryptable → the key, stored +
// decrypt failure → ("", err) and the submit path refuses.
func TestTenantOpenRouterKeyDecrypt(t *testing.T) {
	_, st, _ := newPhase12Fixture(t, phase12FixtureOpts{})
	ctx := context.Background()
	noop := kms.NewNoop()
	wh := &Handler{
		cfg:         Config{JobTokenSecret: "k"},
		store:       st,
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kmsProvider: noop,
	}
	key, err := wh.TenantOpenRouterKey(ctx, "acme")
	if err != nil || key != "" {
		t.Fatalf("no-secret tenant = (%q, %v), want (\"\", nil)", key, err)
	}
	enc, err := noop.Encrypt(ctx, []byte("sk-or-byok"))
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	if _, err := st.UpsertTenantSecret(ctx, store.TenantSecret{
		TenantID: "acme", Kind: store.SecretOpenRouter, Enc: enc,
		Fingerprint: secretFingerprint([]byte("sk-or-byok")), UpdatedBy: "test",
	}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	key, err = wh.TenantOpenRouterKey(ctx, "acme")
	if err != nil || key != "sk-or-byok" {
		t.Fatalf("decrypted key = (%q, %v), want (\"sk-or-byok\", nil)", key, err)
	}

	// Review B1: a decrypt failure is an error, never a
	// silent empty-string platform downgrade.
	wh.kmsProvider = failingKMS{}
	key, err = wh.TenantOpenRouterKey(ctx, "acme")
	if err == nil {
		t.Fatalf("decrypt failure returned (%q, nil), want an error", key)
	}
	if !errors.Is(err, errTenantSecretDecrypt) {
		t.Errorf("error = %v, want it to wrap errTenantSecretDecrypt", err)
	}
}

// failingKMS is the review-B1 test double: a KMS provider
// whose Decrypt always fails (as an unreachable OpenBao
// would).
type failingKMS struct{}

func (failingKMS) Encrypt(context.Context, []byte) ([]byte, error) {
	return nil, errors.New("kms down")
}
func (failingKMS) Decrypt(context.Context, []byte) ([]byte, error) {
	return nil, errors.New("kms down")
}
func (failingKMS) Name() string  { return "failing" }
func (failingKMS) Sealing() bool { return true }

// TestJobEnvTenantOpenRouterKey pins the jobbuilder half of
// BOOP-293: the BYOK key never appears as an env value, and
// the pointer moves to the per-Job mount when the tenant
// stored a key. Before BOOP-293 this was a plaintext
// BOOP_OPENROUTER_API_KEY Value in the Job spec.
func TestJobEnvTenantOpenRouterKey(t *testing.T) {
	const key = "sk-or-byok"
	base := templateVars{JobName: "boop-test", DashboardURL: "http://x", JobTokenSecret: "k"}

	env := reviewJobEnvVars(base, "tok")
	assertNoKeyInJobSpec(t, env, "")
	assertEnvValue(t, env, "BOOP_OPENROUTER_API_KEY_PATH", openrouterKeyMountPath)

	withKey := base
	withKey.TenantOpenRouterKey = key
	env = reviewJobEnvVars(withKey, "tok")
	// The whole point: no env var carries the key, and the
	// pointer names the tenant's own mount.
	assertNoKeyInJobSpec(t, env, key)
	assertEnvValue(t, env, "BOOP_OPENROUTER_API_KEY_PATH", tenantKeyMountPath)
}

// assertNoKeyInJobSpec fails when any env var — by name or by
// value — carries the BYOK key. Scanning every value (not just
// the one this ticket removed) is what keeps a future rename
// from quietly reopening the plaintext path.
func assertNoKeyInJobSpec(t *testing.T, env []corev1.EnvVar, key string) {
	t.Helper()
	seen := map[string]int{}
	for i, e := range env {
		seen[e.Name]++
		if e.Name == "BOOP_OPENROUTER_API_KEY" {
			t.Errorf("env[%d] BOOP_OPENROUTER_API_KEY is back; the BYOK key must ride a mounted file", i)
		}
		if key != "" && strings.Contains(e.Value, key) {
			t.Errorf("env[%d] %s carries the BYOK key in plaintext", i, e.Name)
		}
	}
	for name, n := range seen {
		if n > 1 {
			t.Errorf("env var %s appears %d times; the last one silently wins", name, n)
		}
	}
}

func assertEnvValue(t *testing.T, env []corev1.EnvVar, name, want string) {
	t.Helper()
	for _, e := range env {
		if e.Name == name {
			if e.Value != want {
				t.Errorf("%s = %q, want %q", name, e.Value, want)
			}
			return
		}
	}
	t.Errorf("%s missing from the Job env", name)
}

// The member-facing run carries the run's stages, and it carries the
// fields the console draws — not the store's row. The persistence
// `meta` blob does not belong on the less-trusted surface, and a
// column added to the table is not handed to it by accident.
func TestTenantRunDetail_StagesAreProjected(t *testing.T) {
	srv, st, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
	member := phase12Token(t, sessions, "acme", 777, store.RoleMember)

	const runID = "boop-acme-boop-1-aaaaaaa"
	if _, err := st.UpsertRunStage(context.Background(), store.RunStage{
		RunID:    runID,
		Scope:    "sniff",
		Stage:    "narrate",
		Status:   "passed",
		Attempts: 2,
		Meta:     "a blob the console must not see",
	}); err != nil {
		t.Fatalf("seed stage: %v", err)
	}

	code, body := phase12Do(t, srv, member, http.MethodGet, "/api/tenants/acme/runs/"+runID, "")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got TenantRunResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Stages) != 1 {
		t.Fatalf("stages = %+v, want one", got.Stages)
	}
	if got.Stages[0].Stage != "narrate" {
		t.Errorf("stage = %+v, want narrate", got.Stages[0])
	}
	if got.Stages[0].Scope == nil || *got.Stages[0].Scope != "sniff" {
		t.Errorf("scope = %v, want sniff", got.Stages[0].Scope)
	}
	if got.Stages[0].Status != "passed" || got.Stages[0].Attempts != 2 {
		t.Errorf("stage = %+v, want passed with 2 attempts", got.Stages[0])
	}
	// The store's row has a `meta` column; the member-facing shape
	// does not carry it.
	if strings.Contains(body, "a blob the console must not see") {
		t.Errorf("the response carries the store's meta blob: %s", body)
	}
}

// A stage with no scope has no scope key: the member-facing shape
// omits it rather than sending an empty string, and a consumer that
// reads the key knows the stage is a macro stage.
func TestTenantRunDetail_StageWithoutAScopeOmitsIt(t *testing.T) {
	srv, st, sessions := newPhase12Fixture(t, phase12FixtureOpts{})
	member := phase12Token(t, sessions, "acme", 777, store.RoleMember)

	const runID = "boop-acme-boop-1-aaaaaaa"
	if _, err := st.UpsertRunStage(context.Background(), store.RunStage{
		RunID:  runID,
		Stage:  "handshake",
		Status: "passed",
	}); err != nil {
		t.Fatalf("seed stage: %v", err)
	}

	code, body := phase12Do(t, srv, member, http.MethodGet, "/api/tenants/acme/runs/"+runID, "")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got TenantRunResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Stages) != 1 {
		t.Fatalf("stages = %+v, want one", got.Stages)
	}
	if got.Stages[0].Scope != nil {
		t.Errorf("scope = %v, want it absent", *got.Stages[0].Scope)
	}
	// No scope key at all: an empty string and a null both decode
	// into the same absent pointer, so the key itself is what the
	// assertion has to look for.
	if strings.Contains(body, `"scope"`) {
		t.Errorf("the response carries a scope key: %s", body)
	}
}
