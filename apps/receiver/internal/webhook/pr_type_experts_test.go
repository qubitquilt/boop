package webhook

// BOOP-49: admin pr_type_experts read + override tests. The
// PATCH validates every named skill against the catalog so a typo
// cannot thread a pool the runner silently drops.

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

func skillSeedEntry(name string) store.SkillSeedEntry {
	return store.SkillSeedEntry{
		Name: name, DisplayName: name, Description: "d",
		Bucket: "pattern", Effort: 1, File: name + ".md",
		PromptTemplate: struct {
			Name         string   `json:"name"`
			Role         string   `json:"role"`
			SystemPrompt string   `json:"system_prompt"`
			OutputSchema any      `json:"output_schema"`
			Examples     []string `json:"examples"`
		}{Name: name, Role: "r", SystemPrompt: "sp"},
		TierMin: "solo", MaxConcurrency: 4,
	}
}

func newPRTypeExpertsFixture(t *testing.T) (*httptest.Server, *store.Store, *auth.SessionManager) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.SeedSkills(ctx, []store.SkillSeedEntry{
		skillSeedEntry("silent-fallbacks"),
		skillSeedEntry("scenario-walk"),
		skillSeedEntry("api-surface"),
	}); err != nil {
		t.Fatalf("seed skills: %v", err)
	}
	if err := st.SeedPRTypeExperts(ctx, []store.PRTypeExpertSeedEntry{
		{PRType: "bug-fix", SkillNames: []string{"silent-fallbacks", "scenario-walk"}},
		{PRType: "feature", SkillNames: []string{"api-surface"}},
	}); err != nil {
		t.Fatalf("seed pools: %v", err)
	}
	wh := &Handler{
		cfg:    Config{TargetNamespace: "dev-tools", JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	adminSessions, err := auth.NewSessionManager("test-admin-session-jwt-secret")
	if err != nil {
		t.Fatalf("admin session manager: %v", err)
	}
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, AdminSessions: adminSessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/admin/pr_type_experts", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminListPRTypeExperts)))
	mux.HandleFunc("PATCH /api/admin/pr_type_experts/{pr_type}", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminPatchPRTypeExpert)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st, adminSessions
}

func prTypeRequest(t *testing.T, srv *httptest.Server, token, method, path, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	if token != "" {
		req.AddCookie(&http.Cookie{Name: auth.AdminSessionCookieName, Value: token})
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(raw)
}

func TestAdminPRTypeExperts_ListThenPatch(t *testing.T) {
	srv, _, sessions := newPRTypeExpertsFixture(t)
	tok, err := sessions.MintAdminSession("pt-admin")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}

	code, body := prTypeRequest(t, srv, tok, http.MethodGet, "/api/admin/pr_type_experts", "")
	if code != http.StatusOK {
		t.Fatalf("list status = %d, body=%s", code, body)
	}
	var list struct {
		PRTypeExperts []store.PRTypeExpert `json:"pr_type_experts"`
	}
	if err := json.Unmarshal([]byte(body), &list); err != nil {
		t.Fatalf("unmarshal list: %v (%s)", err, body)
	}
	if len(list.PRTypeExperts) != 2 {
		t.Fatalf("list len = %d, want 2", len(list.PRTypeExperts))
	}

	code, body = prTypeRequest(t, srv, tok, http.MethodPatch, "/api/admin/pr_type_experts/bug-fix", `{"skill_names":["scenario-walk"]}`)
	if code != http.StatusOK {
		t.Fatalf("patch status = %d, body=%s", code, body)
	}
	var got store.PRTypeExpert
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("unmarshal patch: %v", err)
	}
	if len(got.SkillNames) != 1 || got.SkillNames[0] != "scenario-walk" {
		t.Fatalf("patched = %v", got.SkillNames)
	}
}

func TestAdminPRTypeExperts_RejectsUnknownSkillAndType(t *testing.T) {
	srv, _, sessions := newPRTypeExpertsFixture(t)
	tok, err := sessions.MintAdminSession("pt-admin")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}

	if code, _ := prTypeRequest(t, srv, tok, http.MethodPatch, "/api/admin/pr_type_experts/bug-fix", `{"skill_names":["not-a-skill"]}`); code != http.StatusBadRequest {
		t.Fatalf("unknown skill status = %d, want 400", code)
	}
	if code, _ := prTypeRequest(t, srv, tok, http.MethodPatch, "/api/admin/pr_type_experts/bug-fix", `{"skill_names":[]}`); code != http.StatusBadRequest {
		t.Fatalf("empty pool status = %d, want 400", code)
	}
	if code, _ := prTypeRequest(t, srv, tok, http.MethodPatch, "/api/admin/pr_type_experts/nope", `{"skill_names":["api-surface"]}`); code != http.StatusNotFound {
		t.Fatalf("unknown pr_type status = %d, want 404", code)
	}
}

// BOOP-49: the Job env carries the resolvable pools and omits
// the var entirely when there is nothing to thread (the runner's
// static fallback applies). No store needed — buildJob is pure.
func TestBuildJob_EmitsPRTypeExpertsEnv(t *testing.T) {
	base := templateVars{
		Owner:          "acme",
		Repo:           "boop",
		Number:         "7",
		SHA:            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		SHA7:           "aaaaaaa",
		BaseRef:        "main",
		Image:          "ghcr.io/qubitquilt/boop-runner:dev",
		ReviewNumber:   "1",
		JobName:        "boop-acme-boop-7-aaaaaaa",
		DashboardURL:   "http://x",
		JobTokenSecret: "test-job-token-secret",
		InstallationID: "12345",
	}
	envValue := func(v templateVars, name string) (string, bool) {
		job, err := buildJob(v, "dev-tools")
		if err != nil {
			t.Fatalf("buildJob: %v", err)
		}
		for _, c := range job.Spec.Template.Spec.Containers {
			for _, e := range c.Env {
				if e.Name == name {
					return e.Value, true
				}
			}
		}
		return "", false
	}

	v := base
	v.PRTypeExperts = `{"bug-fix":["silent-fallbacks"]}`
	got, ok := envValue(v, "BOOP_PR_TYPE_EXPERTS_JSON")
	if !ok || got != v.PRTypeExperts {
		t.Fatalf("BOOP_PR_TYPE_EXPERTS_JSON = %q (present=%v), want %q", got, ok, v.PRTypeExperts)
	}

	if _, ok := envValue(base, "BOOP_PR_TYPE_EXPERTS_JSON"); ok {
		t.Fatal("BOOP_PR_TYPE_EXPERTS_JSON must be omitted when empty (runner static fallback applies)")
	}
}
